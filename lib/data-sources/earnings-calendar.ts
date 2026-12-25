import { fetchFree } from "./free-source";
import { fetchJson } from "./http";

/**
 * 財報日曆 — Nasdaq's public earnings calendar, keyless. Verified live:
 * past dates carry `eps` and `surprise` (percent); future dates carry
 * `epsForecast` and `time` ("time-pre-market" / "time-after-hours" /
 * "time-not-supplied"). One request per calendar day.
 */

export interface EarningsRow {
  symbol: string;
  name: string;
  date: string;
  time: "pre" | "after" | "unknown";
  marketCap: number | null;
  epsForecast: number | null;
  eps: number | null;
  /** Percent beat (+) or miss (−) against the consensus; null before the report. */
  surprisePct: number | null;
}

const money = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || t === "N/A" || t === "--") return null;
  const neg = t.startsWith("(") || t.startsWith("-");
  const n = Number(t.replace(/[$,()\s-]/g, ""));
  return Number.isFinite(n) ? (neg ? -n : n) : null;
};

export function parseEarningsDay(body: unknown, date: string): EarningsRow[] {
  const rows = (body as { data?: { rows?: unknown } } | null)?.data?.rows;
  if (!Array.isArray(rows)) return [];
  const out: EarningsRow[] = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    const symbol = typeof r.symbol === "string" ? r.symbol.trim().toUpperCase() : "";
    if (!symbol) continue;
    const time = r.time === "time-pre-market" ? "pre" : r.time === "time-after-hours" ? "after" : "unknown";
    const surprise = typeof r.surprise === "string" ? Number(r.surprise.replace(/[%,\s]/g, "")) : NaN;
    out.push({
      symbol,
      name: typeof r.name === "string" ? r.name : symbol,
      date,
      time,
      marketCap: money(r.marketCap),
      epsForecast: money(r.epsForecast),
      eps: money(r.eps),
      surprisePct: Number.isFinite(surprise) ? surprise : null,
    });
  }
  return out;
}

export async function fetchEarningsDay(date: string, gaps: string[]): Promise<EarningsRow[] | null> {
  const result = await fetchFree<EarningsRow[]>({
    source: "nasdaq-earnings",
    label: `Nasdaq 財報日曆 ${date}`,
    key: `earnings:${date}`,
    // Past days are final; future days change only when a company confirms.
    ttlMs: 12 * 60 * 60 * 1000,
    limit: { perMinute: 30, perDay: 400 },
    gaps,
    fn: async () => {
      const body = await fetchJson<unknown>(
        `https://api.nasdaq.com/api/calendar/earnings?date=${date}`,
        { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } },
        10000,
      );
      if (!body) return null;
      return parseEarningsDay(body, date);
    },
  });
  return result?.value ?? null;
}

/** Every weekday from `from` to `to` inclusive, fetched in parallel. Days that fail are skipped. */
export async function fetchEarningsRange(fromIso: string, toIso: string, gaps: string[]): Promise<EarningsRow[]> {
  const days: string[] = [];
  const d = new Date(`${fromIso}T00:00:00Z`);
  const end = new Date(`${toIso}T00:00:00Z`);
  while (d <= end && days.length < 31) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const local: string[] = [];
  const results = await Promise.all(days.map((day) => fetchEarningsDay(day, local)));
  // One gap line for the whole range, not one per day.
  const failed = results.filter((r) => r === null).length;
  if (failed > 0 && failed === days.length) gaps.push(`Nasdaq 財報日曆 ${fromIso}～${toIso} 全部取得失敗，本次不計財報因子`);
  return results.flatMap((r) => r ?? []);
}
