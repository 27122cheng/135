import { fetchFree } from "./free-source";
import { fetchJson } from "./http";
import { COT_HISTORY_WEEKS } from "./cftc";

/**
 * 大戶分類持倉 — the two CFTC reports that split "non-commercial" into who
 * the money actually is. Verified live against publicreporting.cftc.gov:
 *
 *  - **TFF**（Traders in Financial Futures, gpe5-46if）: every index and
 *    currency contract this site trades. Asset managers (pensions, mutual
 *    funds — slow, real money) vs leveraged funds (hedge funds, CTAs — fast).
 *  - **Disaggregated**（72hh-3qpy）: gold and WTI. Managed money (the
 *    speculative funds) vs producers / merchants (the physical hedgers).
 *
 * The column names are irregular — some end in `_all`, some do not, one has
 * a double underscore — so each is named exactly as the API returns it.
 */

export type CotDetailKind = "tff" | "disaggregated";

export interface CotDetailRow {
  reportDate: string;
  openInterest: number;
  /** TFF: asset managers. Disaggregated: producers / merchants. */
  slow: { long: number; short: number; net: number };
  /** TFF: leveraged funds. Disaggregated: managed money. */
  fast: { long: number; short: number; net: number };
}

export const COT_DETAIL: Record<CotDetailKind, {
  dataset: string;
  slowLabel: string;
  fastLabel: string;
  fields: { slowLong: string; slowShort: string; fastLong: string; fastShort: string };
}> = {
  tff: {
    dataset: "gpe5-46if",
    slowLabel: "資產管理機構",
    fastLabel: "槓桿基金",
    fields: {
      slowLong: "asset_mgr_positions_long",
      slowShort: "asset_mgr_positions_short",
      fastLong: "lev_money_positions_long",
      fastShort: "lev_money_positions_short",
    },
  },
  disaggregated: {
    dataset: "72hh-3qpy",
    slowLabel: "生產商／貿易商",
    fastLabel: "投機基金（Managed Money）",
    fields: {
      slowLong: "prod_merc_positions_long",
      slowShort: "prod_merc_positions_short",
      fastLong: "m_money_positions_long_all",
      fastShort: "m_money_positions_short_all",
    },
  },
};

/** Which report covers a contract: gold and crude are commodities; everything else here is financial. */
export function detailKindFor(category: string): CotDetailKind {
  return category === "metal" || category === "energy" ? "disaggregated" : "tff";
}

export function parseCotDetail(rows: unknown, kind: CotDetailKind): CotDetailRow[] {
  if (!Array.isArray(rows)) return [];
  const f = COT_DETAIL[kind].fields;
  const out: CotDetailRow[] = [];
  for (const raw of rows as Array<Record<string, unknown>>) {
    const date = typeof raw.report_date_as_yyyy_mm_dd === "string" ? raw.report_date_as_yyyy_mm_dd.slice(0, 10) : "";
    const n = (k: string) => Number(raw[k]);
    const sl = n(f.slowLong), ss = n(f.slowShort), fl = n(f.fastLong), fs = n(f.fastShort), oi = n("open_interest_all");
    if (!date || ![sl, ss, fl, fs].every(Number.isFinite)) continue;
    out.push({
      reportDate: date,
      openInterest: Number.isFinite(oi) ? oi : 0,
      slow: { long: sl, short: ss, net: sl - ss },
      fast: { long: fl, short: fs, net: fl - fs },
    });
  }
  return out.sort((a, b) => a.reportDate.localeCompare(b.reportDate));
}

export async function fetchCotDetail(
  label: string,
  contractCode: string | string[],
  kind: CotDetailKind,
  gaps: string[],
  weeks: number = COT_HISTORY_WEEKS,
): Promise<CotDetailRow[] | null> {
  const codes = (Array.isArray(contractCode) ? contractCode : [contractCode]).filter(Boolean);
  if (codes.length === 0) return null;
  const spec = COT_DETAIL[kind];
  let emptyMatch = false;
  const result = await fetchFree<CotDetailRow[]>({
    source: "cftc",
    label: `CFTC ${kind === "tff" ? "TFF" : "Disaggregated"} (${label})`,
    key: `cftc-detail:${kind}:${weeks}:${codes.join("|")}`,
    ttlMs: 6 * 60 * 60 * 1000,
    limit: { perMinute: 20, perDay: 500 },
    gaps,
    wasTransportFailure: () => !emptyMatch,
    diagnose: () => (emptyMatch ? `合約 ${codes.join(" / ")} 在 ${kind === "tff" ? "TFF" : "Disaggregated"} 報告查無資料` : null),
    fn: async () => {
      const inList = codes.map((c) => `'${c.replace(/'/g, "''")}'`).join(",");
      const select = [
        "report_date_as_yyyy_mm_dd",
        "cftc_contract_market_code",
        "open_interest_all",
        spec.fields.slowLong,
        spec.fields.slowShort,
        spec.fields.fastLong,
        spec.fields.fastShort,
      ].join(",");
      const url =
        `https://publicreporting.cftc.gov/resource/${spec.dataset}.json` +
        `?$where=${encodeURIComponent(`cftc_contract_market_code in (${inList})`)}` +
        `&$select=${encodeURIComponent(select)}` +
        `&$order=${encodeURIComponent("report_date_as_yyyy_mm_dd DESC")}&$limit=${weeks * codes.length}`;
      const data = await fetchJson<Array<Record<string, unknown>>>(url, undefined, 20000);
      if (!Array.isArray(data)) return null;
      if (data.length === 0) {
        emptyMatch = true;
        return null;
      }
      // Several candidate codes interleave; keep the one with the longest series.
      const byCode = new Map<string, Array<Record<string, unknown>>>();
      for (const row of data) {
        const code = String(row.cftc_contract_market_code ?? codes[0]);
        byCode.set(code, [...(byCode.get(code) ?? []), row]);
      }
      const richest = [...byCode.values()].reduce((best, rows) => (rows.length > best.length ? rows : best));
      const parsed = parseCotDetail(richest, kind);
      return parsed.length > 0 ? parsed : null;
    },
  });
  return result?.value ?? null;
}
