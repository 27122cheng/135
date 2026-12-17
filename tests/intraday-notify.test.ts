import { check, report, stubFetch } from "./_harness";
import { __resetCacheForTests } from "@/lib/data-sources/cache";
import { __resetQuotaForTests } from "@/lib/data-sources/quota";
import { fetchIntradayCandles } from "@/lib/data-sources/crypto-intraday";
import { formatIntradayExit, intradayNotifyEnabled } from "@/lib/intraday/notify";
import { INTRADAY_CONDITION, intradayStats, PROVE_MIN } from "@/lib/intraday/ledger";
import { runIntradaySweep } from "@/lib/intraday/sweep";
import type { LabTradeRow, SignalStore } from "@/lib/db";

/** 日內：資料階梯、驗證後才推播、出場訊息。 */

const T0 = Date.UTC(2026, 11, 1);
function klines(n: number, start: number, stepMs: number, drift = 0.3): unknown[] {
  const rows: unknown[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const next = p + (i % 6 >= 4 ? -drift * 1.5 : drift);
    rows.push([T0 + i * stepMs, String(p), String(Math.max(p, next) + 0.2), String(Math.min(p, next) - 0.2), String(next), "100", T0 + (i + 1) * stepMs - 1]);
    p = next;
  }
  return rows;
}

function trade(over: Partial<LabTradeRow>): LabTradeRow {
  return {
    id: `t-${Math.random()}`, symbol: "BTCUSD", direction: "long", conditionId: INTRADAY_CONDITION,
    entryBarTime: new Date(T0).toISOString(), entry: 100, stop: 99, target: 102, atr: 0.5, horizonBars: 20,
    status: "win", exitPrice: 101.5, exitBarTime: null, barsHeld: 6, openedAt: new Date(T0).toISOString(), closedAt: new Date(T0).toISOString(), ...over,
  };
}

async function main() {
  // ── ladder: main host 451 → data mirror answers
  __resetCacheForTests();
  __resetQuotaForTests();
  const seen = stubFetch((url) => {
    if (url.includes("api.binance.com")) return { status: 451, body: "restricted location" };
    if (url.includes("data-api.binance.vision")) return { status: 200, json: klines(50, 100, 15 * 60_000) };
    return { status: 500, body: "" };
  });
  const viaMirror = await fetchIntradayCandles({ pair: "BTCUSDT", yahoo: "BTC-USD" }, "15m", [], 50);
  check("a 451 from the main host falls through to the data mirror", viaMirror?.source === "binance-data" && viaMirror.candles.length === 50, viaMirror?.source);
  check("the main host was tried first", seen[0].includes("api.binance.com"), seen);

  // ── ladder: both Binance hosts down → Kraken
  __resetCacheForTests();
  __resetQuotaForTests();
  stubFetch((url) => {
    if (url.includes("binance")) return { status: 451, body: "" };
    if (url.includes("api.kraken.com")) {
      const rows = (klines(30, 100, 15 * 60_000) as Array<[number, string, string, string, string, string]>).map((r) => [r[0] / 1000, r[1], r[2], r[3], r[4], r[4], r[5], 10]);
      return { status: 200, json: { error: [], result: { XXBTZUSD: rows, last: 0 } } };
    }
    return { status: 500, body: "" };
  });
  const viaKraken = await fetchIntradayCandles({ pair: "BTCUSDT", yahoo: "BTC-USD" }, "15m", [], 400);
  check("Kraken is the last rung", viaKraken?.source === "kraken" && viaKraken.candles.length === 30, viaKraken?.source);

  // ── gate
  const wins = Array.from({ length: PROVE_MIN }, (_, i) => trade({ id: `w-${i}` }));
  check("20 positive resolved trades prove the edge", intradayNotifyEnabled(intradayStats(wins)));
  check("19 do not", !intradayNotifyEnabled(intradayStats(wins.slice(1))));
  check("INTRADAY_NOTIFY=off overrides proof", !intradayNotifyEnabled(intradayStats(wins), "off"));
  const losers = Array.from({ length: PROVE_MIN }, (_, i) => trade({ id: `l-${i}`, status: "loss", exitPrice: 99 }));
  check("a negative record never notifies", !intradayNotifyEnabled(intradayStats(losers)));

  // ── exit message
  const msg = formatIntradayExit(trade({ exitPrice: 102 }), "比特幣");
  check("the exit message names the R", msg.includes("✅") && msg.includes("比特幣") && /\+1\.\d+R/.test(msg), msg);

  // ── sweep: an open trade resolves; the exit is pushed only when the record is proven.
  async function sweepWith(history: LabTradeRow[]) {
    __resetCacheForTests();
    __resetQuotaForTests();
    stubFetch((url) => {
      if (!url.includes("BTCUSDT")) return { status: 451, body: "" };
      if (url.includes("interval=1h")) return { status: 200, json: klines(300, 100, 60 * 60_000) };
      return { status: 200, json: klines(400, 100, 15 * 60_000, 0.4) };
    });
    const open = trade({ id: "open-1", status: "open", exitPrice: null, closedAt: null, entry: 100, stop: 99, target: 101, entryBarTime: new Date(T0 + 10 * 15 * 60_000).toISOString() });
    const rows = [...history, open];
    const sent: string[] = [];
    const store = {
      async listLabTrades() { return rows; },
      async resolveLabTrades(r: LabTradeRow[]) { return r.length; },
      async insertLabTrades(r: LabTradeRow[]) { return r.length; },
    } as unknown as SignalStore;
    const result = await runIntradaySweep(store, new Date(T0 + 400 * 15 * 60_000), { notify: async (t) => { sent.push(t); } });
    return { result, sent };
  }
  const proven = await sweepWith(wins);
  check("the open trade resolved", proven.result.resolved >= 1, proven.result.resolved);
  check("a proven record pushes the exit", proven.sent.some((m) => m.includes("日內出場")), proven.sent);
  const unproven = await sweepWith(wins.slice(0, 3));
  check("an unproven record resolves silently", unproven.result.resolved >= 1 && unproven.sent.length === 0, unproven.sent);
  check("symbols with no data report a gap, not a crash", proven.result.signals.some((s) => s.symbol === "ETHUSD" && s.stance === "no-trade"));

  report("intraday-notify");
}
void main();
