import type { BiasItem, CommodityMeta } from "@/types/signal";
import type { EarningsRow } from "../data-sources/earnings-calendar";

/**
 * 財報 — for the US index trades: which heavyweights report soon (event
 * risk, never a vote), and how the season's reports have landed against
 * consensus (a vote only when far from the normal ~75–78% beat rate).
 */

export const CONSTITUENTS: Record<string, string[]> = {
  NAS100: ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "GOOG", "META", "AVGO", "TSLA", "COST", "NFLX", "AMD"],
  SPX500: ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "GOOG", "META", "AVGO", "TSLA", "BRK.B", "JPM", "LLY", "V"],
  US30: ["UNH", "GS", "MSFT", "HD", "CAT", "V", "SHW", "AMGN", "MCD", "AXP", "CRM", "JPM", "TRV", "IBM"],
};

/** Market cap a report must have to count toward the season's beat rate. */
export const SEASON_MIN_CAP = 10_000_000_000;
export const SEASON_MIN_REPORTS = 8;
export const BEAT_HIGH = 82;
export const BEAT_LOW = 65;
export const SURPRISE_HIGH = 4;

export interface EarningsEvent {
  symbol: string;
  name: string;
  at: Date;
  label: string;
}

/** Report time as an instant: pre-market 12:00 UTC, after-hours 21:00 UTC, unknown 13:30 UTC. */
export function reportInstant(row: Pick<EarningsRow, "date" | "time">): Date {
  const t = row.time === "pre" ? "12:00" : row.time === "after" ? "21:00" : "13:30";
  return new Date(`${row.date}T${t}:00Z`);
}

export function upcomingConstituentReports(symbol: string, rows: EarningsRow[], now: Date, horizonMs: number): EarningsEvent[] {
  const list = CONSTITUENTS[symbol];
  if (!list) return [];
  const seen = new Set<string>();
  return rows
    .filter((r) => list.includes(r.symbol))
    .map((r) => ({ r, at: reportInstant(r) }))
    .filter(({ at }) => at.getTime() >= now.getTime() && at.getTime() - now.getTime() <= horizonMs)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .filter(({ r }) => (seen.has(r.symbol) ? false : (seen.add(r.symbol), true)))
    .map(({ r, at }) => ({
      symbol: r.symbol,
      name: r.name,
      at,
      label: `${r.symbol} 財報（${r.date.slice(5)} ${r.time === "pre" ? "盤前" : r.time === "after" ? "盤後" : "時間未定"}）`,
    }));
}

export interface SeasonStats {
  reports: number;
  beats: number;
  beatRate: number | null;
  medianSurprise: number | null;
}

export function seasonStats(past: EarningsRow[]): SeasonStats {
  const counted = past.filter((r) => r.surprisePct !== null && (r.marketCap ?? 0) >= SEASON_MIN_CAP);
  const beats = counted.filter((r) => (r.surprisePct ?? 0) > 0).length;
  const sorted = counted.map((r) => r.surprisePct!).sort((a, b) => a - b);
  const median = sorted.length === 0 ? null : sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    reports: counted.length,
    beats,
    beatRate: counted.length > 0 ? Math.round((beats / counted.length) * 100) : null,
    medianSurprise: median === null ? null : Math.round(median * 10) / 10,
  };
}

export function analyzeEarnings(
  meta: Pick<CommodityMeta, "symbol" | "category">,
  past: EarningsRow[],
  upcoming: EarningsRow[],
  now: Date = new Date(),
): { items: BiasItem[]; lines: string[]; nextEvent: EarningsEvent | null } {
  if (meta.category !== "index" || !CONSTITUENTS[meta.symbol]) return { items: [], lines: [], nextEvent: null };
  const items: BiasItem[] = [];
  const lines: string[] = [];

  const soon = upcomingConstituentReports(meta.symbol, upcoming, now, 5 * 86_400_000);
  if (soon.length > 0) {
    items.push({
      dimension: "基本面",
      key: "earnings-heavyweights",
      factor: `權值股財報將至：${soon.slice(0, 4).map((e) => e.label).join("、")}`,
      direction: "neutral",
      weight: 0,
      evidence: "權值股財報後指數常跳空；持倉在公布前 2 小時會自動移到保本、暫停加倉",
      source: "Nasdaq 財報日曆",
    });
    lines.push(`5 日內權值股財報：${soon.map((e) => e.label).join("、")}`);
  }

  const s = seasonStats(past);
  if (s.reports >= SEASON_MIN_REPORTS && s.beatRate !== null) {
    const strong = s.beatRate >= BEAT_HIGH && (s.medianSurprise ?? 0) >= SURPRISE_HIGH;
    const weak = s.beatRate <= BEAT_LOW;
    items.push({
      dimension: "基本面",
      key: "earnings-surprise",
      factor:
        `近兩週財報 ${s.reports} 家（市值 ≥100 億美元）優於預期 ${s.beatRate}%，中位驚喜 ${s.medianSurprise}%` +
        (strong ? "：明顯優於常態（約 75–78%）" : weak ? "：明顯差於常態" : "：常態範圍"),
      direction: strong ? "long" : weak ? "short" : "neutral",
      weight: strong || weak ? 1 : 0,
      evidence: `${s.beats}/${s.reports} 家 EPS 高於共識；投票門檻 ≥${BEAT_HIGH}% 且中位 ≥${SURPRISE_HIGH}%，或 ≤${BEAT_LOW}%`,
      source: "Nasdaq 財報日曆（實際 vs 共識）",
    });
    lines.push(`財報季：${s.beats}/${s.reports} 優於預期（${s.beatRate}%），中位驚喜 ${s.medianSurprise}%`);
  } else if (s.reports > 0) {
    lines.push(`近兩週僅 ${s.reports} 家大型財報，樣本不足、不投票`);
  }

  return { items, lines, nextEvent: soon[0] ?? null };
}
