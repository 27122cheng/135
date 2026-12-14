import { check, report } from "./_harness";
import { conditionEdge, EDGE_MIN_RESOLVED, entryLevelReliability, RELIABILITY_MIN_DECIDED } from "@/lib/analysis/confidence";
import { backtestPlanGeometry, withBaseline } from "@/lib/analysis/backtest";
import type { Candle } from "@/lib/data-sources/ohlcv";
import type { PlanBacktest, TradeSignal } from "@/types/signal";

/** 條件優勢與位置可靠度 — two measurements that now move the confidence score. */

const bt = (over: Partial<PlanBacktest>): PlanBacktest => ({
  resolved: 40, wins: 22, losses: 15, timeouts: 0, hitRate: 0.6, expectancyR: 0.4,
  horizonBars: 20, lookbackBars: 400, hadAmbiguousBars: false, conditioned: true,
  baseline: { resolved: 200, hitRate: 0.5, expectancyR: 0.1 }, ...over,
});

{
  const good = conditionEdge(bt({}));
  check("a filter that beats the baseline by ≥0.15R earns +3", good.delta === 3 && good.edgeR === 0.3, good);
  check("and quotes both numbers", (good.factor ?? "").includes("0.4R") && (good.factor ?? "").includes("0.1R"), good.factor);
  const none = conditionEdge(bt({ expectancyR: 0.1 }));
  check("a filter that adds nothing costs -5", none.delta === -5 && (none.factor ?? "").includes("沒有加分"), none);
  const small = conditionEdge(bt({ expectancyR: 0.2 }));
  check("a small positive edge is neutral", small.delta === 0 && small.edgeR === 0.1, small);
  check("thin samples are ignored", conditionEdge(bt({ resolved: EDGE_MIN_RESOLVED - 1 })).delta === 0);
  check("a thin baseline is ignored", conditionEdge(bt({ baseline: { resolved: 10, hitRate: 0.5, expectancyR: -1 } })).delta === 0);
  check("an unconditioned result is its own baseline", conditionEdge(bt({ conditioned: false })).delta === 0);
  check("rows without a baseline are ignored", conditionEdge(bt({ baseline: undefined })).delta === 0);
}

function signal(rate: number, held: number, broke: number, price = 2322, role: "support" | "resistance" = "support"): TradeSignal {
  return {
    symbol: "XAUUSD", direction: "long", generated_at: "2026-12-14T00:00:00Z", bias_score: 8, entry_structure_score: 5, total_score: 13, grade: "A",
    entry_zone: { low: 2318, high: 2326, reason: "r" }, stop_loss: { price: 2304, structure: "s", reason: "r", invalidation: "i" },
    take_profits: [], bias_items: [], path_obstacles: [], news_digest: null, narrative: "n",
    entry_structures: [{ price, type: "需求區", role, timeframe: "H4", strength: 3, distance_pct: 0.1, reliability: { touches: held + broke, held, broke, rate } }],
    trade_plan: { stance: "enter", entry: 2322, stop_loss: 2304, take_profit: 2362, entry_reason: "e", stop_loss_reason: "s", take_profit_reason: "t", risk_reward: 2.2, confidence: "medium", summary: "s", add_ons: [], wait_for: null, decided_by: "ai" },
    plan_backtest: null, interventions: [], data_gaps: [],
  };
}

{
  const strong = entryLevelReliability(signal(78, 7, 2));
  check("a level that held ≥65% earns +3", strong.delta === 3 && (strong.factor ?? "").includes("7/9"), strong);
  const weak = entryLevelReliability(signal(33, 2, 4));
  check("a level that broke more than it held costs -5", weak.delta === -5 && (weak.factor ?? "").includes("打穿"), weak);
  check("the middle is neutral", entryLevelReliability(signal(55, 6, 5)).delta === 0);
  check("too few decided visits are ignored", entryLevelReliability(signal(100, RELIABILITY_MIN_DECIDED - 1, 0)).delta === 0);
  check("a level far from the entry does not count", entryLevelReliability(signal(90, 9, 1, 2200)).delta === 0);
  check("the wrong side does not count", entryLevelReliability(signal(90, 9, 1, 2322, "resistance")).delta === 0);
}

{
  // withBaseline: a conditioned result gets the unconditioned walk attached.
  const candles: Candle[] = [];
  let p = 100;
  for (let i = 0; i < 400; i++) {
    const next = p + (i % 7 < 4 ? 0.6 : -0.5);
    candles.push({ time: new Date(Date.UTC(2024, 0, 1 + i)).toISOString(), open: p, high: Math.max(p, next) + 0.4, low: Math.min(p, next) - 0.4, close: next, volume: 1000 });
    p = next;
  }
  const last = candles[candles.length - 1].close;
  const raw = backtestPlanGeometry("long", last - 1, last - 3, last + 3, candles, 20, "XAUUSD", "limit");
  check("the backtest ran", raw !== null, raw);
  const withBase = withBaseline(raw, "long", last - 1, last - 3, last + 3, candles, 20, "XAUUSD", "limit");
  if (raw?.conditioned) {
    check("a conditioned result carries a baseline", withBase?.baseline !== undefined && withBase?.baseline !== null, withBase?.baseline);
    check("the baseline sample is at least as large", (withBase?.baseline?.resolved ?? 0) >= raw.resolved, [withBase?.baseline?.resolved, raw.resolved]);
  } else {
    check("an unconditioned result is returned unchanged", withBase === raw);
  }
  check("null stays null", withBaseline(null, "long", 1, 0.9, 1.2, candles) === null);
}

report("edge-reliability");
