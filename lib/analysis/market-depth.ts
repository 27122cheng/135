import type { BiasItem, CommodityMeta } from "@/types/signal";
import type { FundamentalsConfig } from "@/config/fundamentals";
import type { CotReport } from "../data-sources/cftc";
import { detailKindFor, fetchCotDetail } from "../data-sources/cftc-detail";
import { fetchEarningsRange } from "../data-sources/earnings-calendar";
import { fetchFredSeriesById } from "../data-sources/fred";
import { fetchViaProxy } from "../data-sources/yfinance";
import { analyzeBigPlayers, type BigPlayerSummary } from "./big-players";
import { analyzeEarnings, CONSTITUENTS, type EarningsEvent } from "./earnings";
import { analyzeInternals } from "./internals";

/**
 * 大戶動向・財報・盤面 — one call from the scan, all fetches in parallel, each
 * failing on its own into a data gap rather than taking the others down.
 */

export interface MarketDepth {
  bigPlayers: BigPlayerSummary | null;
  earnings: string[];
  internals: string[];
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function analyzeMarketDepth(
  meta: CommodityMeta,
  config: FundamentalsConfig,
  legacy: CotReport[] | null,
  gaps: string[],
  now: Date = new Date(),
): Promise<{ items: BiasItem[]; depth: MarketDepth | null; nextEarnings: EarningsEvent | null }> {
  const kind = detailKindFor(meta.category);
  const isIndex = meta.category === "index";
  const usEarnings = isIndex && Boolean(CONSTITUENTS[meta.symbol]);
  const day = 86_400_000;

  const [detail, past, upcoming, rsp, spy, vix, vix3m, hy] = await Promise.all([
    config.cotContractCode ? fetchCotDetail(meta.symbol, config.cotContractCode, kind, gaps).catch(() => null) : Promise.resolve(null),
    usEarnings ? fetchEarningsRange(isoDay(new Date(now.getTime() - 14 * day)), isoDay(new Date(now.getTime() - day)), gaps).catch(() => []) : Promise.resolve([]),
    usEarnings ? fetchEarningsRange(isoDay(now), isoDay(new Date(now.getTime() + 5 * day)), gaps).catch(() => []) : Promise.resolve([]),
    isIndex ? fetchViaProxy("RSP", "D1", gaps).catch(() => null) : Promise.resolve(null),
    isIndex ? fetchViaProxy("SPY", "D1", gaps).catch(() => null) : Promise.resolve(null),
    isIndex ? fetchViaProxy("^VIX", "D1", gaps).catch(() => null) : Promise.resolve(null),
    isIndex ? fetchViaProxy("^VIX3M", "D1", gaps).catch(() => null) : Promise.resolve(null),
    isIndex ? fetchFredSeriesById("BAMLH0A0HYM2", gaps).catch(() => null) : Promise.resolve(null),
  ]);

  const big = analyzeBigPlayers(meta, config.cotInverted, legacy, detail, kind, now);
  const earn = analyzeEarnings(meta, past, upcoming, now);
  const internals = analyzeInternals(meta, {
    rsp: rsp?.candles ?? null,
    spy: spy?.candles ?? null,
    vix: vix?.candles ?? null,
    vix3m: vix3m?.candles ?? null,
    hy: hy?.points ?? null,
  });

  const items = [...big.items, ...earn.items, ...internals.items];
  const depth: MarketDepth | null =
    big.summary || earn.lines.length > 0 || internals.lines.length > 0
      ? { bigPlayers: big.summary, earnings: earn.lines, internals: internals.lines }
      : null;
  return { items, depth, nextEarnings: earn.nextEvent };
}
