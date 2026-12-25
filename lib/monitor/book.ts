import type { MonitorRow, SignalStore } from "@/lib/db";
import { remainingRiskR } from "@/lib/analysis/sizing";
import { PENDING_ENTRY_MAX_HOURS } from "@/lib/monitor/plan-state";
import { allInstruments } from "@/lib/server-symbols";
import { COMMODITIES } from "@/types/signal";

/**
 * 整本帳有幾筆真實部位在跑 — for the signal builder's book-full gate.
 *
 * The sizing card refuses a fifth position, but the signal itself still
 * said 進場 and the phone still got the push; the reader was told to take a
 * trade the book could not hold. The gate belongs where the recommendation
 * is made. One read per minute for the whole sweep (nine builders run
 * together and would otherwise each walk the roster), memoised on the
 * promise so concurrent callers share one set of queries.
 */

const OPEN_STATES = new Set(["entered", "added", "scaled"]);
const MEMO_MS = 60_000;
let memo: { at: number; value: Promise<BookCount> } | null = null;

export interface BookCount {
  /** Open real positions with loss risk still on the table. */
  atRisk: number;
  /** Every open real position, protected runners included. */
  total: number;
}

/** Whether a monitor row is a real position that can still lose money. */
export function carriesRisk(row: Pick<MonitorRow, "activeStop"> & { tracked?: MonitorRow["tracked"] }): boolean {
  const plan = row.tracked?.plan;
  const r = remainingRiskR({
    direction: row.tracked?.direction ?? null,
    entry: plan?.entry ?? null,
    stopLoss: plan?.stop_loss ?? null,
    activeStop: row.activeStop ?? null,
  });
  // Unknown geometry is counted as at risk: never free a slot on a guess.
  return r === null || r > 0;
}

export async function openRealPositionCount(store: SignalStore): Promise<BookCount> {
  const now = Date.now();
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  const value = (async () => {
    const roster = await allInstruments().catch(() => [...COMMODITIES]);
    const rows = await Promise.all(
      roster.map((m) => store.getMonitorState(m.symbol).catch(() => null)),
    );
    const open = rows.filter((r): r is MonitorRow => r !== null && OPEN_STATES.has(r.state));
    return { atRisk: open.filter(carriesRisk).length, total: open.length };
  })();
  memo = { at: now, value };
  // A failed read must not be remembered as "zero open" for a minute.
  value.catch(() => {
    memo = null;
  });
  return value;
}

export function __resetBookMemoForTests(): void {
  memo = null;
}

/**
 * 舊部位的持有起點 — rows filled before enteredAt was stamped never timed out,
 * and production carried four such positions for a week with the book full.
 * A fill happens at most PENDING_ENTRY_MAX_HOURS after the recommendation, so
 * counting from that instant can only undercount the bars held: the horizon
 * exit may come a little late for these rows, never early.
 */
export function legacyEnteredAt(tracked: { recommendedAt?: string | null; generatedAt?: string | null }): string | null {
  const from = tracked.recommendedAt ?? tracked.generatedAt ?? null;
  const ms = from ? Date.parse(from) : NaN;
  return Number.isFinite(ms) ? new Date(ms + PENDING_ENTRY_MAX_HOURS * 3_600_000).toISOString() : null;
}
