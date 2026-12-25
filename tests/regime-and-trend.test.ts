import { check, report, stubFetch } from "./_harness";
import { __resetCacheForTests } from "@/lib/data-sources/cache";
import { __resetQuotaForTests } from "@/lib/data-sources/quota";
import { regimeOfEr, REGIME_ER_RANGING, REGIME_ER_TRENDING } from "@/lib/analysis/lab";
import { evaluateAdoption, parseAdoptions, REGIME_MIN_TRADES, serializeAdoptions, type LabAdoption } from "@/lib/analysis/lab-adoption";
import { applyFactorValidation, cotRuleEvents, PROOF_GATED_RULES, type SymbolValidation } from "@/lib/analysis/factor-validation";
import { analyzeBigPlayers } from "@/lib/analysis/big-players";
import { analyzePositioning } from "@/lib/analysis/positioning";
import { FUNDAMENTALS_CONFIG } from "@/config/fundamentals";
import { COMMODITIES } from "@/types/signal";
import type { Candle } from "@/lib/data-sources/ohlcv";
import type { CotDetailRow } from "@/lib/data-sources/cftc-detail";

/** 依行情分類採用條件、擁擠順勢讀法. */

// ── market type
check("ER below 0.18 is ranging", regimeOfEr(REGIME_ER_RANGING - 0.01) === "ranging");
check("ER at 0.35 is trending", regimeOfEr(REGIME_ER_TRENDING) === "trending");
check("between is transitional", regimeOfEr(0.25) === "transitional");
check("no ER, no market type", regimeOfEr(null) === null && regimeOfEr(NaN) === null);

// A clean up-trend: ER near 1, so the newest bar is "trending".
const trend: Candle[] = Array.from({ length: 150 }, (_, i) => {
  const p = 100 + i;
  return { time: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(), open: p - 0.5, high: p + 0.5, low: p - 1, close: p, volume: 1000 };
});
const adoption = (regimes: LabAdoption["regimes"]): LabAdoption => ({
  symbol: "XAUUSD", direction: "long", ids: ["ema50-side"], labels: ["x"], timeframe: "D1",
  inSample: { trades: 100, hitRate: 0.6 }, outOfSample: { trades: 40, hitRate: 0.6 }, floor: 0.55, bars: 2500,
  adoptedAt: "2026-01-01T00:00:00Z", adoptedBy: "auto", ...(regimes ? { regimes } : {}),
});

{
  const good = evaluateAdoption(adoption({ trending: { trades: 40, hitRate: 0.6, expectancyR: 0.4 } }), trend);
  check("the bar reads as trending", good.regime?.current === "trending", good.regime);
  check("an edge in this market type keeps the gate open", good.met && good.regime?.verdict === "edge", good);
  const bad = evaluateAdoption(adoption({ trending: { trades: 40, hitRate: 0.45, expectancyR: -0.1 }, ranging: { trades: 60, hitRate: 0.7, expectancyR: 0.8 } }), trend);
  check("no edge in this market type shuts the gate", !bad.met && bad.regime?.verdict === "no-edge", bad);
  check("and says which market type and why", bad.checks.some((c) => c.id === "regime" && !c.met && c.label.includes("趨勢") && c.label.includes("-0.1R")), bad.checks);
  const thin = evaluateAdoption(adoption({ trending: { trades: REGIME_MIN_TRADES - 1, hitRate: 0.2, expectancyR: -1 } }), trend);
  check("a thin sample changes nothing", thin.met && thin.regime?.verdict === "thin", thin.regime);
  const legacy = evaluateAdoption(adoption(undefined), trend);
  check("an adoption from before the breakdown behaves as before", legacy.met && legacy.regime === null, legacy.regime);
}
{
  const list = [adoption({ trending: { trades: 40, hitRate: 0.6, expectancyR: 0.4 }, ranging: { trades: 10, hitRate: null, expectancyR: null } })];
  const back = parseAdoptions(serializeAdoptions(list))[0];
  check("the breakdown survives storage", back.regimes?.trending?.expectancyR === 0.4 && back.regimes?.ranging?.hitRate === null, back.regimes);
  check("a malformed breakdown is dropped, not trusted", parseAdoptions(JSON.stringify([{ ...list[0], regimes: { trending: { trades: "x" } } }]))[0].regimes === undefined);
}

// ── crowding read as a trend
check("the trend readings must prove themselves", PROOF_GATED_RULES.has("cot-fast-crowding-trend") && PROOF_GATED_RULES.has("cot-noncomm-crowding-trend"));
function weeks(n: number, fast: (i: number) => number): CotDetailRow[] {
  return Array.from({ length: n }, (_, i) => ({ reportDate: new Date(Date.UTC(2023, 0, 3 + i * 7)).toISOString().slice(0, 10), openInterest: 1e6, slow: { long: 0, short: 0, net: 0 }, fast: { long: 0, short: 0, net: fast(i) } }));
}
{
  const rows = weeks(100, (i) => (i === 99 ? 90_000 : (i % 10) * 1_000));
  const ev = cotRuleEvents([], rows, "disaggregated", false);
  check("the trend replay mirrors the contrarian one", ev["cot-fast-crowding-trend"].length === ev["cot-fast-crowding"].length && ev["cot-fast-crowding-trend"].at(-1)?.direction === "long" && ev["cot-fast-crowding"].at(-1)?.direction === "short");

  const now = new Date(Date.parse(`${rows[99].reportDate}T00:00:00Z`) + 3 * 86_400_000);
  const live = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", now);
  const cand = live.items.find((i) => i.rule === "cot-fast-crowding-trend");
  check("a crowded market emits the trend candidate at weight 0", cand?.weight === 0 && cand.direction === "neutral" && cand.candidateDirection === "long", cand);
  check("sharing the crowding key, so it can never stack with the contrarian vote", cand?.key === "cot-extreme");

  const stat = (verdict: "valid" | "invalid" | "insufficient") => ({ n: 25, hits: 20, hitRate: 0.8, baseRate: 0.5, edge: 0.3, meanReturnPct: 2, horizon: 20, verdict, from: null, to: null });
  const rec = (v: "valid" | "invalid" | "insufficient"): SymbolValidation => ({ updatedAt: "x", rules: { "cot-fast-crowding": { ...stat("invalid"), edge: -0.3 }, "cot-fast-crowding-trend": stat(v) } });

  const items = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", now).items;
  applyFactorValidation(items, rec("valid"));
  const promoted = items.find((i) => i.rule === "cot-fast-crowding-trend")!;
  const contrarian = items.find((i) => i.rule === "cot-fast-crowding")!;
  check("a valid record gives the candidate its vote", promoted.weight === 1 && promoted.direction === "long" && !promoted.factor.includes("候選規則"), promoted);
  check("while the failed contrarian reading goes quiet", contrarian.weight === 0 && contrarian.direction === "neutral");

  for (const v of ["invalid", "insufficient"] as const) {
    const again = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", now).items;
    applyFactorValidation(again, rec(v));
    const c = again.find((i) => i.rule === "cot-fast-crowding-trend")!;
    check(`a ${v} record never promotes`, c.weight === 0 && c.direction === "neutral", c);
  }
  const unproven = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", now).items;
  applyFactorValidation(unproven, null);
  check("no record at all never promotes", unproven.find((i) => i.rule === "cot-fast-crowding-trend")?.weight === 0);
  const stale = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", new Date(now.getTime() + 30 * 86_400_000));
  check("a stale report emits no candidate", !stale.items.some((i) => i.rule === "cot-fast-crowding-trend"));
}

async function main() {
  // The legacy positioning reading carries its own candidate.
  __resetCacheForTests();
  __resetQuotaForTests();
  const today = Date.now();
  const rows = Array.from({ length: 60 }, (_, i) => {
    const date = new Date(today - (59 - i) * 7 * 86_400_000 - 3 * 86_400_000).toISOString().slice(0, 10);
    const net = i === 59 ? 300_000 : 100_000 + (i % 7) * 10_000;
    return { report_date_as_yyyy_mm_dd: `${date}T00:00:00.000`, cftc_contract_market_code: "088691", noncomm_positions_long_all: String(net + 50_000), noncomm_positions_short_all: "50000", comm_positions_long_all: "1", comm_positions_short_all: "2", open_interest_all: "500000" };
  }).reverse();
  stubFetch(() => ({ status: 200, json: rows }));
  const meta = COMMODITIES.find((c) => c.symbol === "XAUUSD")!;
  const pos = await analyzePositioning(meta, FUNDAMENTALS_CONFIG.XAUUSD, []);
  const twin = pos.biasItems.find((i) => i.rule === "cot-noncomm-crowding-trend");
  check("a crowded legacy reading emits its trend candidate", twin?.weight === 0 && twin.candidateDirection === "long" && pos.extremeDirection === "short", [twin, pos.extremeDirection]);
  report("regime-and-trend");
}
void main();
