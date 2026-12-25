import type { Candle } from "../data-sources/ohlcv";

/**
 * 支撐壓力可靠度 — how often this level actually held when price came to it.
 *
 * A level's `strength` counts touches. Touches say the market noticed the
 * price; they do not say what happened next. This walks the same history
 * and scores each visit: price reached the level and then moved away by
 * HOLD_ATR before closing through it by BREAK_ATR → 守住; the reverse →
 * 跌破／突破. The ratio is the number a trader wants beside a level before
 * leaning on it, and it is measured, not asserted.
 *
 * Pure and look-ahead free: a visit is judged only on the bars after it,
 * and the newest LIVE_BARS bars are excluded because their outcome is not
 * yet known.
 */

export interface LevelReliability {
  touches: number;
  held: number;
  broke: number;
  /** held / (held + broke), 0-100; null under MIN_TOUCHES decided visits. */
  rate: number | null;
}

export const HOLD_ATR = 0.5;
export const BREAK_ATR = 0.5;
export const LOOKAHEAD_BARS = 5;
export const LIVE_BARS = 2;
export const MIN_TOUCHES = 3;

export function levelReliability(
  candles: Candle[],
  price: number,
  role: "support" | "resistance",
  atr: number | null,
  tolerancePct = 0.15,
): LevelReliability {
  const none: LevelReliability = { touches: 0, held: 0, broke: 0, rate: null };
  if (!candles || candles.length < 10 || !(price > 0) || !atr || !(atr > 0)) return none;
  const tol = price * (tolerancePct / 100);
  const support = role === "support";
  let touches = 0;
  let held = 0;
  let broke = 0;
  const last = candles.length - LIVE_BARS;
  for (let i = 1; i < last; i++) {
    const c = candles[i];
    const reached = support ? c.low <= price + tol && c.close >= price - BREAK_ATR * atr : c.high >= price - tol && c.close <= price + BREAK_ATR * atr;
    if (!reached) continue;
    touches++;
    let outcome: "held" | "broke" | null = null;
    for (let j = i + 1; j <= Math.min(i + LOOKAHEAD_BARS, candles.length - 1) && outcome === null; j++) {
      const n = candles[j];
      if (support) {
        if (n.close < price - BREAK_ATR * atr) outcome = "broke";
        else if (n.high >= price + HOLD_ATR * atr) outcome = "held";
      } else {
        if (n.close > price + BREAK_ATR * atr) outcome = "broke";
        else if (n.low <= price - HOLD_ATR * atr) outcome = "held";
      }
    }
    if (outcome === "held") held++;
    else if (outcome === "broke") broke++;
    // One visit may span several bars: skip the bars that are still at the level.
    while (i + 1 < last) {
      const nx = candles[i + 1];
      const still = support ? nx.low <= price + tol && nx.close >= price - BREAK_ATR * atr : nx.high >= price - tol && nx.close <= price + BREAK_ATR * atr;
      if (!still) break;
      i++;
    }
  }
  const decided = held + broke;
  return { touches, held, broke, rate: decided >= MIN_TOUCHES ? Math.round((held / decided) * 100) : null };
}
