import { check, report } from "./_harness";
import {
  applyFactorValidation,
  cotRuleEvents,
  internalsRuleEvents,
  MIN_N,
  parseValidation,
  validateRule,
  type RuleEvent,
  type SymbolValidation,
} from "@/lib/analysis/factor-validation";
import { analyzeBigPlayers } from "@/lib/analysis/big-players";
import type { Candle } from "@/lib/data-sources/ohlcv";
import type { CotDetailRow } from "@/lib/data-sources/cftc-detail";
import type { BiasItem } from "@/types/signal";

/** 因子歷史驗證 — drift is not edge, overlap is not evidence, invalid rules go quiet. */

const day = (i: number) => new Date(Date.UTC(2015, 0, 1) + i * 86_400_000).toISOString();
function series(n: number, f: (i: number) => number): Candle[] {
  return Array.from({ length: n }, (_, i) => ({ time: day(i), open: f(i), high: f(i), low: f(i), close: f(i), volume: 1 }));
}

{
  // A steadily rising market: every long "wins", but so does every window.
  const up = series(1500, (i) => 100 + i * 0.1);
  const longs: RuleEvent[] = Array.from({ length: 40 }, (_, j) => ({ time: day(j * 30), direction: "long" }));
  const s = validateRule(longs, up, 10);
  check("a long rule in a rising market hits 100%", s.hitRate === 1, s);
  check("but so does the baseline, so the edge is zero", s.baseRate === 1 && s.edge === 0, s);
  check("and zero edge is invalid", s.verdict === "invalid", s.verdict);
}
{
  // Alternating 10-day legs: the rule calls each leg right; the baseline is ~50%.
  const zig = series(1500, (i) => 100 + (Math.floor(i / 10) % 2 === 0 ? i % 10 : 10 - (i % 10)));
  const ev: RuleEvent[] = [];
  for (let j = 0; j < 60; j++) ev.push({ time: day(j * 20 - 1 < 0 ? 0 : j * 20 - 1), direction: "long" });
  const s = validateRule(ev, zig, 10);
  check("a rule that calls the legs beats the baseline", s.edge !== null && s.edge >= 0.3 && s.verdict === "valid", s);
}
{
  // Overlap: twenty firings on consecutive days are one observation per window.
  const flat = series(400, (i) => 100 + (i % 2));
  const burst: RuleEvent[] = Array.from({ length: 20 }, (_, j) => ({ time: day(100 + j), direction: "long" }));
  const s = validateRule(burst, flat, 10);
  check("consecutive firings inside one window count once per window", s.n === 2, s.n);
  check("too few observations are 樣本不足", s.verdict === "insufficient" && MIN_N === 20);
  check("an event with no future is skipped", validateRule([{ time: day(398), direction: "long" }], flat, 10).n === 0);
}

// ── replay parity: the historical replay fires where the live analyzer votes
function weeks(n: number, f: (i: number) => { slow: number; fast: number }): CotDetailRow[] {
  return Array.from({ length: n }, (_, i) => {
    const v = f(i);
    return { reportDate: new Date(Date.UTC(2020, 0, 7 + i * 7)).toISOString().slice(0, 10), openInterest: 100_000, slow: { long: 0, short: 0, net: v.slow }, fast: { long: 0, short: 0, net: v.fast } };
  });
}
{
  const rows = weeks(80, (i) => ({ slow: i < 76 ? 0 : (i - 75) * 1_500, fast: 0 }));
  const live = analyzeBigPlayers({ symbol: "EURUSD", category: "forex" }, false, null, rows, "tff", new Date(Date.parse(`${rows[79].reportDate}T00:00:00Z`) + 3 * 86_400_000));
  const ev = cotRuleEvents([], rows, "tff", false);
  const lastSlow = ev["cot-slow-flow"].at(-1);
  check("the live vote and the replay agree on the last week", live.items.find((i) => i.rule === "cot-slow-flow")?.direction === "long" && lastSlow?.direction === "long", [lastSlow, live.items.map((i) => [i.rule, i.direction])]);
  check("replayed events are timed at publication, three days after the report date", lastSlow?.time.slice(0, 10) === new Date(Date.parse(`${rows[79].reportDate}T00:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10));
  const inverted = cotRuleEvents([], rows, "tff", true);
  check("an inverted contract flips the replayed direction", inverted["cot-slow-flow"].at(-1)?.direction === "short");
}
{
  const spy = series(60, () => 600);
  const ev = internalsRuleEvents({ rsp: series(60, (i) => 200 + i * 0.2), spy, vix: series(5, () => 30), vix3m: series(5, () => 25) });
  check("breadth fires on a 20-day equal-weight outperformance", ev.breadth.length > 0 && ev.breadth.every((e) => e.direction === "long"));
  check("VIX inversion fires short", ev["vix-term"].length === 5 && ev["vix-term"].every((e) => e.direction === "short"));
}

// ── applying a record
const item = (rule: string, weight: 0 | 1 | 2 = 1): BiasItem => ({ dimension: "籌碼面", factor: rule, direction: "long", weight, evidence: "e", source: "s", key: "cot-extreme", rule });
{
  const rec: SymbolValidation = {
    updatedAt: "2026-12-14T00:00:00Z",
    rules: {
      "cot-noncomm-crowding": { n: 30, hits: 9, hitRate: 0.3, baseRate: 0.5, edge: -0.2, meanReturnPct: -1, horizon: 20, verdict: "invalid", from: null, to: null },
      "cot-slow-flow": { n: 80, hits: 47, hitRate: 0.59, baseRate: 0.5, edge: 0.09, meanReturnPct: 0.8, horizon: 20, verdict: "valid", from: null, to: null },
      "cot-fast-flow": { n: 10, hits: 9, hitRate: 0.9, baseRate: 0.5, edge: 0.4, meanReturnPct: 2, horizon: 20, verdict: "insufficient", from: null, to: null },
    },
  };
  const items = [item("cot-noncomm-crowding"), item("cot-slow-flow"), item("cot-fast-flow"), { ...item("x"), rule: undefined }];
  const r = applyFactorValidation(items, rec);
  check("an invalid rule loses its vote", items[0].weight === 0 && items[0].direction === "neutral" && r.muted[0] === "cot-noncomm-crowding");
  check("and says why, with the numbers", items[0].factor.includes("無預測力") && items[0].factor.includes("30 次"), items[0].factor);
  check("a valid rule keeps its weight and carries its record", items[1].weight === 1 && items[1].evidence.includes("驗證有效") && r.confirmed[0] === "cot-slow-flow");
  check("an insufficient sample is untouched — never promoted", items[2].weight === 1 && items[2].evidence === "e");
  check("items without a rule are untouched", items[3].weight === 1);
  check("no record changes nothing", applyFactorValidation([item("cot-slow-flow")], null).muted.length === 0);
  check("the stored JSON round-trips", parseValidation(JSON.stringify({ XAUUSD: rec })).XAUUSD.rules["cot-slow-flow"].verdict === "valid");
  check("a corrupt setting reads as empty", Object.keys(parseValidation("{not json")).length === 0);
}

report("factor-validation");
