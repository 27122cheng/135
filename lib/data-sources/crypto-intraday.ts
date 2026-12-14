import type { Candle } from "./ohlcv";
import { fetchFree } from "./free-source";
import { fetchBinanceKlinesAnyHost, type IntradayInterval } from "./binance-crypto";
import { fetchKrakenOhlc, krakenPairFor } from "./kraken-crypto";

/**
 * 日內 K 棒階梯 — three free, keyless, real-time venues in order:
 *   1. api.binance.com              (refuses US IPs with 451)
 *   2. data-api.binance.vision      (Binance's market-data mirror, no geo block)
 *   3. api.kraken.com               (USD books; 720 bars max, enough for M15/H1)
 * The first that answers wins; the result says which, so the page can show it.
 */

export type IntradaySource = "binance" | "binance-data" | "kraken";

const TTL_MS: Record<IntradayInterval, number> = { "15m": 60 * 1000, "1h": 5 * 60 * 1000 };
const KRAKEN_MINUTES: Record<IntradayInterval, number> = { "15m": 15, "1h": 60 };

export async function fetchIntradayCandles(
  instrument: { pair: string; yahoo: string },
  interval: IntradayInterval,
  gaps: string[],
  limit = 400,
): Promise<{ candles: Candle[]; source: IntradaySource } | null> {
  const result = await fetchFree<{ candles: Candle[]; source: IntradaySource }>({
    source: "crypto-intraday",
    label: `日內 K 棒 (${instrument.pair} ${interval}：Binance → Binance 資料鏡像 → Kraken)`,
    key: `intraday:${instrument.pair}:${interval}:${limit}`,
    ttlMs: TTL_MS[interval],
    staleMs: 6 * 60 * 60 * 1000,
    limit: { perMinute: 40 },
    gaps,
    fn: async () => {
      const b = await fetchBinanceKlinesAnyHost(instrument.pair, interval, limit);
      if (b) return { candles: b.candles, source: b.host === "api.binance.com" ? "binance" : "binance-data" };
      const kpair = krakenPairFor(instrument.yahoo);
      if (!kpair) return null;
      const k = await fetchKrakenOhlc(kpair, KRAKEN_MINUTES[interval]);
      return k ? { candles: k.slice(-limit), source: "kraken" } : null;
    },
  });
  return result?.value ?? null;
}
