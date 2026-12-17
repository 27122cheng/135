import { check, report } from "./_harness";
import { __resetBookMemoForTests, carriesRisk, legacyEnteredAt, openRealPositionCount } from "@/lib/monitor/book";
import { MAX_OPEN_POSITIONS, MAX_TOTAL_POSITIONS, positionSize } from "@/lib/analysis/sizing";
import type { MonitorRow, SignalStore } from "@/lib/db";

/** 同時持倉上限 — counted from the monitor's own rows, one read per minute. */

/** A short at 1.08075 / 1.08579; `activeStop` decides whether it can still lose. */
const tracked = { direction: "short", plan: { entry: 1.08075, stop_loss: 1.08579 } } as unknown as MonitorRow["tracked"];

function storeWith(states: Record<string, string>, stops: Record<string, number> = {}) {
  let calls = 0;
  const store = {
    async getMonitorState(symbol: string): Promise<MonitorRow | null> {
      calls++;
      const st = states[symbol];
      return st
        ? ({ symbol, state: st, addOnsFilled: 0, activeStop: stops[symbol] ?? null, signalId: null, lastPrice: null, tracked: symbol in stops ? tracked : null } as MonitorRow)
        : null;
    },
  } as unknown as SignalStore;
  return { store, calls: () => calls };
}

async function main() {
  __resetBookMemoForTests();
  const a = storeWith({ XAUUSD: "entered", EURUSD: "added", WTI: "scaled", USDJPY: "waiting", NAS100: "stop_hit" });
  const n = await openRealPositionCount(a.store);
  check("entered, added and scaled count as open; waiting and resolved do not", n.total === 3 && n.atRisk === 3, n);
  const before = a.calls();
  const again = await openRealPositionCount(a.store);
  check("the second call within a minute is served from the memo", again.total === 3 && a.calls() === before, a.calls());

  __resetBookMemoForTests();
  const b = storeWith({});
  const empty = await openRealPositionCount(b.store);
  check("an empty book is zero", empty.total === 0 && empty.atRisk === 0);

  // Production, 2026-12-17: EURUSD scaled with its stop at entry, plus three
  // positions still at risk — four slots taken, every new setup refused.
  __resetBookMemoForTests();
  const prod = storeWith({ EURUSD: "scaled", NAS100: "entered", US30: "entered", WTI: "entered" }, { EURUSD: 1.08075 });
  const p = await openRealPositionCount(prod.store);
  check("a runner with its stop at entry does not take a slot", p.total === 4 && p.atRisk === 3, p);
  check("so the book has room for a new trade", p.atRisk < MAX_OPEN_POSITIONS && p.total < MAX_TOTAL_POSITIONS);
  check("a position whose stop has not moved still carries risk", carriesRisk({ activeStop: 1.08579, tracked }));
  check("unknown geometry is counted as at risk", carriesRisk({ activeStop: null, tracked: null }));

  const size = (openCount: number, totalOpen: number) =>
    positionSize({ accountSize: 10_000, riskPct: 1, direction: "long", entry: 100, stopLoss: 99, symbol: "XAUUSD", openCount, totalOpen });
  check("sizing refuses at the total cap even with free risk slots", size(2, MAX_TOTAL_POSITIONS)?.blocked?.includes("總上限") === true);
  check("and allows a trade with a protected runner on the book", size(3, 4)?.blocked === null);

  // Rows filled before enteredAt existed time out from recommendation + 48 h.
  check("the legacy start is the recommendation plus the pending window",
    legacyEnteredAt({ recommendedAt: "2026-12-10T23:47:14.432Z" }) === "2026-12-12T23:47:14.432Z");
  check("no timestamps, no start", legacyEnteredAt({}) === null);

  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const builder = readFileSync(join(__dirname, "..", "lib", "signal-builder.ts"), "utf8");
  check("the builder turns an enter into a wait when the book is full",
    builder.includes("book.atRisk >= MAX_OPEN_POSITIONS") && builder.includes("book.total >= MAX_TOTAL_POSITIONS") && builder.includes("同時持倉已達總上限"));
  const gate = builder.indexOf("openRealPositionCount(store)");
  const cooldown = builder.indexOf("stopCooldown(symbolJournal");
  check("before the cooldown and breaker, so the book's rule is the reason shown", gate > 0 && gate < cooldown);
}

main().then(() => report("book gate"));
