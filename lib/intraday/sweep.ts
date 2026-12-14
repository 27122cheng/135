import type { SignalStore, LabTradeRow } from "@/lib/db";
import { allInstruments } from "@/lib/server-symbols";
import { binanceSymbolFor } from "@/lib/data-sources/binance-crypto";
import { fetchIntradayCandles, type IntradaySource } from "@/lib/data-sources/crypto-intraday";
import { notifyAll } from "@/lib/notify";
import { formatIntradayEntry, formatIntradayExit, intradayNotifyEnabled } from "./notify";
import { analyzeIntraday, type IntradaySignal } from "./engine";
import { intradayStats, isIntradayRow, openIntradayTrade, resolveIntradayTrades, type IntradayStats } from "./ledger";

/**
 * 日內掃描 — the crypto roster: built-in majors plus any user-added crypto.
 * Signals are computed every call; the paper ledger needs a store.
 */

export const DEFAULT_CRYPTO = [
  { symbol: "BTCUSD", label: "比特幣", pair: "BTCUSDT", yahoo: "BTC-USD" },
  { symbol: "ETHUSD", label: "以太幣", pair: "ETHUSDT", yahoo: "ETH-USD" },
  { symbol: "SOLUSD", label: "Solana", pair: "SOLUSDT", yahoo: "SOL-USD" },
];

export interface IntradayRosterEntry {
  symbol: string;
  label: string;
  pair: string;
  yahoo: string;
}

/**
 * The sweep shares the five-minute monitor's 60-second budget, so it gets a
 * hard cap: a slow venue skips this round rather than starving the H4
 * position management that runs before it.
 */
export const INTRADAY_BUDGET_MS = 15_000;

export async function intradayRoster(): Promise<IntradayRosterEntry[]> {
  const roster = await allInstruments().catch(() => []);
  const customs = roster
    .filter((m) => m.category === "crypto")
    .map((m) => ({ symbol: m.symbol, label: m.label, pair: binanceSymbolFor(m.yfinanceSymbol), yahoo: m.yfinanceSymbol }))
    .filter((m): m is IntradayRosterEntry => m.pair !== null);
  const seen = new Set(customs.map((c) => c.pair));
  return [...customs, ...DEFAULT_CRYPTO.filter((d) => !seen.has(d.pair))];
}

export interface IntradaySweepResult {
  ranAt: string;
  signals: Array<IntradaySignal & { label: string; gaps: string[]; openTrade: LabTradeRow | null; source: IntradaySource | null }>;
  stats: IntradayStats | null;
  recent: LabTradeRow[];
  ledger: "store" | "none";
  opened: number;
  resolved: number;
}

export async function runIntradaySweep(
  store: SignalStore | null,
  now = new Date(),
  opts: { appUrl?: string; notify?: (text: string) => Promise<unknown> } = {},
): Promise<IntradaySweepResult> {
  const roster = await intradayRoster();
  const existing: LabTradeRow[] = store
    ? (await store.listLabTrades({ limit: 2000 }).catch(() => [] as LabTradeRow[])).filter(isIntradayRow)
    : [];
  // Whether the record already proves the edge, judged BEFORE this round's
  // trades: a trade cannot vote for its own notification.
  const notify = store !== null && intradayNotifyEnabled(intradayStats(existing));
  const send = opts.notify ?? ((text: string) => notifyAll(text));
  let opened = 0;
  let resolved = 0;

  // Fetch every symbol in parallel: three symbols × two intervals finish in
  // the time of the slowest call, not the sum.
  const fetched = await Promise.all(
    roster.map(async (entry) => {
      const gaps: string[] = [];
      const [h1, m15] = await Promise.all([
        fetchIntradayCandles(entry, "1h", gaps, 300),
        fetchIntradayCandles(entry, "15m", gaps, 400),
      ]);
      return { entry, gaps, h1, m15 };
    }),
  );

  const signals: IntradaySweepResult["signals"] = [];
  for (const { entry, gaps, h1, m15 } of fetched) {
    const signal = analyzeIntraday({ symbol: entry.symbol, pair: entry.pair, h1: h1?.candles ?? null, m15: m15?.candles ?? null });
    let openTrade: LabTradeRow | null = null;
    if (store && m15) {
      const mine = existing.filter((t) => t.symbol === entry.symbol);
      const done = resolveIntradayTrades(mine.filter((t) => t.status === "open"), m15.candles, now);
      if (done.length > 0) {
        const n = await store.resolveLabTrades(done).catch(() => 0);
        resolved += done.length;
        for (const d of done) {
          const i = existing.findIndex((t) => t.id === d.id);
          if (i >= 0) existing[i] = d;
          if (notify && n > 0) await send(formatIntradayExit(d, entry.label)).catch(() => undefined);
        }
      }
      const fresh = openIntradayTrade(signal, existing, now);
      if (fresh) {
        // insertLabTrades is a no-op for an id already stored, so only the
        // caller that actually wrote the row announces it — the page's poll
        // and the monitor can race without double-sending.
        const n = await store.insertLabTrades([fresh]).catch(() => 0);
        if (n > 0) {
          existing.push(fresh);
          opened++;
          if (notify) await send(formatIntradayEntry({ ...signal, label: entry.label }, intradayStats(existing), opts.appUrl)).catch(() => undefined);
        }
      }
      openTrade = existing.find((t) => t.symbol === entry.symbol && t.status === "open") ?? null;
    }
    signals.push({ ...signal, label: entry.label, gaps, openTrade, source: m15?.source ?? h1?.source ?? null });
  }
  const recent = [...existing].sort((a, b) => (b.closedAt ?? b.openedAt).localeCompare(a.closedAt ?? a.openedAt)).slice(0, 20);
  return {
    ranAt: now.toISOString(),
    signals,
    stats: store ? intradayStats(existing) : null,
    recent,
    ledger: store ? "store" : "none",
    opened,
    resolved,
  };
}

/** The sweep under a hard time cap, for the monitor. Resolves to null when it ran out of time. */
export async function runIntradaySweepCapped(
  store: SignalStore | null,
  opts: { appUrl?: string } = {},
  budgetMs = INTRADAY_BUDGET_MS,
): Promise<IntradaySweepResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([runIntradaySweep(store, new Date(), opts), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
