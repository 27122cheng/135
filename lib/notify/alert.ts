import { breadthOf } from "@/lib/analysis/evidence";
import { SCALE_OUT_MIN_R } from "@/lib/analysis/lab-manage";
import { ENTRY_ARM_MS, PENDING_ENTRY_MAX_HOURS } from "@/lib/monitor/plan-state";
import type { Grade, SignalRow, TradePlan, TradeSignal } from "@/types/signal";
import { getSetting } from "@/lib/settings";

/**
 * Decides whether a freshly built signal is worth interrupting someone for.
 *
 * The refresh runs every 4 hours. A gold setup that stays valid all day would
 * fire six identical alerts, and the seventh would be ignored along with every
 * real one after it. So the rule is *change*, not *state*: alert when the
 * recommendation is new or has materially moved, and stay quiet when it is the
 * same call restated.
 *
 * Pure function over the current signal and the last stored one — no fetching,
 * no side effects, so the thresholds are testable without a database.
 */

const GRADE_ORDER: Grade[] = ["no-trade", "C", "B", "A", "A+"];

function rank(grade: string): number {
  const i = GRADE_ORDER.indexOf(grade as Grade);
  return i < 0 ? 0 : i;
}

/**
 * Default push floor. Was "A" — a bar above the trading bar itself, which
 * produced the complaint that defined a month: the site holds B-grade
 * entries the scoring system explicitly declares tradeable, and the phone
 * never mentions any of them, so "one trade a month" was partly trades that
 * happened where nobody was told to look. The push floor now matches the
 * entry floor: if the rules would take it, the phone hears about it.
 * ALERT_MIN_GRADE in settings tightens it back for anyone who prefers quiet.
 */
export const DEFAULT_MIN_GRADE: Grade = "B";

/**
 * Async because the value can come from `app_settings` as well as the
 * environment — see lib/settings.ts. An unrecognised value falls back to the
 * default rather than throwing: a typo in a web form must not stop every alert.
 */
export async function configuredMinGrade(): Promise<Grade> {
  const raw = (await getSetting("ALERT_MIN_GRADE"))?.trim();
  return raw && (GRADE_ORDER as string[]).includes(raw) ? (raw as Grade) : DEFAULT_MIN_GRADE;
}

/**
 * Prices count as "the same" within this fraction of the entry. Markets move
 * a little between runs; re-alerting because the entry shifted 0.05% would be
 * noise, not information.
 */
const PRICE_TOLERANCE = 0.002;

function samePrice(a: number | null, b: number | null, reference: number): boolean {
  if (a === null || b === null) return a === b;
  if (!(reference > 0)) return a === b;
  return Math.abs(a - b) / reference <= PRICE_TOLERANCE;
}

/**
 * 同一張單 — two plans that describe the same trade within the price
 * tolerance the re-announcement check uses. The hourly rescan rewrites the
 * plan with a new generatedAt every hour; the levels drifting by less than
 * PRICE_TOLERANCE is the same recommendation, not a new one, and whatever
 * was already said about the first applies to the second.
 */
export function equivalentPlans(
  a: { direction: "long" | "short"; plan: Pick<TradePlan, "entry" | "stop_loss" | "take_profit"> } | null | undefined,
  b: { direction: "long" | "short"; plan: Pick<TradePlan, "entry" | "stop_loss" | "take_profit"> } | null | undefined,
): boolean {
  if (!a || !b || a.direction !== b.direction) return false;
  const ref = b.plan.entry ?? a.plan.entry ?? 0;
  return (
    samePrice(a.plan.entry, b.plan.entry, ref) &&
    samePrice(a.plan.stop_loss, b.plan.stop_loss, ref) &&
    samePrice(a.plan.take_profit, b.plan.take_profit, ref)
  );
}

/**
 * The first-writer-wins key that says "this plan's recommendation has been
 * pushed". Written by whichever route sends it first — the refresh sweep in
 * the normal case, the monitor when it starts tracking a plan the refresh
 * had to keep quiet about (market closed, another position open on the
 * symbol, or a rescan that judged it "unchanged" from one that was never
 * sent). Keyed by the plan's generatedAt; equivalent plans across rescans
 * inherit the flag on the tracked snapshot instead (see equivalentPlans).
 */
export const recommendationKey = (symbol: string) => `signal-pushed:${symbol}`;

export interface AlertDecision {
  alert: boolean;
  /** Why — surfaced in the refresh response so a silent run is explainable. */
  reason: string;
  /**
   * A category the route can dedupe against a persistent marker, for events
   * that keep being "true" without being *new*. shouldAlert is pure and has
   * no database, so it only names the category; the route decides the key.
   */
  dedupeCategory?: "held-weakened";
}

/**
 * How many dimensions must point the signal's way before it interrupts a phone.
 *
 * Was three of six — a bar set assuming six dimensions actually vote. In
 * practice several are dark on any given scan (no CFTC code on a custom
 * symbol, GDELT rate-limited, the calendar source down), so "three of six"
 * was routinely three-of-three-that-answered: unanimity dressed as
 * confluence, and one more reason the phone stayed silent for a month. Two
 * independent kinds of evidence is still a case rather than an indicator —
 * one dimension alone remains not enough — and the grade floor above already
 * did the quality gating this was doubling up on.
 */
export const MIN_CONSENSUS_DIMENSIONS = 2;

/**
 * 這個訊號值不值得吵你 —— the worthiness half of {@link shouldAlert}, on its own.
 *
 * `shouldAlert` answers two questions at once: is this signal worth a push at
 * all, and has anything *changed* since the last one. Only the first half is
 * a property of the signal, and three surfaces need it separately:
 *
 *  - the refresh route, deciding whether to announce a new signal;
 *  - the board, labelling a row the phone will never mention;
 *  - **the monitor**, which had no such check and is why this exists.
 *
 * The monitor pushed 已觸及進場價 for any non-paper plan, with no gate of any
 * kind. A signal the consensus bar had deliberately kept off the phone was
 * still tracked as a real plan, so the moment it filled the phone announced
 * its entry — and that was the first the reader had ever heard of the trade.
 * From the outside it looks exactly like 「交易跟進場同時」: there was no trade
 * announcement, so the fill *was* the announcement. Worse, the two channels
 * were contradicting each other about the same signal.
 *
 * The rule now is one rule: if you were never told to open the position, you
 * are not told about its entry, its add-ons, its trailing stop or its exit
 * either. It is still tracked, still journalled, still counted — 靜靜追蹤,
 * which is what the paper stream has always done.
 */
export function pushWorthiness(
  signal: Pick<TradeSignal, "trade_plan" | "grade" | "direction" | "bias_items">,
  minGrade: Grade = DEFAULT_MIN_GRADE,
): { worthy: boolean; reason: string | null } {
  const plan = signal.trade_plan;
  if (plan?.stance !== "enter") {
    return { worthy: false, reason: "本次為觀望，不是可進場的訊號" };
  }
  if (rank(signal.grade) < rank(minGrade)) {
    return { worthy: false, reason: `評等 ${signal.grade} 低於推播門檻 ${minGrade}` };
  }
  const agreeing = breadthOf(signal.direction, signal.bias_items ?? []).agreeing.length;
  if (agreeing < MIN_CONSENSUS_DIMENSIONS) {
    return {
      worthy: false,
      reason:
        `同向面向僅 ${agreeing} 個（推播需 ≥ ${MIN_CONSENSUS_DIMENSIONS}），` +
        `此訊號只在網站顯示，手機不會收到 —— 證據夠成立一筆交易，但還不夠打擾你`,
    };
  }
  if (plan.entry === null || plan.stop_loss === null || plan.take_profit === null) {
    return { worthy: false, reason: "進場計畫缺少價位，不發送" };
  }
  return { worthy: true, reason: null };
}

export function shouldAlert(
  current: TradeSignal,
  previous: SignalRow | null,
  minGrade: Grade = DEFAULT_MIN_GRADE,
  options: {
    /**
     * True while the monitor is holding an unresolved position on this symbol.
     * One trade at a time: until it hits its stop or target and lands in the
     * review, no new entry (and no "levels updated" re-announcement) goes to
     * the phone — that stream of same-symbol pushes was indistinguishable from
     * noise. Withdrawals still pass: "the thesis behind your open trade died"
     * is exactly what an interruption is for.
     */
    openTrade?: boolean;
    /**
     * True when the monitor already ran the previous signal's plan to its end
     * — filled and stopped, targeted, structure- or thesis-exited, or pulled
     * as expired/cancelled — and announced that. The signal's lifecycle is
     * over; a withdrawal on top would say 「尚未成交，視為取消掛單」 about a
     * trade the reader watched enter and exit an hour earlier. The live
     * sequence: 已觸及進場價 14:30, 結構翻轉出場 15:00, then 先前的進場訊號
     * 已失效／此訊號尚未成交 at 18:46 from the next rescan.
     */
    resolvedTrade?: boolean;
  } = {},
): AlertDecision {
  const plan = current.trade_plan;

  // A trade nobody can place is not worth a push notification. The analysis
  // still ran and the levels are still on the site; what is suppressed is the
  // interruption, because by the time the market reopens the gap will have
  // moved the entry out from under it — spot gold opened one session 2.4% above
  // the previous close while an alert built on that close sat unread.
  if (current.market_closed) {
    return {
      alert: false,
      reason: current.market_closed_reason ?? "市場休市，不發送",
    };
  }

  if (plan.stance !== "enter") {
    // A withdrawal only makes sense for a trade that was announced, and
    // announcement now requires consensus — so the withdrawal checks the same
    // bar against the *previous* signal's own evidence. Without this, muting a
    // narrow trade would still let its disappearance ping the phone.
    // The trade you were told about, disappearing.
    //
    // Silence here is what made "telegram 有交易但網站沒有" a real complaint
    // rather than a misreading: the 08:54 sweep found A+ and announced it, the
    // next sweep found no-trade and said nothing, and the site — correctly
    // showing the newer row — had nothing to show. Nobody was wrong and nobody
    // was told. A recommendation that is withdrawn has to be withdrawn out
    // loud; that is the same duty that made it worth announcing.
    const prev = previous?.trade_plan;
    if (
      prev?.stance === "enter" &&
      previous !== null &&
      rank(previous.grade) >= rank(minGrade) &&
      breadthOf(previous.direction, previous.bias_items ?? []).agreeing.length >=
        MIN_CONSENSUS_DIMENSIONS
    ) {
      // Two different messages hide behind one transition. A *pending* entry
      // that the new scan no longer supports is a cancelled order — 已失效 is
      // exactly right. But once the monitor has filled it, the same words read
      // as "your trade was cancelled", which is false: a trade in flight
      // outlives the signal that opened it, and only the exit rules (stop,
      // target, breakeven, structure) close it. The live sequence that forced
      // this: 已觸及進場價 at 20:16, followed minutes later by 先前的進場訊號
      // 已失效 — the reader asked, reasonably, why their filled trade was
      // "cancelled". It wasn't; the message just couldn't say so.
      if (options.resolvedTrade) {
        // Nothing left to withdraw: the trade this signal opened has already
        // been closed and reported by the monitor. Three messages tell the
        // whole story (建議 → 進場 → 出場); a fourth saying it never filled
        // is false.
        return { alert: false, reason: "先前訊號的交易已由監控結算並通知，不另發取消" };
      }
      if (options.openTrade) {
        // Named so the route can dedupe: a setup sitting right on the
        // geometry floor can flip enter→wait→enter→wait across consecutive
        // scans, and the "back to enter" edge is silently swallowed by the
        // openTrade suppression a few lines below — so every "back to wait"
        // edge looked, from here alone, exactly like the first one. Without a
        // route-level per-position dedupe this fires on every oscillation.
        return {
          alert: true,
          reason: "持倉中的進場論點已轉弱（僅通知，持倉不取消）",
          dedupeCategory: "held-weakened",
        };
      }
      return { alert: true, reason: "先前的進場訊號已失效" };
    }
    return { alert: false, reason: "觀望，不發送" };
  }
  if (options.openTrade) {
    return {
      alert: false,
      reason: "此商品尚有追蹤中的未平倉交易，須先止盈或止損並記入復盤；新訊號僅顯示於網站",
    };
  }
  if (rank(current.grade) < rank(minGrade)) {
    return { alert: false, reason: `評等 ${current.grade} 低於門檻 ${minGrade}` };
  }
  // 一致性門檻。The grade measures how much evidence there is; this measures
  // how many independent dimensions it came from, and a phone interruption is
  // reserved for trades where at least three agree. Narrower trades still
  // exist, still store, still show on the site — the site is where you go
  // looking, the push is what comes looking for you, and those deserve
  // different bars. This is why the board can show a trade the phone never
  // mentioned: that is the design, not a missed message.
  const consensus = breadthOf(current.direction, current.bias_items ?? []);
  if (consensus.agreeing.length < MIN_CONSENSUS_DIMENSIONS) {
    return {
      alert: false,
      reason:
        `同向面向僅 ${consensus.agreeing.length} 個（推播需 ≥ ${MIN_CONSENSUS_DIMENSIONS}），` +
        `訊號僅顯示於網站`,
    };
  }

  if (plan.entry === null || plan.stop_loss === null || plan.take_profit === null) {
    // A grade that says "enter" without a full set of levels is a bug
    // elsewhere; alerting on it would push an unusable recommendation.
    return { alert: false, reason: "進場計畫缺少價位，不發送" };
  }

  if (!previous) {
    return { alert: true, reason: "首次出現可執行訊號" };
  }

  const prevPlan = previous.trade_plan;
  if (prevPlan?.stance !== "enter") {
    return { alert: true, reason: "由觀望轉為進場" };
  }
  if (previous.direction !== current.direction) {
    return { alert: true, reason: `方向由 ${previous.direction} 轉為 ${current.direction}` };
  }
  if (rank(current.grade) > rank(previous.grade)) {
    return { alert: true, reason: `評等由 ${previous.grade} 提升為 ${current.grade}` };
  }

  const ref = plan.entry;
  const unchanged =
    samePrice(plan.entry, prevPlan.entry ?? null, ref) &&
    samePrice(plan.stop_loss, prevPlan.stop_loss ?? null, ref) &&
    samePrice(plan.take_profit, prevPlan.take_profit ?? null, ref);

  if (unchanged) {
    return { alert: false, reason: "與上次相同的建議，不重複發送" };
  }
  return { alert: true, reason: "進場／停損／停利價位已更新" };
}

function fmt(n: number | null): string {
  if (n === null) return "—";
  // Enough precision for FX without turning index levels into noise.
  return Math.abs(n) < 10 ? n.toFixed(5) : n.toFixed(2);
}

/**
 * The message body. Telegram-flavoured HTML; the Discord channel strips tags.
 * Deliberately compact — an alert is read on a lock screen.
 */
/**
 * 即時數據公布 alert — sent by the 5-minute monitor the moment a tracked print
 * appears, hours before the next scheduled scan would have noticed it.
 *
 * Deliberately states the number and the direction of the surprise but **not**
 * a trade. Re-grading nine symbols is a separate, slower job, and a message
 * that said "CPI hot → 黃金做空" would be a recommendation the scoring engine
 * hasn't actually made yet.
 */
export function formatReleaseAlert(
  fresh: Array<{
    release: { label: string; usdImpact: "stronger" | "weaker"; impactHours: number };
    value: number;
    previous: number | null;
    period: string;
  }>,
  appUrl?: string,
): string {
  const lines: Array<string | null> = [
    `<b>數據公布</b>（${fresh.length} 項）`,
  ];

  for (const f of fresh) {
    const hotter = f.previous !== null ? f.value > f.previous : null;
    const move =
      hotter === null
        ? "無前值可比"
        : `前值 ${fmt(f.previous)} → ${hotter ? "上升" : "下降"}`;
    // The dollar read only follows from the *direction* of the move, so it is
    // omitted entirely when there is nothing to compare against.
    const usd =
      hotter === null
        ? ""
        : `，美元偏${(hotter ? f.release.usdImpact : f.release.usdImpact === "stronger" ? "weaker" : "stronger") === "stronger" ? "強" : "弱"}`;
    lines.push(`${f.release.label} ${fmt(f.value)}（${f.period}，${move}${usd}）`);
  }

  lines.push("", `<i>下次掃描會把這些納入計分，影響窗 ${Math.max(...fresh.map((f) => f.release.impactHours))} 小時內有效。</i>`);
  if (appUrl) lines.push(appUrl);
  return lines.filter((l) => l !== null).join("\n");
}

export function formatAlert(
  signal: TradeSignal,
  reason: string,
  appUrl?: string,
  options: {
    /** The monitor holds a filled, unresolved position on this symbol. */
    openTrade?: boolean;
    /** That position's stop currently in force, for the held-position notice. */
    activeStop?: number | null;
  } = {},
): string {
  const plan = signal.trade_plan;
  const dir = signal.direction === "long" ? "做多 ▲" : "做空 ▼";

  // A withdrawal is not a trade card with empty prices. It has one job — tell
  // you the thing you were told about is off — and printing 進場 — 停損 — over
  // it would read as a plan with missing numbers.
  if (plan.stance !== "enter") {
    // Held position: the analysis flipped, the trade did not. Say both, in
    // that order, or the reader concludes their filled trade was cancelled —
    // see the matching branch in shouldAlert.
    if (options.openTrade) {
      const held = [
        `🟡 <b>${signal.symbol} 分析已轉觀望 —— 持倉不受影響</b>`,
        `持倉照舊由出場規則管理` +
          (options.activeStop != null ? `，目前停損 ${fmt(options.activeStop)}` : "") +
          `。論點轉弱，可自行收緊停損或減碼；系統不會替你平倉。`,
        "",
        `<i>觸發：${reason}</i>`,
      ];
      if (appUrl) held.push(appUrl);
      return held.filter((l) => l !== null).join("\n");
    }
    // A withdrawal only makes sense for a trade that was announced, and
    // announcement now requires consensus — so the withdrawal checks the same
    // bar against the *previous* signal's own evidence. Without this, muting a
    // narrow trade would still let its disappearance ping the phone.
    const withdrawal = [
      `⚪ <b>${signal.symbol} 先前的進場訊號已失效</b>`,
      `尚未成交，視為取消掛單。本次掃描：${signal.grade}，${plan.wait_for ? "觀望" : "不進場"}`,
      plan.wait_for ? `等待條件：${plan.wait_for}` : null,
      "",
      `<i>觸發：${reason}</i>`,
    ];
    if (appUrl) withdrawal.push(appUrl);
    return withdrawal.filter((l) => l !== null).join("\n");
  }

  // 乾淨、簡單、該有的一眼看到 — the card is read on a lock screen. Order:
  // what and which way, the three prices with what each costs or pays,
  // the two rules the reader must know before touching the order (one
  // minute, validity), then one line each of why / evidence / management.
  // Everything else lives on the site.
  const e = plan.entry;
  const sl = plan.stop_loss;
  const tp = plan.take_profit;
  const pct = (px: number | null) =>
    e !== null && px !== null && e > 0
      ? `${((signal.direction === "long" ? px - e : e - px) / e * 100) >= 0 ? "+" : ""}${(((signal.direction === "long" ? px - e : e - px) / e) * 100).toFixed(2)}%`
      : "";
  const risk = e !== null && sl !== null ? Math.abs(e - sl) : null;
  const rr =
    plan.risk_reward !== null
      ? plan.risk_reward
      : risk !== null && risk > 0 && tp !== null
        ? Math.round((Math.abs(tp - e!) / risk) * 100) / 100
        : null;
  const validUntil = (() => {
    const t = Date.parse(signal.generated_at);
    return Number.isFinite(t)
      ? new Date(t + PENDING_ENTRY_MAX_HOURS * 3_600_000).toISOString().slice(5, 16).replace("T", " ") + " UTC"
      : null;
  })();
  const scaleOut = risk !== null && risk > 0 && tp !== null && Math.abs(tp - e!) / risk >= SCALE_OUT_MIN_R;
  const bt = signal.plan_backtest;
  const baseRate = signal.quant?.plan?.baseRate ?? null;
  const evidence =
    bt && bt.resolved > 0
      ? `📊 實測：${bt.expectancyR !== null ? `期望值 ${bt.expectancyR > 0 ? "+" : ""}${bt.expectancyR}R・` : ""}${
          bt.hitRate !== null ? `勝率 ${Math.round(bt.hitRate * 100)}%・` : ""
        }${bt.resolved} 筆（含交易管理與成本）${baseRate !== null ? `・不挑時機基準率 ${Math.round(baseRate * 100)}%` : ""}`
      : null;
  const strongPoint = (signal.news_digest?.key_points ?? []).find((k) => k.impact === signal.direction);
  // 訂單流 — one line, volume-backed instruments only, and only the reads
  // that fired. FX shows nothing here: a range proxy is not worth a phone line.
  const of = signal.order_flow ?? null;
  const flowParts =
    of && of.source === "volume"
      ? [
          of.cvdTrend === "up" ? "CVD 淨買" : of.cvdTrend === "down" ? "CVD 淨賣" : null,
          of.divergence === "bearish" ? "頂背離" : of.divergence === "bullish" ? "底背離" : null,
          of.absorption ? `吸收 ${fmt(of.absorption.price)}` : null,
          of.pullbackVolumeRatio !== null && of.pullbackVolumeRatio <= 0.8
            ? "回檔量縮"
            : of.pullbackVolumeRatio !== null && of.pullbackVolumeRatio >= 1.2
              ? "回檔放量"
              : null,
          of.climax ? `${of.climax.kind === "buying" ? "買盤" : "賣盤"}高潮` : null,
        ].filter((p): p is string => p !== null)
      : [];

  const flags = [
    signal.interventions.length > 0 ? `已套用 ${signal.interventions.length} 項干涉` : null,
    signal.data_gaps.length > 0 ? `資料缺口 ${signal.data_gaps.length} 項` : null,
  ].filter((f): f is string => f !== null);

  const lines: Array<string | null> = [
    `${signal.direction === "long" ? "🟢" : "🔴"} <b>${signal.symbol} ${dir}　${signal.grade}</b>`,
    "",
    `進場${plan.swing ? "（當沖）" : ""}　<b>${fmt(e)}</b>　${plan.entry_style === "confirm" ? "回踩後收回確認再進（觸及時另行通知）" : "回踩掛單"}`,
    `停損　${fmt(sl)}　${pct(sl)}`,
    `停利　${fmt(tp)}　${pct(tp)}${rr !== null ? `　風報比 1:${rr}` : ""}`,
    risk !== null ? `停損距離 ${fmt(risk)}　→ 部位 = 可承受虧損 ÷ ${fmt(risk)}` : null,
    "",
    `⏱ 建議發出後 <b>${Math.round(ENTRY_ARM_MS / 1000)} 秒內不進場</b>；觸及進場價會另行通知`,
    validUntil ? `📅 掛單有效至 ${validUntil}（未回踩自動撤單）` : null,
    "",
    `📌 ${plan.summary}`,
    strongPoint ? `📰 ${strongPoint.point}` : null,
    evidence,
    flowParts.length > 0 ? `📶 訂單流：${flowParts.join("｜")}` : null,
    signal.market_depth?.bigPlayers?.headline ? `🐋 大戶：${signal.market_depth.bigPlayers.headline}` : null,
    signal.context_record && signal.context_record.lines.length > 0
      ? `📈 情境實績：${signal.context_record.lines.slice(0, 2).join("｜")}`
      : null,
    `🛠 進場後：${scaleOut ? "觸及停利先平一半保本追蹤" : "觸及停利整筆出場"}｜2R 保本｜新 swing 移停｜反向 CHoCH 出場（監控自動提醒）`,
    plan.add_ons.length > 0 ? `➕ 加倉點 ${plan.add_ons.map((a) => fmt(a.price)).join(" / ")}（到達時提醒）` : null,
    plan.swing
      ? `🌊 波段：進場 ${fmt(plan.swing.entry)}｜停損 ${fmt(plan.swing.stop_loss)}｜停利 ${fmt(plan.swing.take_profit)}（1:${plan.swing.risk_reward}）｜監控與復盤只追蹤當沖主計畫`
      : null,
    flags.length > 0 ? `<i>${flags.join("｜")}</i>` : null,
    "",
    `<i>觸發：${reason}</i>`,
  ];
  if (appUrl) lines.push(appUrl);

  return lines.filter((l) => l !== null).join("\n");
}
