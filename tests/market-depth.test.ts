import { check, report, stubFetch } from "./_harness";
import { __resetCacheForTests } from "@/lib/data-sources/cache";
import { __resetQuotaForTests } from "@/lib/data-sources/quota";
import { detailKindFor, fetchCotDetail, parseCotDetail, type CotDetailRow } from "@/lib/data-sources/cftc-detail";
import { parseEarningsDay, type EarningsRow } from "@/lib/data-sources/earnings-calendar";
import { analyzeBigPlayers, positionIndex, INDEX_WEEKS } from "@/lib/analysis/big-players";
import { analyzeEarnings, reportInstant, seasonStats, upcomingConstituentReports } from "@/lib/analysis/earnings";
import { analyzeInternals } from "@/lib/analysis/internals";
import type { CotReport } from "@/lib/data-sources/cftc";
import type { Candle } from "@/lib/data-sources/ohlcv";

/** 大戶動向・財報・盤面 — fixtures use the live response shapes. */

// ── CFTC split reports: the irregular column names as the API returns them
{
  const tff = parseCotDetail([{ report_date_as_yyyy_mm_dd: "2026-12-08T00:00:00.000", open_interest_all: "911914", asset_mgr_positions_long: "491449", asset_mgr_positions_short: "249961", lev_money_positions_long: "106604", lev_money_positions_short: "188184" }], "tff");
  check("TFF parses asset managers and leveraged funds", tff[0]?.slow.net === 241488 && tff[0]?.fast.net === -81580 && tff[0]?.reportDate === "2026-12-08", tff[0]);
  const dis = parseCotDetail([{ report_date_as_yyyy_mm_dd: "2026-12-08T00:00:00.000", open_interest_all: "352525", prod_merc_positions_long: "12946", prod_merc_positions_short: "12425", m_money_positions_long_all: "124338", m_money_positions_short_all: "25487" }], "disaggregated");
  check("Disaggregated parses producers and managed money", dis[0]?.slow.net === 521 && dis[0]?.fast.net === 98851, dis[0]);
  check("a row missing a column is dropped, not zero-filled", parseCotDetail([{ report_date_as_yyyy_mm_dd: "2026-12-08", asset_mgr_positions_long: "1" }], "tff").length === 0);
  check("gold and crude use the commodity report", detailKindFor("metal") === "disaggregated" && detailKindFor("energy") === "disaggregated");
  check("indices and currencies use the financial report", detailKindFor("index") === "tff" && detailKindFor("forex") === "tff");
}

function weeks(n: number, net: (i: number) => { slow: number; fast: number }, oi = 100_000): CotDetailRow[] {
  return Array.from({ length: n }, (_, i) => {
    const v = net(i);
    return { reportDate: new Date(Date.UTC(2024, 0, 2 + i * 7)).toISOString().slice(0, 10), openInterest: oi, slow: { long: 0, short: 0, net: v.slow }, fast: { long: 0, short: 0, net: v.fast } };
  });
}
const NOW = (rows: CotDetailRow[]) => new Date(Date.parse(`${rows[rows.length - 1].reportDate}T00:00:00Z`) + 3 * 86_400_000);
const index = { symbol: "NAS100", category: "index" as const };

{
  // Asset managers add 5% of OI in four weeks; leveraged funds flat.
  const rows = weeks(60, (i) => ({ slow: i < 56 ? 10_000 : 10_000 + (i - 55) * 1_250, fast: 0 }));
  const r = analyzeBigPlayers(index, false, null, rows, "tff", NOW(rows));
  const slow = r.items.find((i) => i.key === "cot-slow-flow");
  check("real-money accumulation ≥3% of OI votes on a financial", slow?.direction === "long" && slow.weight === 1, slow);
  check("the fast side is shown, not voted", r.items.find((i) => i.key === "cot-fast-flow")?.weight === 0);
  check("the headline names who moved", r.summary?.headline?.includes("資產管理機構") === true, r.summary?.headline);
  const yen = analyzeBigPlayers({ symbol: "USDJPY", category: "forex" }, true, null, rows, "tff", NOW(rows));
  check("an inverted contract flips the vote and says so", yen.items.find((i) => i.key === "cot-slow-flow")?.direction === "short" && (yen.items.find((i) => i.key === "cot-slow-flow")?.factor ?? "").includes("換算"));
}
{
  // Commodities: managed money is the voter.
  const rows = weeks(60, (i) => ({ slow: 0, fast: i < 56 ? 50_000 : 50_000 - (i - 55) * 1_500 }));
  const r = analyzeBigPlayers({ symbol: "XAUUSD", category: "metal" }, false, null, rows, "disaggregated", NOW(rows));
  check("managed-money selling ≥3% of OI votes short on gold", r.items.find((i) => i.key === "cot-fast-flow")?.direction === "short");
  check("producers are shown, not voted", r.items.find((i) => i.key === "cot-slow-flow")?.weight === 0);
}
{
  // Crowding on the fast side shares the legacy key.
  const rows = weeks(100, (i) => ({ slow: 0, fast: i === 99 ? 90_000 : (i % 10) * 1_000 }));
  const r = analyzeBigPlayers(index, false, null, rows, "tff", NOW(rows));
  const crowd = r.items.find((i) => i.key === "cot-extreme");
  check("a three-year extreme in leveraged funds is a contrarian vote", crowd?.direction === "short" && crowd.weight === 1, crowd);
  const stale = analyzeBigPlayers(index, false, null, rows, "tff", new Date(Date.parse(`${rows[99].reportDate}T00:00:00Z`) + 30 * 86_400_000));
  check("a report older than 14 days votes nothing", stale.items.every((i) => i.weight === 0), stale.items.map((i) => i.weight));
}
{
  // Commercial hedgers from the legacy report: same crowding key.
  const legacy: CotReport[] = Array.from({ length: 60 }, (_, i) => ({ reportDate: new Date(Date.UTC(2025, 0, 7 + i * 7)).toISOString().slice(0, 10), noncommercialLong: 0, noncommercialShort: 0, netNonCommercial: 0, openInterest: 1, commercialLong: 0, commercialShort: 0, netCommercial: i === 59 ? 50_000 : i * 100 }));
  const r = analyzeBigPlayers({ symbol: "WTI", category: "energy" }, false, legacy, null, "disaggregated", new Date(Date.parse(`${legacy[59].reportDate}T00:00:00Z`) + 3 * 86_400_000));
  const c = r.items.find((i) => (i.factor ?? "").includes("商業避險者"));
  check("hedgers at a three-year high vote long", c?.direction === "long" && c.weight === 1, c);
  check("and share the crowding key, so mirror readings are one vote", c?.key === "cot-extreme");
}
{
  check("the index window is three years", INDEX_WEEKS === 156);
  check("positionIndex ignores history beyond the window", positionIndex([...Array(200).fill(1000), ...Array.from({ length: 156 }, (_, i) => i)], 155) === 100);
}

// ── Earnings: Nasdaq's money strings and surprise percentages
const past = parseEarningsDay({ data: { rows: [
  { eps: "$0.65", surprise: "1.56", time: "time-not-supplied", symbol: "WMT", name: "Walmart Inc.", marketCap: "$970,804,430,000", epsForecast: "$0.64" },
  { eps: "($0.10)", surprise: "-12.5", time: "time-after-hours", symbol: "SMLL", name: "Small Co", marketCap: "$1,000,000", epsForecast: "$0.05" },
  { eps: "N/A", surprise: "N/A", time: "time-pre-market", symbol: "XYZ", name: "X", marketCap: "$50,000,000,000", epsForecast: "$1.00" },
] } }, "2026-11-19");
{
  check("money strings parse", past[0].marketCap === 970_804_430_000 && past[0].eps === 0.65, past[0]);
  check("parenthesised EPS is negative", past[1].eps === -0.1, past[1]);
  check("the surprise is a percent", past[0].surprisePct === 1.56 && past[1].surprisePct === -12.5);
  check("N/A is null, not zero", past[2].eps === null && past[2].surprisePct === null);
  check("timing maps to pre / after / unknown", past[2].time === "pre" && past[1].time === "after" && past[0].time === "unknown");
  check("an after-hours report is at 21:00 UTC", reportInstant({ date: "2026-12-17", time: "after" }).toISOString() === "2026-12-17T21:00:00.000Z");
  check("a malformed body is empty, not a throw", parseEarningsDay({ data: null }, "2026-11-19").length === 0);
}
const row = (symbol: string, date: string, time: EarningsRow["time"], surprisePct: number | null = null, cap = 2e12): EarningsRow => ({ symbol, name: symbol, date, time, marketCap: cap, epsForecast: 1, eps: null, surprisePct });
{
  const now = new Date("2026-12-16T08:00:00Z");
  const soon = upcomingConstituentReports("NAS100", [row("NVDA", "2026-12-17", "after"), row("WMT", "2026-12-17", "pre"), row("NVDA", "2026-12-18", "after")], now, 5 * 86_400_000);
  check("only constituents count, once each", soon.length === 1 && soon[0].symbol === "NVDA", soon);
  check("a report beyond the horizon is ignored", upcomingConstituentReports("NAS100", [row("NVDA", "2026-12-30", "after")], now, 2 * 3_600_000).length === 0);
  const r = analyzeEarnings(index, [], [row("NVDA", "2026-12-17", "after")], now);
  check("an upcoming heavyweight is event risk at weight 0", r.items.some((i) => i.key === "earnings-heavyweights" && i.weight === 0) && r.nextEvent?.symbol === "NVDA");
  check("non-index symbols get nothing", analyzeEarnings({ symbol: "XAUUSD", category: "metal" }, [], [row("NVDA", "2026-12-17", "after")], now).items.length === 0);
}
{
  const strong = Array.from({ length: 10 }, (_, i) => row(`S${i}`, "2026-12-01", "pre", i < 9 ? 6 : -2));
  const s = seasonStats(strong);
  check("season stats count beats over large caps", s.reports === 10 && s.beatRate === 90 && s.medianSurprise === 6, s);
  check("a strong season votes long", analyzeEarnings(index, strong, [], new Date()).items.find((i) => i.key === "earnings-surprise")?.direction === "long");
  const weak = Array.from({ length: 10 }, (_, i) => row(`W${i}`, "2026-12-01", "pre", i < 6 ? 2 : -3));
  check("a weak season votes short", analyzeEarnings(index, weak, [], new Date()).items.find((i) => i.key === "earnings-surprise")?.direction === "short");
  const normal = Array.from({ length: 10 }, (_, i) => row(`N${i}`, "2026-12-01", "pre", i < 8 ? 3 : -1));
  check("a normal season (~80%) votes nothing", analyzeEarnings(index, normal, [], new Date()).items.find((i) => i.key === "earnings-surprise")?.weight === 0);
  check("small caps do not count", seasonStats([row("T", "2026-12-01", "pre", 5, 1e9)]).reports === 0);
}

// ── Internals
function series(n: number, f: (i: number) => number): Candle[] {
  return Array.from({ length: n }, (_, i) => ({ time: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), open: f(i), high: f(i), low: f(i), close: f(i), volume: 1 }));
}
{
  const spy = series(30, () => 600);
  const broad = analyzeInternals(index, { rsp: series(30, (i) => 200 + i * 0.2), spy });
  check("an equal-weight outperformance of ≥1.5% votes long", broad.items.find((i) => i.key === "breadth-rsp-spy")?.direction === "long");
  const narrow = analyzeInternals(index, { rsp: series(30, (i) => 200 - i * 0.2), spy });
  check("a narrowing rally votes short", narrow.items.find((i) => i.key === "breadth-rsp-spy")?.direction === "short");
  const inverted = analyzeInternals(index, { vix: series(5, () => 30), vix3m: series(5, () => 25) });
  check("an inverted VIX curve votes short", inverted.items.find((i) => i.key === "vix-term")?.direction === "short");
  const calm = analyzeInternals(index, { vix: series(5, () => 14), vix3m: series(5, () => 18) });
  check("contango does not vote", calm.items.find((i) => i.key === "vix-term")?.weight === 0);
  const hy = Array.from({ length: 25 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, value: 3.0 + i * 0.03 }));
  check("credit widening ≥0.40 pt votes short", analyzeInternals(index, { hy }).items.find((i) => i.key === "credit-hy")?.direction === "short");
  const dax = analyzeInternals({ symbol: "GER40", category: "index" }, { rsp: series(30, (i) => 200 + i * 0.2), spy, hy });
  check("the DAX sees the US tape at weight 0", dax.items.length > 0 && dax.items.every((i) => i.weight === 0));
  check("non-index symbols get nothing", analyzeInternals({ symbol: "EURUSD", category: "forex" }, { spy, rsp: spy }).items.length === 0);
}

async function main() {
  // The fetch selects only the needed columns and three years of rows.
  __resetCacheForTests();
  __resetQuotaForTests();
  const seen = stubFetch(() => ({ status: 200, json: [{ report_date_as_yyyy_mm_dd: "2026-12-08T00:00:00.000", cftc_contract_market_code: "099741", open_interest_all: "1", asset_mgr_positions_long: "2", asset_mgr_positions_short: "1", lev_money_positions_long: "1", lev_money_positions_short: "2" }] }));
  const rows = await fetchCotDetail("EURUSD", "099741", "tff", []);
  check("the TFF fetch returns parsed rows", rows?.length === 1 && rows[0].slow.net === 1, rows);
  check("it queries the TFF dataset with a column list", seen[0].includes("gpe5-46if") && seen[0].includes("$select=") && seen[0].includes("asset_mgr_positions_long"), seen[0]);
  check("the limit covers three years", seen[0].includes("$limit=160"), seen[0]);
  report("market-depth");
}
void main();
