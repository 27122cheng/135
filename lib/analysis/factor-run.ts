import type { CommodityMeta } from "@/types/signal";
import type { FundamentalsConfig } from "@/config/fundamentals";
import { fetchCotReport } from "../data-sources/cftc";
import { detailKindFor, fetchCotDetail } from "../data-sources/cftc-detail";
import { fetchDeepD1 } from "../data-sources/deep-history";
import { fetchFredHistory } from "../data-sources/fred";
import { fetchViaProxy } from "../data-sources/yfinance";
import { CONSTITUENTS } from "./earnings";
import { technicalRuleEvents } from "./technical-replay";
import {
  COT_HORIZON,
  cotRuleEvents,
  DAILY_HORIZON,
  internalsRuleEvents,
  validateRule,
  type SymbolValidation,
} from "./factor-validation";

/** Ten years of weekly reports. */
export const VALIDATION_WEEKS = 520;

/**
 * One instrument's factor validation: ten years of price, CFTC and (for the
 * US indices) internals, every rule replayed and scored. Fetches run in
 * parallel; a missing source leaves its rules out rather than failing the run.
 */
export async function runFactorValidation(
  meta: CommodityMeta,
  config: FundamentalsConfig,
  gaps: string[],
  now: Date = new Date(),
): Promise<SymbolValidation | null> {
  const kind = detailKindFor(meta.category);
  const usIndex = meta.category === "index" && Boolean(CONSTITUENTS[meta.symbol]);
  const code = config.cotContractCode;
  const [price, legacy, detail, rsp, spy, vix, vix3m, hy] = await Promise.all([
    fetchDeepD1(meta, gaps),
    code ? fetchCotReport(meta.symbol, code, gaps, VALIDATION_WEEKS) : Promise.resolve(null),
    code ? fetchCotDetail(meta.symbol, code, kind, gaps, VALIDATION_WEEKS) : Promise.resolve(null),
    usIndex ? fetchViaProxy("RSP", "D1", gaps, "10y") : Promise.resolve(null),
    usIndex ? fetchViaProxy("SPY", "D1", gaps, "10y") : Promise.resolve(null),
    usIndex ? fetchViaProxy("^VIX", "D1", gaps, "10y") : Promise.resolve(null),
    usIndex ? fetchViaProxy("^VIX3M", "D1", gaps, "10y") : Promise.resolve(null),
    usIndex ? fetchFredHistory("BAMLH0A0HYM2", 10, gaps) : Promise.resolve(null),
  ]);
  if (!price || price.candles.length < 200) {
    gaps.push(`${meta.symbol} 深度日線不足，無法驗證因子`);
    return null;
  }
  const candles = price.candles;
  const rules: SymbolValidation["rules"] = {};
  // 技術面投票 — the analyzer itself replayed on every historical window.
  for (const [rule, ev] of Object.entries(technicalRuleEvents(candles))) {
    rules[rule] = validateRule(ev, candles, DAILY_HORIZON);
  }
  if (legacy || detail) {
    const events = cotRuleEvents(legacy ?? [], detail ?? [], kind, config.cotInverted);
    for (const [rule, ev] of Object.entries(events)) rules[rule] = validateRule(ev, candles, COT_HORIZON);
  }
  if (usIndex) {
    const events = internalsRuleEvents({
      rsp: rsp?.candles ?? null,
      spy: spy?.candles ?? null,
      vix: vix?.candles ?? null,
      vix3m: vix3m?.candles ?? null,
      hy,
    });
    for (const [rule, ev] of Object.entries(events)) rules[rule] = validateRule(ev, candles, DAILY_HORIZON);
  }
  return Object.keys(rules).length > 0 ? { updatedAt: now.toISOString(), rules } : null;
}
