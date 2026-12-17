import { check, report } from "./_harness";
import { planConfidence } from "@/lib/analysis/confidence";
import { applyFactorValidation, edgeZ, PROMOTE_Z, type RuleStat } from "@/lib/analysis/factor-validation";
import type { BiasItem, TradeSignal } from "@/types/signal";

/** 資料缺口計價、顯著性權重提升. */

function signal(gaps: string[]): TradeSignal {
  return {
    symbol: "EURUSD", direction: "long", generated_at: "2026-12-17T00:00:00Z", bias_score: 6, entry_structure_score: 4, total_score: 10, grade: "B",
    entry_zone: { low: 1, high: 1, reason: "r" }, stop_loss: { price: 0.99, structure: "s", reason: "r", invalidation: "i" },
    take_profits: [], bias_items: [], entry_structures: [], path_obstacles: [], news_digest: null, narrative: "n",
    trade_plan: { stance: "enter", entry: 1, stop_loss: 0.99, take_profit: 1.02, entry_reason: "e", stop_loss_reason: "s", take_profit_reason: "t", risk_reward: 2, confidence: "medium", summary: "s", add_ons: [], wait_for: null, decided_by: "ai" },
    plan_backtest: null, interventions: [], data_gaps: gaps,
  };
}
const factorOf = (gaps: string[]) => planConfidence(signal(gaps)).factors.find((f) => f.includes("資料缺口")) ?? "";

{
  const noCache = factorOf(["GDELT 新聞 (euro) 取得失敗：連線失敗（fetch failed），且無可用快取"]);
  check("「且無可用快取」 is missing data, charged in full", noCache.includes("(-3)") || noCache.includes("（-3）"), noCache);
  const cached = factorOf(["GDELT 新聞 (euro) HTTP 429，改用 4 小時前的快取結果"]);
  check("a served cache is the stale rate", cached.includes("（-1）") && cached.includes("1 項改用快取"), cached);
  const permanent = factorOf(["GER40 無對應的 CFTC COT 合約代碼（DAX 在 Eurex 交易），籌碼面不計"]);
  check("a permanent limitation is not charged", permanent === "", permanent);
  const scores = [signal([]), signal(["GER40 無對應的 CFTC COT 合約代碼（DAX 在 Eurex 交易），籌碼面不計"])].map((s) => planConfidence(s).score);
  check("so it leaves the score unchanged", scores[0] === scores[1], scores);
}

const stat = (over: Partial<RuleStat>): RuleStat => ({ n: 84, hits: 0, hitRate: 0.62, baseRate: 0.503, edge: 0.117, meanReturnPct: 1, horizon: 10, verdict: "valid", from: null, to: null, ...over });
const item = (weight: 0 | 1 | 2): BiasItem => ({ dimension: "技術面", factor: "W1 週線偏多", direction: "long", weight, evidence: "e", source: "s", rule: "tech-weekly" });
{
  const z = edgeZ(stat({}));
  check("z is the edge in standard errors of the baseline", z !== null && Math.abs(z - 2.14) < 0.05, z);
  const strong = stat({ n: 150, hitRate: 0.62, baseRate: 0.5 });
  check("a strong, well-sampled edge clears the promotion bar", (edgeZ(strong) ?? 0) >= PROMOTE_Z, edgeZ(strong));
  const promoted = [item(1)];
  applyFactorValidation(promoted, { updatedAt: "x", rules: { "tech-weekly": strong } });
  check("a significant valid rule at weight 1 is raised to 2", promoted[0].weight === 2 && promoted[0].factor.includes("權重提升為 2"), promoted[0]);
  const merely = [item(1)];
  applyFactorValidation(merely, { updatedAt: "x", rules: { "tech-weekly": stat({}) } });
  check("valid but not significant stays at 1", merely[0].weight === 1, merely[0]);
  const capped = [item(2)];
  applyFactorValidation(capped, { updatedAt: "x", rules: { "tech-weekly": strong } });
  check("weight 2 is the cap — never raised further", capped[0].weight === 2 && !capped[0].factor.includes("提升"));
  const muted = [item(0)];
  applyFactorValidation(muted, { updatedAt: "x", rules: { "tech-weekly": strong } });
  check("an item the analyzer weighted 0 (e.g. chop) is not promoted", muted[0].weight === 0);
}

report("gap-pricing-promotion");
