import { COMMODITIES } from "@/types/signal";
import { allInstruments } from "@/lib/server-symbols";
import { getSignalStore, type MonitorRow, type TrackedPlan } from "@/lib/db";
import { readLatest } from "@/lib/latest-signals";
import { fetchLatestPrice } from "@/lib/data-sources/yfinance";
import { notifyAll } from "@/lib/notify";
import { EVENT_BLACKOUT_MS, highImpactEventsBetween, upcomingHighImpactEvent } from "@/lib/analysis/timing";
import { equivalentPlans, formatAlert, formatReleaseAlert, pushWorthiness, recommendationKey } from "@/lib/notify/alert";
import { ingestReleases } from "@/lib/analysis/data-release";
import { withUserKeys } from "@/lib/api-keys";
import { storedApiKeys } from "@/lib/settings";
import { json } from "@/lib/json-response";
import {
  advancePlan,
  formatMonitorAlert,
  ENTRY_ARM_MS,
  INITIAL_MEMORY,
  PENDING_ENTRY_MAX_HOURS,
  regimeBrokenFor,
  type MonitorMemory,
} from "@/lib/monitor/plan-state";
import { recordResolvedPlan } from "@/lib/journal/auto-log";
import { maybeSendWeeklyDigest } from "@/lib/notify/weekly-digest";
import { maybeSendDailyReport } from "@/lib/notify/daily-report-push";
import { runIntradaySweepCapped } from "@/lib/intraday/sweep";
import { legacyEnteredAt } from "@/lib/monitor/book";
import { fetchEarningsRange, type EarningsRow } from "@/lib/data-sources/earnings-calendar";
import { upcomingConstituentReports } from "@/lib/analysis/earnings";
import { fetchOHLCV } from "@/lib/data-sources/ohlcv";
import { WARMUP, buildContext } from "@/lib/analysis/lab";
import { STOP_BUFFER_ATR } from "@/lib/analysis/lab-manage";
import type { SignalRow, TradePlan } from "@/types/signal";
import type { CommodityMeta } from "@/types/signal";

/**
 * 結構式管理 — what the daily structure currently says about a held position.
 *
 * Computed from the same anchors the lab's exit engine and the plan backtest
 * use, so the live position is managed by the very rules its numbers were
 * measured under. Only fetched while a position is actually open: a waiting
 * plan has nothing to trail and nothing to close, and the candles are served
 * from the shared cache anyway.
 */
async function structureFor(
  meta: CommodityMeta,
  direction: "long" | "short",
  gaps: string[],
  /** The fill time, for the horizon clock; null while unknown. */
  enteredAt: string | null = null,
): Promise<{ trailStop: number | null; flipped: boolean; er: number | null; barsHeld: number | null } | null> {
  try {
    const d1 = await fetchOHLCV(meta, "D1", gaps);
    const candles = d1?.candles;
    if (!candles || candles.length <= WARMUP) return null;
    const i = candles.length - 1;
    // Completed daily bars since the fill: bars whose open came after the
    // fill, excluding the one still forming (its open is within a day).
    const filledMs = enteredAt ? Date.parse(enteredAt) : NaN;
    const barsHeld = Number.isFinite(filledMs)
      ? candles.filter((c) => {
          const t = new Date(c.time).getTime();
          return t > filledMs && Date.now() - t >= 24 * 60 * 60 * 1000;
        }).length
      : null;
    const ctx = buildContext(candles, [i]);
    const a = ctx.atr[i];
    const anchor = direction === "long" ? ctx.anchorLow[i] : ctx.anchorHigh[i];
    const trailStop =
      a !== null && a > 0 && Number.isFinite(anchor)
        ? direction === "long"
          ? anchor - a * STOP_BUFFER_ATR
          : anchor + a * STOP_BUFFER_ATR
        : null;
    const flipped = direction === "long" ? ctx.chochDown[i] : ctx.chochUp[i];
    return { trailStop, flipped, er: ctx.er[i], barsHeld };
  } catch {
    // No structure read means no trailing this round — the levels and the
    // breakeven rule still run, so an outage degrades, never blinds.
    return null;
  }
}

/**
 * 補看漏掉的那段 —— the price range since this symbol was last looked at.
 *
 * The workflow asks GitHub for a run every five minutes. It does not get one:
 * measured over the last thirty scheduled runs the real gap is a median of
 * 3.5 hours and a maximum of 12.3, because GitHub drops scheduled runs under
 * load and never says so. Judging a fill from the spot price at each of those
 * moments means everything in between is invisible — the entry tagged on a
 * dip two hours ago, the stop run through and recovered — which is why the
 * site kept showing plans Telegram never mentioned and the journal stayed
 * empty of real trades.
 *
 * H4 bars, because they are already fetched and cached for the structure read
 * and six bars a day is finer than the gap being covered. Two bounds keep it
 * honest:
 *
 *  - the window never starts before the plan itself existed, so a dip that
 *    happened before the analysis was written can never fill it;
 *  - one bar of slack before the last observation, because bar timestamps are
 *    open times and the bar in progress then is partly inside the gap.
 *
 * Null when there is nothing to catch up on or no candles to do it with — the
 * caller then decides on the spot price exactly as before.
 */
/**
 * 最新一根完成的 H4 — for a confirm-style entry: the fill is judged on a
 * completed close, never on the bar in progress. Served from the same
 * cached candles the window reads.
 */
async function lastClosedH4(
  meta: CommodityMeta,
  gaps: string[],
): Promise<{ close: number; time: string } | null> {
  try {
    const bars = (await fetchOHLCV(meta, "H4", gaps))?.candles;
    if (!bars || bars.length < 2) return null;
    const H4_MS = 4 * 60 * 60 * 1000;
    // The newest bar whose open time is at least one full bar ago is complete.
    for (let i = bars.length - 1; i >= 0; i--) {
      if (Date.now() - new Date(bars[i].time).getTime() >= H4_MS) {
        return { close: bars[i].close, time: bars[i].time };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function missedWindow(
  meta: CommodityMeta,
  since: string | null | undefined,
  planCreatedAt: string,
  gaps: string[],
): Promise<{ high: number; low: number } | null> {
  if (!since) return null;
  const lastLook = new Date(since).getTime();
  const created = new Date(planCreatedAt).getTime();
  if (!Number.isFinite(lastLook) || !Number.isFinite(created)) return null;
  const H4_MS = 4 * 60 * 60 * 1000;
  const from = Math.max(lastLook - H4_MS, created);
  if (Date.now() - from < H4_MS) return null;
  try {
    const bars = (await fetchOHLCV(meta, "H4", gaps))?.candles;
    if (!bars?.length) return null;
    const inWindow = bars.filter((c) => new Date(c.time).getTime() >= from);
    if (inWindow.length === 0) return null;
    return {
      high: Math.max(...inWindow.map((c) => c.high)),
      low: Math.min(...inWindow.map((c) => c.low)),
    };
  } catch {
    return null;
  }
}

/**
 * The 參考價位 of a 觀望 signal, expressed as a plan the monitor can follow.
 *
 * Not a recommendation and never alerted on — it is how the reference levels
 * get a measured win rate instead of an opinion. The entry is the middle of the
 * entry zone, which is the analysis price the levels were derived from, so the
 * paper position opens where the analysis was standing.
 */
function shadowPlan(signal: SignalRow): TradePlan | null {
  // The *selected* reference plan is paper-tracked — one combination the
  // same search picked, not the raw list of nearby prices (that was the old
  // bug: a win rate for levels nobody chose answers a question nobody asked).
  //
  // It is tracked whether or not the statistical veto passed it, and that is
  // the point: the paper bucket exists to answer "is the gate costing
  // money?", and gating what gets measured by the same gate makes the
  // question unanswerable. A vetoed reference is labelled everywhere it
  // appears, alerts nobody, and lands in the journal marked 紙上追蹤.
  const ref = signal.reference_plan;
  if (!ref) return null;
  const { entry, stop_loss: stop, take_profit: target } = ref;
  if (![entry, stop, target].every(Number.isFinite) || !(entry > 0)) return null;
  // The same geometry check the real plans get: a stop on the winning side or
  // a target on the losing side is a broken row, not a trade to track.
  const ok =
    signal.direction === "long" ? stop < entry && target > entry : stop > entry && target < entry;
  if (!ok) return null;

  return {
    stance: "enter",
    entry,
    stop_loss: stop,
    take_profit: target,
    entry_reason: ref.entry_reason,
    stop_loss_reason: ref.stop_reason,
    take_profit_reason: ref.target_reason,
    risk_reward: ref.risk_reward,
    confidence: "low",
    summary: "參考價位紙上追蹤，非建議進場。",
    add_ons: [],
    wait_for: null,
    decided_by: "fallback",
  };
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The 5-minute watch, driven by .github/workflows/monitor.yml.
 *
 * It does **not** re-run the analysis — that costs nine full pipelines and the
 * inputs (H4/D1/W1 candles, weekly COT, daily yields) don't change in five
 * minutes. It only asks what the latest price has done to the plan that is
 * already on the table: entry touched, add-on level reached, stop needs
 * moving, stop or target hit.
 *
 * Price is delayed (~15 minutes on the free tier). Fine for managing an H4/D1
 * position whose levels are hours apart; every alert states the age so it can't
 * be mistaken for a live feed.
 */
export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return json({ error: "Unauthorized" }, { status: 401 });
  }

  const store = getSignalStore();
  if (!store) {
    return json(
      { error: "未設定資料庫，無法追蹤部位狀態（監控需要記住上次回報過什麼）" },
      { status: 501 },
    );
  }

  const appUrl = process.env.APP_URL?.trim() || new URL(request.url).origin;
  const requested = new URL(request.url).searchParams.get("symbol")?.toUpperCase();
  // Built-ins plus server-registered customs: a position on a user-added
  // BTCUSD deserves the same stop/target/breakeven watch as gold's, and a
  // quote check per symbol is cheap enough that the roster can just grow.
  const roster = await allInstruments().catch(() => COMMODITIES);
  const targets = requested ? roster.filter((c) => c.symbol === requested) : roster;

  // 數據前 — computed once for the sweep; every held position reads it (stop
  // to entry at ≥1R, no add-ons) and the book-wide warning below reuses it.
  const eventAhead = upcomingHighImpactEvent(new Date(), EVENT_BLACKOUT_MS);
  // 權值股財報 — for index positions the same pre-event protection applies
  // in the two hours before a heavyweight reports. Today and tomorrow only,
  // cached 12 h, and capped at 5 s so a slow calendar never stalls the sweep.
  const sweepNow = new Date();
  const earningsRows: EarningsRow[] = await Promise.race([
    fetchEarningsRange(sweepNow.toISOString().slice(0, 10), new Date(sweepNow.getTime() + 86_400_000).toISOString().slice(0, 10), []).catch(() => [] as EarningsRow[]),
    new Promise<EarningsRow[]>((resolve) => setTimeout(() => resolve([]), 5_000)),
  ]);
  const eventFor = (symbol: string): { label: string; minutesAway: number } | null => {
    const macro = eventAhead ? { label: eventAhead.label, minutesAway: eventAhead.minutesAway } : null;
    const report = upcomingConstituentReports(symbol, earningsRows, new Date(), EVENT_BLACKOUT_MS)[0];
    if (!report) return macro;
    const mine = { label: report.label, minutesAway: Math.max(0, Math.round((report.at.getTime() - Date.now()) / 60_000)) };
    return !macro || mine.minutesAway < macro.minutesAway ? mine : macro;
  };

  // One read for all nine, not one per symbol: this is the same query the board
  // makes, and it answers for every instrument at once.
  const current = await readLatest(store)
    .then((r) => new Map(r.rows.map((row) => [row.symbol, row])))
    .catch(() => new Map<string, Awaited<ReturnType<typeof readLatest>>["rows"][number]>());

  const settled = await Promise.allSettled(
    targets.map(async (meta) => {
      // The *same row the board and the detail page show*, not the newest
      // history row. Those could differ: a browser scan used to write only
      // `latest_signal`, so the monitor would be watching an older plan than
      // the one on screen — and now that a resolved plan writes itself into the
      // journal, watching the wrong plan writes the wrong lesson.
      const latest = current.get(meta.symbol);
      if (!latest) return { symbol: meta.symbol, skipped: "尚無訊號紀錄" };

      // A trade in flight outlives the signal that opened it. The old rule —
      // "a new signal replaces whatever was being tracked" — reset the tracker
      // on every rescan: the same entry re-fired on every sweep (the duplicate
      // Telegram alerts) and no trade ever reached its stop or target under
      // one identity, so the journal and the review page stayed empty. Now the
      // entered plan is snapshotted into plan_monitor itself (rows from
      // latest_signal have no stable id to reload it by), and while a position
      // is open — entered or added-to — the monitor keeps watching that
      // snapshot until it resolves. Newer analysis waits its turn.
      const inFlight = (row: MonitorRow | null) =>
        row !== null &&
        (row.state === "entered" || row.state === "added" || row.state === "scaled") &&
        row.tracked?.plan != null;

      const openReal = await store.getMonitorState(meta.symbol).catch(() => null);
      let previous = inFlight(openReal) ? openReal : null;
      const paper = previous ? false : latest.trade_plan?.stance !== "enter";

      // 觀望 signals are tracked too, on their 參考價位, as a paper position —
      // a tracker that only watches recommended trades watches nothing during
      // quiet weeks, and the reference levels' hit rate was explicitly asked
      // for. Paper positions never notify; they are a measurement, not a call.
      // The same stickiness applies: a measurement that resets on every rescan
      // measures nothing.
      if (!previous && paper) {
        const openPaper = await store.getMonitorState(`${meta.symbol}:ref`).catch(() => null);
        if (inFlight(openPaper)) previous = openPaper;
      }

      // The row this plan will live in, read before the snapshot is built:
      // an equivalent plan already sitting there carries whether its
      // recommendation was sent, and that must not be re-decided.
      const stateKeyEarly = paper ? `${meta.symbol}:ref` : meta.symbol;
      const existingRow = previous ?? (await store.getMonitorState(stateKeyEarly).catch(() => null));

      // 先建議，再進場 — the fill push names 「此單來自 09-04 的訊號」, and
      // that signal must have reached the phone first. The refresh sweep
      // keeps a recommendation quiet in three legitimate cases (market
      // closed, another position open on the symbol, "unchanged" from one
      // that was itself never sent) and the monitor then started tracking
      // it as announced — so the first thing the reader heard about the
      // trade was its fill. Catch up here, once, at tracking start.
      let catchUp: string[] = [];
      const tracked: TrackedPlan | null = previous?.tracked
        ? previous.tracked
        : await (async () => {
            const plan = paper ? shadowPlan(latest) : latest.trade_plan;
            if (!plan) return null;
            const worthy = !paper && pushWorthiness(latest).worthy;
            const ageMs = Date.now() - Date.parse(latest.generated_at);
            const fresh = Number.isFinite(ageMs) && ageMs <= PENDING_ENTRY_MAX_HOURS * 3_600_000;
            const next = { direction: latest.direction, plan };
            const inherited =
              existingRow?.tracked?.recommended === true && equivalentPlans(existingRow.tracked, next);
            let recommended = inherited;
            // When the recommendation went out — the fill is armed one
            // minute after it. Inherited from an equivalent plan; stamped
            // now for a catch-up; read back from the first-writer record
            // when the refresh sent it (its first_seen_at is the push time).
            let recommendedAt: string | null = inherited ? (existingRow?.tracked?.recommendedAt ?? null) : null;
            if (worthy && fresh && !inherited) {
              const receipt = await store
                .recordRelease({
                  seriesId: recommendationKey(meta.symbol),
                  period: latest.generated_at,
                  value: 0,
                  previousValue: null,
                  estimate: null,
                })
                .catch(() => ({ isNew: false }));
              if (receipt.isNew) {
                const results = await notifyAll(
                  formatAlert(
                    latest,
                    "訊號補發：開始追蹤此單時尚未推播過（產生時休市、或當時另有持倉）",
                    appUrl,
                  ),
                );
                catchUp = results.filter((r) => r.ok).map((r) => r.channel);
                recommendedAt = new Date().toISOString();
              } else {
                const sent = (await store.recentReleases(PENDING_ENTRY_MAX_HOURS + 24).catch(() => [])).find(
                  (r) => r.seriesId === recommendationKey(meta.symbol) && r.period === latest.generated_at,
                );
                recommendedAt = sent?.firstSeenAt ?? new Date().toISOString();
              }
              recommended = true;
            }
            return {
              direction: latest.direction,
              grade: latest.grade,
              plan,
              generatedAt: latest.generated_at,
              // Decided once, when tracking starts, and carried for the life
              // of the trade — a plan outlives the analysis that opened it,
              // and re-deciding each sweep would start or stop the messages
              // halfway through a position. A plan too old to be worth a
              // recommendation is tracked silently: it expires on the next
              // line anyway, and 掛單逾時 about an order nobody was told to
              // place is noise.
              announced: worthy && fresh,
              recommended,
              recommendedAt,
              // The regime the playbook needs, so the monitor can tell when
              // it ends. Only the two regimes with a playbook that can end.
              regime:
                latest.thesis?.playbook.regime === "trending" ||
                latest.thesis?.playbook.regime === "ranging"
                  ? latest.thesis.playbook.regime
                  : null,
            };
          })();
      if (!tracked) return { symbol: meta.symbol, skipped: "觀望且沒有可追蹤的參考價位" };
      const plan = tracked.plan;
      const stateKey = paper ? `${meta.symbol}:ref` : meta.symbol;

      if (!previous) previous = await store.getMonitorState(stateKey).catch(() => null);
      // Memory carries over only while the same plan is being watched. The
      // identity is the snapshot's generated_at — latest_signal ids are just
      // the symbol, which made "same id" true across different plans and left
      // resolved states stuck forever.
      const samePlan =
        previous?.tracked?.generatedAt === tracked.generatedAt ||
        (previous?.tracked == null && previous?.signalId === latest.id);
      const memory: MonitorMemory = samePlan && previous
        ? { state: previous.state, addOnsFilled: previous.addOnsFilled, activeStop: previous.activeStop }
        : INITIAL_MEMORY;

      const gaps: string[] = [];
      const quote = await fetchLatestPrice(meta.yfinanceSymbol, gaps, meta.stooqSymbol, meta.symbol);
      if (!quote) return { symbol: meta.symbol, skipped: "取不到即時報價", notes: gaps };

      // A frozen feed judges nothing. Three identical XAUUSD 進場+停利 pushes
      // went out on quotes their own footer dated 810, 840 and 870 minutes
      // old — a price that has not moved in 13 hours cannot fill an entry or
      // hit a target; it can only replay whatever the levels already implied.
      // Same 3-hour liveness bound the market-hours gate uses for its quote
      // witness: past it, this round observes and decides nothing.
      const MAX_QUOTE_AGE_MINUTES = 180;
      if (quote.ageMinutes > MAX_QUOTE_AGE_MINUTES) {
        return {
          symbol: meta.symbol,
          priceAgeMinutes: Math.round(quote.ageMinutes),
          skipped:
            `報價已 ${Math.round(quote.ageMinutes)} 分鐘未更新（超過 ${MAX_QUOTE_AGE_MINUTES} 分鐘門檻），` +
            "市場休市或價格來源停更，本輪不判定進出場",
        };
      }

      // 結構式管理 only applies to an open position; a waiting plan is watched
      // on its levels alone. Structure computed from D1 — the same anchors
      // the backtest measured this plan under.
      const read =
        memory.state === "entered" || memory.state === "added" || memory.state === "scaled"
          ? await structureFor(meta, tracked.direction, gaps, tracked.enteredAt ?? legacyEnteredAt(tracked))
          : null;
      // 論點失效 — the thesis's own regime invalidation, checked against
      // today's ER(20). Written on the card as 「什麼會證明我看錯」 and
      // never checked by anything until now.
      const structure = read
        ? { ...read, regimeBroken: regimeBrokenFor(tracked.regime ?? null, read.er) }
        : null;

      // Everything the market did while nobody was looking. Only for a plan
      // already being watched: a first sighting has no gap to cover, and
      // treating one as if it did would fill plans on history.
      // 建議發出後一分鐘 — the fill may only be judged on price seen after
      // the recommendation had a minute to be acted on; the catch-up window
      // is bounded the same way so a dip before the push never fills.
      const recommendedMs = tracked.recommendedAt ? Date.parse(tracked.recommendedAt) : NaN;
      const armedFromMs = Number.isFinite(recommendedMs) ? recommendedMs + ENTRY_ARM_MS : NaN;
      const entryArmed = !Number.isFinite(armedFromMs) || Date.now() >= armedFromMs;
      const windowFrom = Number.isFinite(armedFromMs)
        ? new Date(Math.max(Date.parse(tracked.generatedAt), armedFromMs)).toISOString()
        : tracked.generatedAt;
      const window = samePlan
        ? await missedWindow(meta, previous?.updatedAt, windowFrom, gaps)
        : null;

      // 掛單已掛多久 — from the snapshot's own birth, which is the only stable
      // identity a plan has here.
      const generatedMs = Date.parse(tracked.generatedAt);
      const planAgeHours = Number.isFinite(generatedMs) ? (Date.now() - generatedMs) / 3_600_000 : null;

      const { memory: next, events } = advancePlan({
        direction: tracked.direction,
        plan,
        price: quote.price,
        priceAgeMinutes: quote.ageMinutes,
        memory,
        structure,
        window,
        planAgeHours,
        entryArmed,
        barsHeld: read?.barsHeld ?? null,
        lastClosedBar:
          plan.entry_style === "confirm" && (memory.state === "waiting" || memory.state === "touched")
            ? await lastClosedH4(meta, gaps)
            : null,
        eventAhead: eventFor(meta.symbol),
      });

      // 成交時間 — stamped once, on the sweep that saw the fill; the horizon
      // clock counts from here. Rows from before this existed stay null and
      // never time out (unknown is not a reason to close a trade).
      if (
        (next.state === "entered" || next.state === "added" || next.state === "scaled") &&
        !tracked.enteredAt &&
        events.some((e) => e.kind === "entered")
      ) {
        tracked.enteredAt = new Date().toISOString();
      }

      // No memory, no mouth. If this state cannot be persisted, the next
      // sweep will believe nothing happened and fire the identical events
      // again — the duplicate 已觸及進場 pushes were exactly this loop. An
      // event that cannot be remembered is not announced and not journalled;
      // the error is reported instead, once, here.
      try {
        await store.saveMonitorState({
          symbol: stateKey,
          // latest_signal ids are the symbol, not a uuid; the column is typed
          // uuid, so a non-uuid id is stored as null and identity lives in
          // `tracked.generatedAt` instead.
          signalId: /^[0-9a-f-]{36}$/i.test(latest.id) ? latest.id : null,
          lastPrice: quote.price,
          tracked,
          ...next,
        });
        // The write that lies: a save that throws is already handled below,
        // but a save the database accepts and then forgets never throws — it
        // just resets the state machine, and the next sweep replays the same
        // entered/stop/target push. That exact loop ran three times in an
        // afternoon. So the save is read back; a state that cannot be re-read
        // is treated as unsaved, and no-memory-no-mouth applies. One beat of
        // patience before the verdict — Neon's HTTP reads can trail a commit
        // by a moment, and an instant re-read reported healthy saves as lost.
        const matches = (echo: MonitorRow | null) =>
          echo?.state === next.state && echo?.tracked?.generatedAt === tracked.generatedAt;
        let echo = await store.getMonitorState(stateKey);
        if (!matches(echo)) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          echo = await store.getMonitorState(stateKey);
        }
        if (!matches(echo)) {
          throw new Error(
            "狀態寫入後重讀兩次都讀不回 —— 資料庫收下了寫入卻沒有留住" +
              "（最常見原因：資料庫整合替每個部署開新分支，DATABASE_URL 需改為固定分支）",
          );
        }
      } catch (err) {
        return {
          symbol: meta.symbol,
          paper,
          price: quote.price,
          state: next.state,
          events: events.map((e) => e.kind),
          notified: [],
          review: null,
          saveError: `監控狀態寫入失敗，本輪事件不通知不記錄（否則每輪重播）：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // 先結算，再通知 —— the order matters, and it was backwards.
      //
      // The classification (S1–S8, the reasoning, the severity, what it
      // tightens next) was computed here and written to the journal, but the
      // push had already gone out telling the reader to 「到 /review 記錄並選
      // 一個 S1–S8 停損原因」 — asking them to hand-do work the system had
      // just done, and never showing the answer. Resolving first lets the one
      // message carry the system's own conclusion.
      let review: string | null = null;
      let resolution: Awaited<ReturnType<typeof recordResolvedPlan>>["outcome"] = null;
      const resolved = events.find(
        (e) =>
          e.kind === "stop_hit" ||
          e.kind === "target_hit" ||
          e.kind === "structure_exit" ||
          e.kind === "thesis_exit" ||
          e.kind === "horizon_exit",
      );
      if (resolved && plan.entry !== null && plan.stop_loss !== null && plan.take_profit !== null) {
        const logged = await recordResolvedPlan({
          store,
          meta,
          // The journal must describe the trade that actually ran — the
          // snapshot's direction/grade/plan — not whatever analysis is newest.
          signal: { ...latest, direction: tracked.direction, grade: tracked.grade, trade_plan: plan },
          entry: plan.entry,
          stopLoss: plan.stop_loss,
          takeProfit: plan.take_profit,
          // 成交在被觸及的價位，不是現在的價位.
          //
          // This was the spot price unconditionally, which is only correct
          // when the level is hit the instant the monitor looks. At a median
          // 3.5-hour gap it is routinely wrong by hours, and wrong in the
          // most damaging direction available: a stop run through at 09:00
          // and recovered by 12:30 was booked at the 12:30 price — recording
          // a loss as a profit. A stop exits at the stop and a target exits
          // at the target; only a structure exit is genuinely at market.
          exitPrice:
            resolved.kind === "stop_hit"
              ? (next.activeStop ?? plan.stop_loss)
              : resolved.kind === "target_hit"
                ? plan.take_profit
                : quote.price,
          outcome:
            resolved.kind === "target_hit"
              ? "target_hit"
              : resolved.kind === "structure_exit"
                ? "structure_exit"
                : resolved.kind === "thesis_exit"
                  ? "thesis_exit"
                  : resolved.kind === "horizon_exit"
                    ? "horizon_exit"
                    : "stop_hit",
          // The banked half's price, when this trade scaled out before its
          // final exit — either earlier (state remembered as scaled) or in
          // this very sweep (scale_out event ahead of the resolving one).
          scaleOutPrice:
            memory.state === "scaled" || events.some((e) => e.kind === "scale_out")
              ? plan.take_profit
              : null,
          paper,
          // Whether NFP or FOMC landed between the plan's birth and its exit.
          // This was `false` with a promise to fill it in; S4 could therefore
          // never be assigned by the rules, and every release-driven stop was
          // filed as a direction or entry error and tightened the wrong knob.
          // The plan's generated_at bounds the window rather than the fill
          // time (which is not stored): a release the analysis could not
          // have known about is what S4 means.
          eventDuringHold:
            highImpactEventsBetween(new Date(tracked.generatedAt), new Date()).length > 0,
          gaps,
        });
        review = logged.note;
        resolution = logged.outcome;
      }

      // 沒通知過你進場，就不會通知你成交。
      //
      // This was `!paper` alone — no gate of any kind. A signal the consensus
      // bar had deliberately kept off the phone was still tracked as a real
      // plan, so the moment it filled the phone announced 已觸及進場價, and
      // that was the first the reader had ever heard of the trade. From the
      // outside it reads as 「交易跟進場同時」: there was no announcement, so
      // the fill *was* the announcement — and the two channels were
      // contradicting each other about the same signal.
      //
      // Undefined means a row written before this existed: treated as
      // announced, so a trade already in flight cannot go silent mid-way.
      const announced = tracked.announced ?? true;
      let notified: string[] = [];
      if (events.length > 0 && !paper && announced) {
        const results = await notifyAll(
          formatMonitorAlert(meta.symbol, tracked.direction, events, quote.ageMinutes, appUrl, {
            entry: plan.entry,
            generatedAt: tracked.generatedAt,
            // The newest stored analysis, not the tracked snapshot: an add-on
            // days later must know whether the thesis it would be adding to
            // still stands.
            analysisSupports:
              latest.trade_plan?.stance === "enter" && latest.direction === tracked.direction,
            // What the system concluded about this trade, when it just ended.
            resolution,
          }),
        );
        notified = results.filter((r) => r.ok).map((r) => r.channel);
      }

      // Where the trade stands, for the pre-event warning: R against the
      // original risk, and whether the stop already protects the entry.
      const risk0 = plan.entry !== null && plan.stop_loss !== null ? Math.abs(plan.entry - plan.stop_loss) : 0;
      const openR =
        plan.entry !== null && risk0 > 0
          ? Math.round(((tracked.direction === "long" ? quote.price - plan.entry : plan.entry - quote.price) / risk0) * 100) / 100
          : null;
      const protectedAtEntry =
        plan.entry !== null && next.activeStop !== null &&
        (tracked.direction === "long" ? next.activeStop >= plan.entry : next.activeStop <= plan.entry);

      return {
        symbol: meta.symbol,
        paper,
        price: quote.price,
        priceAgeMinutes: Math.round(quote.ageMinutes),
        state: next.state,
        events: events.map((e) => e.kind),
        notified: [...catchUp.map((c) => `${c}:建議補發`), ...notified],
        openR,
        protectedAtEntry,
        // Why the phone stayed quiet about a real event, in the sweep log —
        // otherwise a silent-but-tracked trade looks identical to a bug.
        muted: !paper && !announced ? pushWorthiness(latest).reason : undefined,
        review,
      };
    }),
  );

  const results = settled.map((s, i) =>
    s.status === "fulfilled"
      ? s.value
      : {
          symbol: targets[i].symbol,
          error: s.reason instanceof Error ? s.reason.message : String(s.reason),
        },
  );

  // 數據前的持倉警告 — the S4 intervention downgrades *new* signals ahead of
  // NFP and FOMC; nothing was telling the person already in a trade. When a
  // clock-derivable release is inside two hours and real positions are open,
  // one push lists them with the standard playbook (reduce or tighten).
  //
  // Deduped through the release table's first-writer-wins insert — the same
  // mechanism that stops a CPI print being announced twice — because this
  // route runs every five minutes and a two-hour window would otherwise fire
  // twenty-four times. One row per event occurrence, not per symbol: one push
  // naming all held symbols beats nine phones buzzing separately.
  let eventWarning: string | null = null;
  try {
    const event = eventAhead;
    const held = results.filter(
      (r): r is typeof r & { symbol: string; state: string; paper: boolean; openR?: number | null; protectedAtEntry?: boolean } =>
        "state" in r &&
        (r.state === "entered" || r.state === "added" || r.state === "scaled") &&
        "paper" in r &&
        r.paper === false,
    );
    if (event && held.length > 0) {
      const receipt = await store.recordRelease({
        seriesId: "event-warning",
        period: event.at.toISOString(),
        value: 0,
        previousValue: null,
        estimate: null,
      });
      if (receipt.isNew) {
        const hours = Math.floor(event.minutesAway / 60);
        const minutes = event.minutesAway % 60;
        // Per position, the concrete instruction — not a generic "consider".
        // ≥1R has already had its stop moved to entry by the monitor (see
        // PRE_EVENT_PROTECT_R); what is left is the positions that have not
        // paid yet, and for those the only sound mechanical answer is size.
        const lines = held.map((h) => {
          const r = h.openR != null ? `${h.openR > 0 ? "+" : ""}${h.openR}R` : "R 未知";
          const advice = h.protectedAtEntry
            ? "停損已在進場價，最差打平，可持有"
            : "尚未保本 —— 建議減半，或以現價出場後等公布再看";
          return `・${h.symbol} ${r}：${advice}`;
        });
        eventWarning =
          `⚠️ ${hours > 0 ? `${hours} 小時 ` : ""}${minutes} 分鐘後公布${event.label}。\n` +
          `目前持倉：\n${lines.join("\n")}\n` +
          `數據前後的行情不是技術面能預測的。公布前系統不會回報任何加倉點。`;
        await notifyAll(eventWarning);
      }
    }
  } catch {
    // A failed warning must not fail the monitoring that just ran.
  }

  // 即時數據公布. Checked here rather than only in the 4-hourly refresh because
  // "即時" is the whole point: a CPI print that lands at 20:30 would otherwise
  // sit unnoticed until the next scheduled scan, which can be four hours of the
  // move already gone. This pass is cheap — seven cached FRED series, no
  // pipelines — so it fits inside the same 60s budget as the price checks.
  //
  // It announces the print; it does not re-grade nine symbols here. The factor
  // enters scoring on the next signal built for each symbol, which is what the
  // impact window in config/data-releases.ts is sized for.
  const releaseGaps: string[] = [];
  let releases: Array<{ label: string; value: number; period: string }> = [];
  let releaseError: string | null = null;
  try {
    // Same reason as the refresh: no browser means no header keys, so the
    // stored ones are what let the calendar lookup work at all.
    const ingest = await withUserKeys(await storedApiKeys().catch(() => ({})), () =>
      ingestReleases(releaseGaps),
    );
    releases = ingest.fresh.map((f) => ({
      label: f.release.label,
      value: f.value,
      period: f.period,
    }));
    if (ingest.fresh.length > 0) {
      await notifyAll(formatReleaseAlert(ingest.fresh, appUrl));
    }
  } catch (err) {
    releaseError = err instanceof Error ? err.message : String(err);
  }

  // 週結摘要 — piggybacks on the most frequent schedule; its own window and
  // once-per-week marker live in lib/notify/weekly-digest.ts. A failure here
  // must not fail the monitoring that just ran.
  const digest = await maybeSendWeeklyDigest(store, appUrl).catch((err: unknown) => ({
    sent: false,
    reason: `週結摘要失敗：${err instanceof Error ? err.message : String(err)}`,
  }));

  // 日報 — the previous Taipei day's settled trades, once, after 07:00 Taipei.
  const daily = await maybeSendDailyReport(store, appUrl).catch((err: unknown) => ({
    sent: false,
    reason: `日報失敗：${err instanceof Error ? err.message : String(err)}`,
  }));

  // 日內紙上帳本 — the crypto M15 engine opens and resolves its paper trades
  // on the same five-minute clock. Best effort; it never fails the sweep.
  const intraday = await runIntradaySweepCapped(store, { appUrl })
    .then((r) =>
      r
        ? { opened: r.opened, resolved: r.resolved, note: r.stats?.note ?? null }
        : { opened: 0, resolved: 0, note: "日內掃描超過時間上限，本輪略過" },
    )
    .catch((err: unknown) => ({ opened: 0, resolved: 0, note: `日內掃描失敗：${err instanceof Error ? err.message : String(err)}` }));

  return json({
    ranAt: new Date().toISOString(),
    results,
    releases,
    releaseNotes: releaseGaps,
    releaseError,
    weeklyDigest: digest.sent ? digest.reason : undefined,
    dailyReport: daily.sent ? daily.reason : undefined,
    intraday,
  });
}
