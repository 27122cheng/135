import type { Candle } from "../data-sources/ohlcv";
import { atr as computeAtr } from "./indicators";
import { analyzeTechnical } from "./technical";
import type { RuleEvent } from "./factor-validation";

/**
 * 技術面投票的歷史重播 — the technical analyzer itself, run on each
 * historical window, so the record measures exactly the rule that votes
 * live (same code, same thresholds, same chop down-weighting). Only items
 * that actually carried weight are counted as firings.
 *
 * Windows of WINDOW bars (enough for EMA200 and the swing structure), every
 * STEP bars — the forward windows are non-overlapping anyway, so a denser
 * sample would only cost time. Weekly bars are rebuilt from the daily ones
 * (Monday-start weeks) so the W1 rule is replayed too.
 */

export const WINDOW = 400;
export const STEP = 5;
export const TECH_RULES = [
  "tech-structure", "tech-ema-stack", "tech-ema-partial", "tech-rsi-divergence", "tech-macd", "tech-weekly",
  "prof-shape", "prof-acceptance", "prof-poc-migration", "prof-tail", "prof-poc-migration-fade",
];

export function weeklyFromDaily(d1: Candle[]): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  let key = "";
  for (const c of d1) {
    const t = new Date(c.time);
    const monday = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - ((t.getUTCDay() + 6) % 7)));
    const k = monday.toISOString().slice(0, 10);
    if (k !== key) {
      if (cur) out.push(cur);
      key = k;
      cur = { time: monday.toISOString(), open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
    } else if (cur) {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume = cur.volume !== null && c.volume !== null ? cur.volume + c.volume : null;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function technicalRuleEvents(d1: Candle[]): Record<string, RuleEvent[]> {
  const out: Record<string, RuleEvent[]> = Object.fromEntries(TECH_RULES.map((r) => [r, []]));
  if (d1.length < WINDOW + 20) return out;
  const weekly = weeklyFromDaily(d1);
  let w = 0;
  for (let i = WINDOW; i < d1.length; i += STEP) {
    const slice = d1.slice(i - WINDOW, i + 1);
    const last = slice[slice.length - 1];
    // Only completed weeks before this bar's week — the live W1 series ends
    // with the current (partial) week, which the last daily close represents.
    while (w < weekly.length && weekly[w].time <= last.time) w++;
    const w1 = weekly.slice(Math.max(0, w - 120), w);
    const gaps: string[] = [];
    const tech = analyzeTechnical({ D1: slice, W1: w1 }, last.close, computeAtr(slice, 14), gaps);
    for (const item of tech.biasItems) {
      if (!item.rule || !(item.rule in out)) continue;
      if (item.weight <= 0 || item.direction === "neutral") continue;
      out[item.rule].push({ time: last.time, direction: item.direction });
    }
  }
  // Candidates ship at weight 0, so they never fire above; their record is
  // the mirror of the rule they invert.
  out["prof-poc-migration-fade"] = out["prof-poc-migration"].map((e) => ({ time: e.time, direction: e.direction === "long" ? "short" : "long" }));
  return out;
}
