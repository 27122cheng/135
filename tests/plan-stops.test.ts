import { check, report } from "./_harness";
import { collectCandidates, ENTRY_STOP_ATR, selectReferenceGeometry, stopsFor, type TradePlanInput } from "@/lib/analysis/trade-plan";

/**
 * 每個進場配自己的停損 — a pullback entry carries stops beyond its own level,
 * and no stop inside the noise ever reaches the backtest (USDJPY 2026-12-25:
 * a 0.02×ATR stop scored as "average win +114.92R").
 */

const atr = 1;
const market = { price: 100, label: "現價" };
const dip = { price: 99.05, label: "等回測", pullback: true };
const shared = [{ price: 99, label: "結構停損" }];

const own = stopsFor(dip, shared, "long", atr);
check("a pullback entry gets its own stops beyond its level", own.length === shared.length + ENTRY_STOP_ATR.length);
check("at 0.75 and 1.25 ATR below it (long)", own.some((s) => Math.abs(s.price - 98.3) < 1e-9) && own.some((s) => Math.abs(s.price - 97.8) < 1e-9), own.map((s) => s.price));
check("short stops sit above", stopsFor({ ...dip, price: 101 }, [], "short", atr).every((s) => s.price > 101));
check("a market entry keeps only the structural stops", stopsFor(market, shared, "long", atr).length === shared.length);
check("without an ATR nothing is invented", stopsFor(dip, shared, "long", null).length === shared.length);

// Every combination fails the target-distance screen (targets 20 ATR away),
// so the fallback runs. Before: it re-admitted the 0.05-ATR stop under the dip
// and the ratio rule picked it at 1:419.
const input = {
  symbol: "EURUSD",
  direction: "long",
  grade: "A",
  bias_items: [],
  narrative: "t",
  knownGaps: [],
  bias_score: 6,
  entry_structure_score: 5,
  total_score: 11,
  gradeForcesWait: false,
  atr,
  entryCandidates: [market, dip],
  slCandidates: shared,
  tpCandidates: [{ price: 120, label: "遠目標" }],
} as unknown as TradePlanInput;
const g = selectReferenceGeometry(input);
check("the fallback still finds a plan", g !== null);
check("and never a stop inside the noise", g !== null && Math.abs(g.entry - g.stopLoss) >= 0.6 * atr, g && { entry: g.entry, sl: g.stopLoss, rr: g.riskReward });
check("so the ratio is a real one", g !== null && g.riskReward < 100, g?.riskReward);

// collectCandidates marks pullbacks and adds the profile's levels.
const c = collectCandidates(
  {
    direction: "long",
    entry_zone: { low: 99.9, high: 100.1, reason: "現價" },
    stop_loss: { price: 98.5, structure: "D1 前低", reason: "結構外" },
    take_profits: [{ price: 103, structure: "D1 前高", reason: "第一障礙" }],
    entry_structures: [{ type: "D1 前低", timeframe: "D1", price: 99.2, role: "support", strength: 3, distance_pct: -0.8 }],
    volume_profile: {
      profile: { low: 98, high: 104, step: 0.25, bins: [], poc: 101.5, vah: 102.6, val: 99.6, source: "volume", bars: 20 },
      lastClose: 100, shape: "D", shapeLabel: "D", acceptance: "inside", pocMigration: null, priorPoc: null, tail: null,
      poor: { high: false, low: false }, lvns: [], nakedPocs: [104.5], lines: [],
    },
  } as unknown as Parameters<typeof collectCandidates>[0],
  1,
);
check("structure pullbacks are marked", c.entryCandidates.some((e) => e.price === 99.2 && (e as { pullback?: boolean }).pullback === true));
check("VAL is offered as a pullback entry", c.entryCandidates.some((e) => e.price === 99.6 && e.label.includes("VAL")));
check("the POC above is offered as a target", c.tpCandidates.some((t) => t.price === 101.5 && t.label.includes("POC")));
check("so are VAH and the naked POC", c.tpCandidates.some((t) => t.price === 102.6) && c.tpCandidates.some((t) => t.price === 104.5));
check("a level behind the trade is not a target", c.tpCandidates.every((t) => t.price > 100));

report("plan-stops");
