import type { TradeSignal } from "@/types/signal";

/**
 * 掃描冷卻 — /api/scan stays open (the board's 重整 needs it), but a caller
 * without the admin password gets the stored result while it is younger than
 * this, instead of a fresh build. A fresh build spends the server's AI quota
 * and the data sources' rate limits — a Yahoo backoff tripped by a stranger
 * freezes every symbol's data for everyone — and writes a history row.
 * The owner (admin bearer) always gets a fresh build.
 */
export const SCAN_COOLDOWN_MS = 5 * 60_000;

/** Seconds until a fresh build is allowed, or null when one is allowed now. */
export function cooldownRemaining(latest: Pick<TradeSignal, "generated_at"> | null | undefined, now = Date.now()): number | null {
  if (!latest) return null;
  const at = Date.parse(latest.generated_at);
  if (!Number.isFinite(at)) return null;
  const left = SCAN_COOLDOWN_MS - (now - at);
  return left > 0 ? Math.ceil(left / 1000) : null;
}
