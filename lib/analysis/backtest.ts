import type { Candle } from "../data-sources/ohlcv";
import { categoryOf } from "./symbol-category";
import { totalCostFraction, tradingCostFor } from "@/config/trading-costs";
import { ema, macd, rsi } from "./indicators";
import { buildContext, type LabContext } from "./lab-conditions";
import { PROXIMITY_ATR } from "./proximity";
import { SCRATCH_R, classifyR, walkManaged } from "./lab-manage";

/**
 * Empirical check on a plan's stop/target geometry, computed locally from the
 * instrument's own historical candles — no AI, no extra API call.
 *
 * What it answers: "with a stop this far away and a target this far away,
 * managed the way this system actually manages a position, what has this
 * trade historically returned?" It walks every past bar, assumes an entry at
 * that close in the signal's direction, places the stop and target at the
 * *same relative distances* as the current plan, and then runs the shared
 * exit engine (lib/analysis/lab-manage.ts): half banked at a target worth at
 * least 2R, breakeven once the trade has proven itself by 2R, the stop
 * trailed behind newly confirmed swings, exit on an opposite CHoCH, closed
 * at the market at the horizon. The monitor applies those same rules to the
 * live position, so the measured number describes the trade that will
 * actually be taken — a static walk was measuring a trade nobody runs, and
 * failing plans the management would have scratched at breakeven instead of
 * losing.
 *
 * ## Conditioned on the regime
 *
 * The walk used to sample *every* bar, which measured the geometry against the
 * instrument's volatility over all conditions — including the half of history
 * pointing the other way. For a long plan that means most of the sample was
 * drawn from downtrends, and a hit rate computed that way is close to
 * meaningless as an answer to "will this target get hit from here".
 *
 * It now samples in **tiers of setup similarity**, strongest first, and uses
 * the strongest tier that still yields a real sample:
 *
 *  - T1: EMA50 side + MACD histogram sign + RSI side all agreeing with the
 *    signal's direction — bars that looked like *this* setup;
 *  - T2: EMA50 side + MACD sign;
 *  - T3: EMA50 side (the old conditioning);
 *  - T4: every bar (the old fallback).
 *
 * The tiering exists because the single-condition sample answered the wrong
 * question at the operator's 70% floor. The signals only fire when the
 * technical state agrees; sampling every same-side-of-EMA bar mixes in the
 * chop and the exhaustion days, drags the measured hit rate toward the
 * random-walk baseline (stop/(stop+target) ≈ 40% at 1:1.5), and fails
 * geometry that genuinely wins 70% of the time *under the conditions the
 * signal actually fires in*. Conditioning on more of the setup measures
 * P(win | setup), which is the number the floor is comparing against.
 *
 * Each tier still needs {@link MIN_CONDITIONED_RESOLVED} resolved samples —
 * a precise answer about the right question beats nothing, but a noisy answer
 * does not beat a solid broader one — and `basis` always says which tier
 * produced the number.
 *
 * ## What it still does NOT answer
 *
 * Whether this particular signal is good. Fundamentals and positioning are
 * weekly/monthly series and cannot be conditioned per-bar; they gate the
 * direction upstream (scoring, consensus) rather than the sample here. Read
 * the number as "this geometry, in this technical regime", not as the
 * strategy's win rate.
 */

export interface PlanBacktest {
  /** Sampled trades that ran to an exit (managed trades always do). */
  resolved: number;
  /** Trades whose net R cleared +SCRATCH_R. */
  wins: number;
  /** Trades whose net R fell below −SCRATCH_R. */
  losses: number;
  /** |net R| ≤ SCRATCH_R — breakeven washes the management manufactures. */
  scratches: number;
  /** Always 0 under managed exits (the horizon closes at the market). */
  timeouts: number;
  /** wins / (wins + losses) — scratches excluded. Null when nothing decisive. */
  hitRate: number | null;
  /**
   * Mean R per trade, net of trading cost, measured on the managed walk —
   * the number the floors compare. Positive means the geometry, managed the
   * way the monitor manages it, has been historically worth taking.
   */
  expectancyR: number | null;
  /**
   * 賠率結構 — the average winner and the average loser, in R.
   *
   * Expectancy alone cannot answer the question the operator actually asked
   * ("the trades it picks tend to make a little or stop out"), because
   * +0.3R is +0.3R whether it comes from 60% × 1.0R or 30% × 2.6R. Those are
   * not the same trade to hold, and only one of them is worth the screen
   * time. These are measured on the same managed walk as the expectancy, so
   * a card that shows +0.35R can also show what a win and a loss look like.
   * Null when the sample had no win (or no loss) to average.
   */
  avgWinR: number | null;
  avgLossR: number | null;
  /** avgWinR ÷ |avgLossR| — how many losers one winner pays for. */
  payoffRatio: number | null;
  horizonBars: number;
  lookbackBars: number;
  /** True when at least one sample touched both levels in the same bar. */
  hadAmbiguousBars: boolean;
  /** Whether the sample was restricted to bars trending the signal's way. */
  conditioned?: boolean;
  /** How the pullback entry was simulated — see EntryStyle. */
  entryStyle?: EntryStyle;
  /** How the sample was drawn, in words. Shown wherever the numbers are. */
  basis?: string;
  /**
   * Round-trip trading cost charged against every sampled trade, as a
   * percentage of entry. Never zero: a hit rate measured without spread
   * belongs to a strategy nobody can trade.
   */
  costPct?: number;
  /**
   * 條件優勢的對照組 — the same geometry, entry style and management walked
   * over every bar with no regime filter. A conditioned result that cannot
   * beat this has measured the market, not the condition. Attached by
   * {@link withBaseline}; absent on unconditioned results (they are the
   * baseline) and on rows written before it existed.
   */
  baseline?: { resolved: number; hitRate: number | null; expectancyR: number | null } | null;
}

/**
 * Below this many resolved samples a conditioned walk is dropped in favour of
 * the unconditional one: a precise answer about the right question beats
 * nothing, but a noisy answer about the right question does not beat a solid
 * answer about a broader one — especially now that this number *chooses* the
 * plan's geometry.
 */
const MIN_CONDITIONED_RESOLVED = 30;

/**
 * Per-bar technical state, aligned to the candle array. Computed once per
 * candles array (WeakMap) because the geometry search backtests dozens of
 * combinations against the same history.
 */
interface RegimeSeries {
  ema50: number[];
  /** null where the series hasn't warmed up. */
  hist: (number | null)[];
  rsi14: (number | null)[];
}

const regimeCache = new WeakMap<Candle[], RegimeSeries>();

/**
 * The managed walk needs the full structure context (swings, CHoCH, ATR).
 * Cached per candles array because the geometry search backtests dozens of
 * combinations against the same history and the context is identical for all
 * of them.
 */
const labCtxCache = new WeakMap<Candle[], LabContext>();

function labCtxOf(candles: Candle[]): LabContext {
  const cached = labCtxCache.get(candles);
  if (cached) return cached;
  const built = buildContext(candles);
  labCtxCache.set(candles, built);
  return built;
}

function regimeOf(candles: Candle[]): RegimeSeries {
  const cached = regimeCache.get(candles);
  if (cached) return cached;
  const closes = candles.map((c) => c.close);
  const align = <T>(series: T[]): (T | null)[] => {
    const out: (T | null)[] = new Array(closes.length).fill(null);
    const offset = closes.length - series.length;
    for (let i = 0; i < series.length; i++) out[offset + i] = series[i];
    return out;
  };
  const built: RegimeSeries = {
    ema50: ema(closes, 50),
    hist: align(macd(closes).histogram),
    rsi14: align(rsi(closes, 14)),
  };
  regimeCache.set(candles, built);
  return built;
}

/** The similarity tiers, strongest first. `null` predicate = unconditional. */
interface Tier {
  label: string;
  conditioned: boolean;
  accept: ((i: number, close: number) => boolean) | null;
}

function tiersFor(direction: "long" | "short", candles: Candle[]): Tier[] {
  const r = regimeOf(candles);
  const emaSide = (i: number, close: number) =>
    direction === "long" ? close > r.ema50[i] : close < r.ema50[i];
  const macdSide = (i: number) => {
    const h = r.hist[i];
    return h !== null && (direction === "long" ? h > 0 : h < 0);
  };
  const rsiSide = (i: number) => {
    const v = r.rsi14[i];
    return v !== null && (direction === "long" ? v > 50 : v < 50);
  };
  const side = direction === "long" ? "多頭" : "空頭";
  return [
    {
      label: `EMA50 ${side}側＋MACD 同向＋RSI 同側（與當前訊號同條件的日子）`,
      conditioned: true,
      accept: (i, c) => emaSide(i, c) && macdSide(i) && rsiSide(i),
    },
    {
      label: `EMA50 ${side}側＋MACD 同向`,
      conditioned: true,
      accept: (i, c) => emaSide(i, c) && macdSide(i),
    },
    {
      label: `EMA50 ${side}側`,
      conditioned: true,
      accept: (i, c) => emaSide(i, c),
    },
    { label: "全部 K 棒，不分格局", conditioned: false, accept: null },
  ];
}

/**
 * 掛單等回踩，不是收盤追進 — how long a pending entry stays live, in bars.
 *
 * The walk used to enter at EVERY qualifying bar's close: a market order on
 * every signal. But most plans this system writes are pullback limit orders
 * («等回測 H4 前低上緣»), and buying every extended close is a materially
 * worse trade than being filled on a dip into structure. The live sweep made
 * the cost visible: grade-A setups on GER40 and US30 had *every* geometry
 * measured as losing money, and the statistical veto — correctly, given what
 * it was shown — refused them all.
 *
 * Five bars, because that is roughly how long the order actually stands: the
 * scan reruns every 4 hours and withdraws a plan whose thesis has weakened,
 * so an order that has not filled within a few daily bars would have been
 * cancelled and replaced rather than left resting. An unfilled sample is not
 * a loss and not a win — it is a trade that never happened, and it is
 * excluded from the statistics with the fill rate reported alongside them.
 */
const FILL_WINDOW_BARS = 5;

/**
 * Below this the entry is at the market, not a pullback: rounding and the
 * mid-of-zone convention put "現價進場" a hair off the last close, and
 * treating that as a limit order would make it wait for a dip nobody planned.
 */
const MIN_PULLBACK_PCT = 0.0005;

/**
 * 回踩後確認 — the second way to take a pullback.
 *
 * A resting limit fills the moment price trades down to it, which means it
 * fills on every pullback that *keeps going* — the S1/S2 stop-outs the
 * journal keeps classifying are mostly this: bought the dip, the dip was a
 * breakdown. A confirmation entry waits for the same touch and then for a
 * completed bar to close back on the trade's side of the level; it enters
 * at that close. Worse price, fewer fills, and the one difference that
 * matters: the pullback has already been rejected before the trade exists.
 * Which of the two pays better is not a matter of taste — it is measured
 * here per geometry, and the plan carries whichever won.
 */
export type EntryStyle = "limit" | "confirm";
/** Bars after the touch in which a confirming close must appear. */
export const CONFIRM_WINDOW_BARS = 3;

export function backtestPlanGeometry(
  direction: "long" | "short",
  entry: number,
  stopLoss: number,
  takeProfit: number,
  candles: Candle[],
  horizonBars = 20,
  /**
   * Whose spread to charge. Optional so an unknown or user-added instrument
   * still gets backtested — but never free: the fallback is the index cost,
   * not zero. A hit rate with no spread in it is the one number in this
   * system most likely to be believed and most likely to be wrong.
   */
  symbol?: string,
  /** How the pullback is taken — see EntryStyle. Default: the resting limit. */
  entryStyle: EntryStyle = "limit",
): PlanBacktest | null {
  // A user-added crypto symbol used to fall through to the index spread,
  // which is an order of magnitude off what it actually pays.
  const category = categoryOf(symbol);
  const cost = tradingCostFor(category);
  // The per-bar carry is charged over half the horizon: trades resolve
  // somewhere inside it, and assuming the full horizon would over-charge
  // every fast winner.
  const costFraction = totalCostFraction(cost, horizonBars / 2);

  const tiers = tiersFor(direction, candles);
  const skipped: string[] = [];
  let last: PlanBacktest | null = null;
  for (const tier of tiers) {
    const result = walk(direction, entry, stopLoss, takeProfit, candles, horizonBars, tier, costFraction, entryStyle);
    if (!result) continue;
    last = result;
    if (result.resolved >= MIN_CONDITIONED_RESOLVED) {
      if (skipped.length > 0) {
        result.basis = `${result.basis}（更嚴的條件層樣本不足：${skipped.join("、")}）`;
      }
      return result;
    }
    skipped.push(`「${tier.label}」僅 ${result.resolved} 筆`);
  }
  return last;
}

/**
 * Attaches the unconditioned baseline to a conditioned result — one extra
 * walk, run once per signal on the final plan only (not inside the geometry
 * search, which calls backtestPlanGeometry many times).
 */
export function withBaseline(
  result: PlanBacktest | null,
  direction: "long" | "short",
  entry: number,
  stopLoss: number,
  takeProfit: number,
  candles: Candle[],
  horizonBars = 20,
  symbol?: string,
  entryStyle: EntryStyle = "limit",
): PlanBacktest | null {
  if (!result || result.conditioned !== true) return result;
  const cost = tradingCostFor(categoryOf(symbol));
  const costFraction = totalCostFraction(cost, horizonBars / 2);
  const all: Tier = { label: "全部 K 棒，不分格局", conditioned: false, accept: null };
  const base = walk(direction, entry, stopLoss, takeProfit, candles, horizonBars, all, costFraction, entryStyle);
  return {
    ...result,
    baseline: base ? { resolved: base.resolved, hitRate: base.hitRate, expectancyR: base.expectancyR } : null,
  };
}

function walk(
  direction: "long" | "short",
  entry: number,
  stopLoss: number,
  takeProfit: number,
  candles: Candle[],
  horizonBars: number,
  tier: Tier,
  /** Round-trip cost as a fraction of entry. Never zero — see config/trading-costs.ts. */
  costFraction: number,
  entryStyle: EntryStyle = "limit",
): PlanBacktest | null {
  if (entry <= 0 || candles.length < horizonBars + 20) return null;

  const slPct = Math.abs(entry - stopLoss) / entry;
  const tpPct = Math.abs(takeProfit - entry) / entry;
  if (!(slPct > 0) || !(tpPct > 0)) return null;
  // A target that cannot even cover the spread is not a trade at any hit
  // rate, and pretending otherwise is how a 100%-winning micro-scalp gets
  // recommended.
  if (tpPct <= costFraction) return null;

  // 這個計畫是掛單還是市價？ The plan's entry sits at some distance from the
  // price the analysis was standing on (the newest close). A long whose entry
  // is BELOW that price is a limit order waiting for a pullback — so the walk
  // must wait for one too, or it is measuring a different trade. See
  // FILL_WINDOW_BARS.
  const ctx = labCtxOf(candles);
  const refPrice = candles[candles.length - 1].close;
  const pullbackPct =
    refPrice > 0
      ? (direction === "long" ? refPrice - entry : entry - refPrice) / refPrice
      : 0;
  // Bounded by the live screen itself: `isNearEntry` only ever admits entry
  // structures within PROXIMITY_ATR of the entry zone, so a requested
  // pullback deeper than that is not an order this system would place — a
  // stale entry against a moved market, or a synthetic input. Simulating it
  // as a resting limit would answer with silence (nothing ever fills) when
  // the honest answer is the relative geometry measured at the market.
  const refAtr = ctx.atr[candles.length - 1];
  const withinLiveScreen =
    refAtr !== null && refAtr > 0 && refPrice > 0
      ? pullbackPct * refPrice <= refAtr * PROXIMITY_ATR
      : false;
  const isLimitOrder = pullbackPct > MIN_PULLBACK_PCT && withinLiveScreen;

  let wins = 0;
  let losses = 0;
  let scratches = 0;
  let sumR = 0;
  let sumWinR = 0;
  let sumLossR = 0;
  let hadAmbiguousBars = false;
  let sampled = 0;
  let unfilled = 0;

  const lastStart = candles.length - horizonBars - 1;
  for (let i = 0; i <= lastStart; i++) {
    const signalPrice = candles[i].close;
    if (!(signalPrice > 0)) continue;
    if (tier.accept) {
      // The first bars of every indicator are still converging from their
      // seeds, so they are skipped rather than classified on numbers that are
      // mostly the first close.
      if (i < 50) continue;
      if (!tier.accept(i, signalPrice)) continue;
    }
    sampled++;

    // 掛單模擬：on a pullback plan the order rests below (long) the price the
    // signal fired at, and only a bar that trades down to it fills. Nothing
    // here peeks — the level is set from bar i's close and the fill is looked
    // for on bars strictly after it.
    let entryBar = i;
    let e = signalPrice;
    if (isLimitOrder) {
      const limit =
        direction === "long"
          ? signalPrice * (1 - pullbackPct)
          : signalPrice * (1 + pullbackPct);
      let filled = -1;
      const last = Math.min(i + FILL_WINDOW_BARS, candles.length - 1);
      for (let j = i + 1; j <= last; j++) {
        const touched =
          direction === "long" ? candles[j].low <= limit : candles[j].high >= limit;
        if (touched) {
          filled = j;
          break;
        }
      }
      // Never filled: the order would have been cancelled with the plan. Not
      // a loss, not a win — a trade that did not happen.
      if (filled < 0) {
        unfilled++;
        continue;
      }
      entryBar = filled;
      e = limit;
      if (entryStyle === "confirm") {
        // 回踩後確認：the touch arms the entry; a completed bar closing back
        // on the trade's side within CONFIRM_WINDOW_BARS takes it, at that
        // close. No such close means the pullback was a breakdown — no trade.
        let confirmed = -1;
        const lastC = Math.min(filled + CONFIRM_WINDOW_BARS, candles.length - 1);
        for (let k = filled; k <= lastC; k++) {
          const back = direction === "long" ? candles[k].close > limit : candles[k].close < limit;
          if (back) {
            confirmed = k;
            break;
          }
        }
        if (confirmed < 0) {
          unfilled++;
          continue;
        }
        entryBar = confirmed;
        e = candles[confirmed].close;
      }
    }

    // The trailing buffer is measured in the entry bar's ATR; a bar without
    // one cannot be managed the way the live trade will be, so it is skipped
    // rather than simulated under different rules.
    const a = ctx.atr[entryBar];
    if (a === null || !(a > 0)) continue;

    const slLevel = direction === "long" ? e * (1 - slPct) : e * (1 + slPct);
    const tpLevel = direction === "long" ? e * (1 + tpPct) : e * (1 - tpPct);
    // The shared exit engine: scale-out at a ≥2R target, breakeven at 1R,
    // structure trailing, opposite CHoCH exit, market close at the horizon,
    // stop-first pessimism inside each bar, cost charged against every exit.
    // Identical to what the monitor runs on the live position.
    const exit = walkManaged({
      ctx,
      direction,
      firstBar: entryBar + 1,
      entry: e,
      stop: slLevel,
      target: tpLevel,
      entryAtr: a,
      horizon: horizonBars,
      costFraction,
    });
    if (!exit) continue;
    // Both levels inside one bar still resolves pessimistically (the walk
    // checks the stop first); flag it so the caveat can be shown.
    const firstBarOfTrade = candles[exit.exitIndex];
    if (
      exit.kind === "stop" &&
      (direction === "long"
        ? firstBarOfTrade.high >= tpLevel
        : firstBarOfTrade.low <= tpLevel)
    ) {
      hadAmbiguousBars = true;
    }
    sumR += exit.r;
    // Scratch-aware: the managed rules manufacture ±0R washes by design
    // (breakeven pullbacks, trailing steps), and counting them as losses
    // collapsed raw hit rates to 19–38% while expectancy barely moved —
    // see SCRATCH_R in lab-manage.ts. Scratches stay in the expectancy
    // (they cost the spread) and out of the rate.
    const kind = classifyR(exit.r);
    if (kind === "win") {
      wins++;
      sumWinR += exit.r;
    } else if (kind === "loss") {
      losses++;
      sumLossR += exit.r;
    } else scratches++;
  }

  const resolved = wins + losses + scratches;
  const decisive = wins + losses;
  const hitRate = decisive > 0 ? wins / decisive : null;
  const avgWinR = wins > 0 ? Math.round((sumWinR / wins) * 100) / 100 : null;
  const avgLossR = losses > 0 ? Math.round((sumLossR / losses) * 100) / 100 : null;

  return {
    resolved,
    wins,
    losses,
    scratches,
    // Managed trades always exit — at a level, on a flip, or at the market
    // when the horizon runs out — so nothing can time out any more.
    timeouts: 0,
    hitRate: hitRate === null ? null : Math.round(hitRate * 1000) / 1000,
    expectancyR: resolved > 0 ? Math.round((sumR / resolved) * 100) / 100 : null,
    avgWinR,
    avgLossR,
    payoffRatio:
      avgWinR !== null && avgLossR !== null && avgLossR !== 0
        ? Math.round((avgWinR / Math.abs(avgLossR)) * 100) / 100
        : null,
    horizonBars,
    lookbackBars: sampled,
    hadAmbiguousBars,
    conditioned: tier.conditioned,
    entryStyle: isLimitOrder ? entryStyle : "limit",
    costPct: Math.round(costFraction * 100 * 1000) / 1000,
    basis:
      `只取「${tier.label}」的 ${sampled} 根 K 棒為訊號點，` +
      (isLimitOrder
        ? entryStyle === "confirm"
          ? `依本計畫的回踩後確認進場模擬（價格先觸及訊號價下方 ${(pullbackPct * 100).toFixed(2)}% 的位置，` +
            `再於 ${CONFIRM_WINDOW_BARS} 根內收回價位之上才以該收盤進場；${FILL_WINDOW_BARS} 根內未觸及或未收回即視同撤單：` +
            `${sampled - unfilled} 筆成交、${unfilled} 筆未成交），`
          : `依本計畫的回踩掛單模擬（掛在訊號價下方 ${(pullbackPct * 100).toFixed(2)}%，` +
            `${FILL_WINDOW_BARS} 根內未成交就視同撤單：${sampled - unfilled} 筆成交、${unfilled} 筆未成交），`
        : `本計畫為現價進場，於訊號當根收盤成交，`) +
      `再依實際執行的管理規則模擬` +
      `（停利 ≥2R 先平一半、不足則全出、走完 2R 才保本、結構移停、反向 CHoCH 出場、逾時以市價結束），` +
      `勝率不含 |R|≤${SCRATCH_R} 的打平，已扣除來回交易成本 ${(costFraction * 100).toFixed(3)}%`,
  };
}
