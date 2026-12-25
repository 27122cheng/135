import { check, report, stubFetch } from "./_harness";
import { __resetCacheForTests } from "@/lib/data-sources/cache";
import { __resetQuotaForTests } from "@/lib/data-sources/quota";
import { fetchOHLCV, OHLCV_ALIASES, rescaleCandles } from "@/lib/data-sources/ohlcv";
import { isInformational } from "@/lib/data-gaps";
import { COMMODITIES } from "@/types/signal";

/** 期貨代替現貨 — GC=F bars rescaled to the live spot quote when XAUUSD=X is gone. */

const HOUR = 3_600_000;
const sec = (ms: number) => Math.floor(ms / 1000);
function chartJson(endMs: number, bars: number, close: number, stepMs = HOUR) {
  const timestamp = Array.from({ length: bars }, (_, i) => sec(endMs - (bars - 1 - i) * stepMs));
  const closes = timestamp.map(() => close);
  return { chart: { result: [{ timestamp, meta: { regularMarketTime: timestamp.at(-1) }, indicators: { quote: [{ open: closes, high: closes.map((c) => c + 4), low: closes.map((c) => c - 4), close: closes, volume: closes.map(() => 100) }] } }] } };
}
const gold = COMMODITIES.find((c) => c.symbol === "XAUUSD")!;
const delisted = { chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } };

async function main() {
  check("gold's alias is the COMEX continuous contract", OHLCV_ALIASES.XAUUSD?.ticker === "GC=F");
  check("rescale multiplies prices, not volume", (() => { const r = rescaleCandles([{ time: "t", open: 100, high: 110, low: 90, close: 105, volume: 7 }], 0.99); return r[0].close === 103.95 && r[0].high === 108.9 && r[0].volume === 7; })());

  const now = Date.now();
  const spotAt = new Date(now - 5 * 60_000);
  const spotCsv = "Symbol,Date,Time,Open,High,Low,Close,Volume\n" +
    `XAUUSD,${spotAt.toISOString().slice(0, 10)},${spotAt.toISOString().slice(11, 19)},4350,4360,4340,4356,0\n`;

  // ── spot quote available: futures bars come back in spot terms
  __resetCacheForTests();
  __resetQuotaForTests();
  stubFetch((raw) => {
    const url = decodeURIComponent(raw);
    if (url.includes("finance.yahoo.com") && url.includes("XAUUSD=X")) return { status: 404, json: delisted };
    if (url.includes("finance.yahoo.com") && url.includes("GC=F")) return { status: 200, json: chartJson(now - HOUR, 400, 4400) };
    if (url.includes("stooq.com/q/l/")) return { status: 200, body: spotCsv };
    return { status: 500, body: "no" };
  });
  const gaps: string[] = [];
  const h4 = await fetchOHLCV(gold, "H4", gaps);
  const last = h4?.candles.at(-1)?.close ?? 0;
  check("H4 bars exist again for gold", (h4?.candles.length ?? 0) > 50, h4?.candles.length);
  check("priced in spot terms (4400 × 4356/4400)", Math.abs(last - 4356) < 0.5, last);
  const note = gaps.find((g) => g.includes("GC=F"));
  check("the rescale is stated with the basis", note?.includes("換算成現貨") === true && note.includes("基差 1.00%"), note);
  check("and is informational, not a confidence charge", note !== undefined && isInformational(note));

  // ── no spot quote: never serve futures prices as spot
  __resetCacheForTests();
  __resetQuotaForTests();
  stubFetch((raw) => {
    const url = decodeURIComponent(raw);
    if (url.includes("finance.yahoo.com") && url.includes("XAUUSD=X")) return { status: 404, json: delisted };
    if (url.includes("finance.yahoo.com") && url.includes("GC=F")) return { status: 200, json: chartJson(now - HOUR, 400, 4400) };
    return { status: 500, body: "no" };
  });
  const gaps2: string[] = [];
  const none = await fetchOHLCV(gold, "H4", gaps2);
  check("without a spot quote the futures rung is skipped", none === null, none?.candles.at(-1));
  check("and the reason is in the failure line", gaps2.some((g) => g.includes("沒有新鮮的現貨報價")), gaps2);

  report("gold-alias");
}
void main();
