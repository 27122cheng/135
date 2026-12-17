import type { BiasItem, CommodityMeta } from "@/types/signal";
import type { CotReport } from "../data-sources/cftc";
import { COT_DETAIL, type CotDetailKind, type CotDetailRow } from "../data-sources/cftc-detail";

/**
 * 大戶動向 — who is positioned, and who is moving, from three CFTC series.
 *
 *  1. **商業避險者 COT 指數**（legacy report）: hedgers are the side with the
 *     physical exposure; when their net sits at a three-year extreme the
 *     market has usually priced the speculative story already. ≥90 → long,
 *     ≤10 → short (classic commercials-as-smart-money reading).
 *  2. **快錢擁擠**（TFF leveraged funds / Disaggregated managed money）: the
 *     same crowding test the legacy index runs, on the group that actually
 *     crowds. Shares the `cot-extreme` key, so it and the legacy reading are
 *     one vote, not two.
 *  3. **四週資金流向**: the net change over four reports as a share of open
 *     interest. For indices and currencies the slow side (asset managers)
 *     building ≥3% of OI is real money accumulating — it votes. For
 *     commodities the fast side (managed money) moving ≥3% of OI is the
 *     trend-following flow — it votes. The other side is shown at weight 0.
 *
 * A report older than 14 days votes nothing, like the legacy reading.
 */

/** Three years of weekly reports — the same window the legacy COT index uses. */
export const INDEX_WEEKS = 156;
export const FLOW_WEEKS = 4;
export const FLOW_SHARE = 0.03;
export const INDEX_HIGH = 90;
export const INDEX_LOW = 10;
const MAX_AGE_DAYS = 14;

export interface BigPlayerSummary {
  report: "TFF" | "Disaggregated" | "Legacy";
  asOf: string | null;
  lines: string[];
  /** One phrase for the phone, e.g. 「資產管理機構 4 週加碼多單」. Null when nothing moved. */
  headline: string | null;
}

export function positionIndex(all: number[], latest: number): number | null {
  const series = all.slice(-INDEX_WEEKS);
  if (series.length < 10) return null;
  const min = Math.min(...series);
  const max = Math.max(...series);
  return max > min ? Math.round(((latest - min) / (max - min)) * 100) : null;
}

const fmtN = (n: number) => `${n > 0 ? "+" : ""}${Math.round(n).toLocaleString()}`;

export function analyzeBigPlayers(
  meta: Pick<CommodityMeta, "symbol" | "category">,
  invertSign: boolean,
  legacy: CotReport[] | null,
  detail: CotDetailRow[] | null,
  kind: CotDetailKind,
  now: Date = new Date(),
): { items: BiasItem[]; summary: BigPlayerSummary | null } {
  const items: BiasItem[] = [];
  const lines: string[] = [];
  const inv = invertSign ? -1 : 1;
  const invNote = invertSign ? "（合約以外幣計價，方向已換算成本商品）" : "";
  const signed = (x: number): "long" | "short" | "neutral" => (x * inv > 0 ? "long" : x * inv < 0 ? "short" : "neutral");
  let headline: string | null = null;
  let asOf: string | null = null;
  const stale = (date: string) => {
    const ms = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(ms) && (now.getTime() - ms) / 86_400_000 > MAX_AGE_DAYS;
  };

  // 1. Commercial hedgers, from the legacy report we already fetched.
  const withComm = (legacy ?? []).filter((r) => typeof r.netCommercial === "number");
  if (withComm.length >= 10) {
    const latest = withComm[withComm.length - 1];
    asOf = latest.reportDate;
    const idx = positionIndex(withComm.map((r) => r.netCommercial!), latest.netCommercial!);
    if (idx !== null) {
      const extreme = idx >= INDEX_HIGH || idx <= INDEX_LOW;
      const dir = idx >= INDEX_HIGH ? signed(1) : idx <= INDEX_LOW ? signed(-1) : "neutral";
      items.push({
        dimension: "籌碼面",
        // Same key as the non-commercial crowding reading: in the legacy
        // report the hedgers' net is close to the mirror image of the
        // speculators', so the two extremes are one fact and one vote.
        key: "cot-extreme",
        rule: "cot-commercial-crowding",
        factor: `商業避險者 COT 指數 ${idx}（近 ${Math.min(withComm.length, INDEX_WEEKS)} 週）${extreme ? (idx >= INDEX_HIGH ? "：避險者罕見偏多，投機面已充分反映" : "：避險者罕見偏空，上方賣壓沉重") : "：中段"}${invNote}`,
        direction: extreme && !stale(latest.reportDate) ? dir : "neutral",
        weight: extreme && !stale(latest.reportDate) ? 1 : 0,
        evidence: `商業淨部位 ${fmtN(latest.netCommercial!)} 口；門檻 ≥${INDEX_HIGH} 偏多、≤${INDEX_LOW} 偏空`,
        source: `CFTC 6dca-aqww ${latest.reportDate}`,
      });
      lines.push(`商業避險者 COT 指數 ${idx}${extreme ? "（極端）" : ""}`);
    }
  }

  // 2 + 3. The split report.
  if (detail && detail.length >= FLOW_WEEKS + 1) {
    const spec = COT_DETAIL[kind];
    const latest = detail[detail.length - 1];
    const prior = detail[detail.length - 1 - FLOW_WEEKS];
    asOf = latest.reportDate;
    const old = stale(latest.reportDate);
    const oi = latest.openInterest > 0 ? latest.openInterest : null;

    const fastIdx = positionIndex(detail.map((r) => r.fast.net), latest.fast.net);
    if (fastIdx !== null) {
      const crowdedLong = fastIdx >= INDEX_HIGH;
      const crowdedShort = fastIdx <= INDEX_LOW;
      if (crowdedLong || crowdedShort) {
        items.push({
          dimension: "籌碼面",
          key: "cot-extreme",
          rule: "cot-fast-crowding",
          factor: `${spec.fastLabel} 擁擠：COT 指數 ${fastIdx}（${crowdedLong ? "淨多" : "淨空"}處於三年極端，反向風險）${invNote}`,
          direction: old ? "neutral" : signed(crowdedLong ? -1 : 1),
          weight: old ? 0 : 1,
          evidence: `淨部位 ${fmtN(latest.fast.net)} 口，近 ${Math.min(detail.length, INDEX_WEEKS)} 週`,
          source: `CFTC ${spec.dataset} ${latest.reportDate}`,
        });
        // 順勢讀法 — the same crowding read the other way: crowded long means
        // the trend has fuel. A candidate only; it votes on an instrument
        // once its own ten-year record there is valid (gold's is).
        const trendDir = signed(crowdedLong ? 1 : -1);
        if (!old && trendDir !== "neutral") {
          items.push({
            dimension: "籌碼面",
            key: "cot-extreme",
            rule: "cot-fast-crowding-trend",
            factor: `${spec.fastLabel} 擁擠順勢讀法：COT 指數 ${fastIdx}，擁擠方向延續（候選規則，歷史驗證有效前不投票）${invNote}`,
            direction: "neutral",
            weight: 0,
            candidateDirection: trendDir,
            evidence: `淨部位 ${fmtN(latest.fast.net)} 口`,
            source: `CFTC ${spec.dataset} ${latest.reportDate}`,
          });
        }
      }
      lines.push(`${spec.fastLabel} 淨 ${fmtN(latest.fast.net)}，COT 指數 ${fastIdx}`);
    }

    const flow = (who: "slow" | "fast") => latest[who].net - prior[who].net;
    const share = (x: number) => (oi ? Math.abs(x) / oi : 0);
    const voter: "slow" | "fast" = kind === "tff" ? "slow" : "fast";
    for (const who of ["slow", "fast"] as const) {
      const d = flow(who);
      const label = who === "slow" ? spec.slowLabel : spec.fastLabel;
      const big = share(d) >= FLOW_SHARE;
      const votes = who === voter && big && !old;
      items.push({
        dimension: "籌碼面",
        key: `cot-${who}-flow`,
        rule: `cot-${who}-flow`,
        factor: `${label} ${FLOW_WEEKS} 週淨部位 ${fmtN(d)} 口（占未平倉 ${oi ? Math.round(share(d) * 1000) / 10 : "—"}%）${invNote}`,
        direction: votes ? signed(d) : "neutral",
        weight: votes ? 1 : 0,
        evidence: `${prior.reportDate} ${fmtN(prior[who].net)} → ${latest.reportDate} ${fmtN(latest[who].net)}；投票門檻 ≥${FLOW_SHARE * 100}% 未平倉`,
        source: `CFTC ${spec.dataset}`,
      });
      lines.push(`${label} ${FLOW_WEEKS} 週 ${fmtN(d)} 口${big ? "（顯著）" : ""}`);
      if (big && who === voter) {
        headline = `${label} ${FLOW_WEEKS} 週${signed(d) === "long" ? "加碼多方" : "加碼空方"}（${Math.round(share(d) * 1000) / 10}% 未平倉）`;
      }
    }
    // Disagreement between the two groups is information, not a vote.
    const slowDir = signed(latest.slow.net);
    const fastDir = signed(latest.fast.net);
    if (slowDir !== "neutral" && fastDir !== "neutral" && slowDir !== fastDir) {
      lines.push(`${spec.slowLabel}與${spec.fastLabel}站在相反兩邊`);
    }
    if (old) lines.push(`報告已超過 ${MAX_AGE_DAYS} 天，只顯示不投票`);
  }

  if (lines.length === 0) return { items, summary: null };
  return {
    items,
    summary: { report: detail && detail.length > 0 ? (kind === "tff" ? "TFF" : "Disaggregated") : "Legacy", asOf, lines, headline },
  };
}
