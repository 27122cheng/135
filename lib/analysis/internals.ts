import type { BiasItem, CommodityMeta } from "@/types/signal";
import type { Candle } from "../data-sources/ohlcv";

/**
 * 盤面內部 — three free reads of US equity risk appetite, for the index
 * trades (GER40 sees them at weight 0: the US tape is a lead, not its own):
 *
 *  - **市場廣度**: equal-weight S&P (RSP) against cap-weight (SPY) over 20
 *    sessions. A rising index on a falling ratio is a rally carried by a
 *    handful of names; a rising ratio is participation.
 *  - **VIX 期限結構**: VIX ÷ VIX3M. Above 1 the curve is inverted — near-term
 *    fear above longer-term, the stress regime. Only inversion votes.
 *  - **高收益債利差**（ICE BofA HY OAS, FRED BAMLH0A0HYM2）: credit leads
 *    equity at turns; a widening of ≥0.40 pt in 20 prints is risk-off.
 */

export const BREADTH_PCT = 1.5;
export const VIX_INVERTED = 1.0;
export const HY_WIDEN = 0.4;
export const HY_TIGHTEN = -0.3;
const LOOKBACK = 20;

const r2 = (n: number) => Math.round(n * 100) / 100;

function alignedRatioChange(a: Candle[], b: Candle[], lookback = LOOKBACK): number | null {
  const bByDay = new Map(b.map((c) => [c.time.slice(0, 10), c.close]));
  const pairs = a
    .map((c) => ({ day: c.time.slice(0, 10), ra: c.close, rb: bByDay.get(c.time.slice(0, 10)) }))
    .filter((p): p is { day: string; ra: number; rb: number } => typeof p.rb === "number" && p.rb > 0 && p.ra > 0);
  if (pairs.length <= lookback) return null;
  const now = pairs[pairs.length - 1];
  const then = pairs[pairs.length - 1 - lookback];
  return r2(((now.ra / now.rb) / (then.ra / then.rb) - 1) * 100);
}

export function analyzeInternals(
  meta: Pick<CommodityMeta, "symbol" | "category">,
  data: { rsp?: Candle[] | null; spy?: Candle[] | null; vix?: Candle[] | null; vix3m?: Candle[] | null; hy?: Array<{ date: string; value: number | null }> | null },
): { items: BiasItem[]; lines: string[] } {
  if (meta.category !== "index") return { items: [], lines: [] };
  const us = meta.symbol !== "GER40";
  const w = (x: 0 | 1): 0 | 1 => (us ? x : 0);
  const note = us ? "" : "（美股盤面，對 DAX 只顯示不投票）";
  const items: BiasItem[] = [];
  const lines: string[] = [];

  if (data.rsp && data.spy) {
    const chg = alignedRatioChange(data.rsp, data.spy);
    if (chg !== null) {
      const broad = chg >= BREADTH_PCT;
      const narrow = chg <= -BREADTH_PCT;
      items.push({
        dimension: "資金流",
        key: "breadth-rsp-spy",
        rule: "breadth",
        factor: `市場廣度：等權重／市值加權 ${LOOKBACK} 日 ${chg > 0 ? "+" : ""}${chg}%${broad ? "，上漲擴散到多數成分股" : narrow ? "，漲勢集中在少數權值股" : ""}${note}`,
        direction: broad ? "long" : narrow ? "short" : "neutral",
        weight: broad || narrow ? w(1) : 0,
        evidence: `RSP ÷ SPY ${LOOKBACK} 個交易日變化；門檻 ±${BREADTH_PCT}%`,
        source: "Yahoo Finance RSP、SPY",
      });
      lines.push(`廣度 RSP/SPY ${LOOKBACK} 日 ${chg > 0 ? "+" : ""}${chg}%`);
    }
  }

  if (data.vix && data.vix3m) {
    const v = data.vix.at(-1)?.close;
    const v3 = data.vix3m.at(-1)?.close;
    if (v && v3 && v3 > 0) {
      const ratio = r2(v / v3);
      const inverted = ratio >= VIX_INVERTED;
      items.push({
        dimension: "資金流",
        key: "vix-term",
        rule: "vix-term",
        factor: `VIX 期限結構 ${ratio}（VIX ${r2(v)} ÷ VIX3M ${r2(v3)}）${inverted ? "：倒掛，短期恐慌高於長期" : ratio <= 0.85 ? "：正價差，市場平靜" : ""}${note}`,
        direction: inverted ? "short" : "neutral",
        weight: inverted ? w(1) : 0,
        evidence: `≥${VIX_INVERTED} 視為倒掛（壓力期），只有倒掛投票`,
        source: "Yahoo Finance ^VIX、^VIX3M",
      });
      lines.push(`VIX/VIX3M ${ratio}${inverted ? "（倒掛）" : ""}`);
    }
  }

  if (data.hy) {
    const pts = data.hy.filter((p): p is { date: string; value: number } => typeof p.value === "number");
    if (pts.length > LOOKBACK) {
      const now = pts[pts.length - 1];
      const then = pts[pts.length - 1 - LOOKBACK];
      const d = r2(now.value - then.value);
      const widen = d >= HY_WIDEN;
      const tighten = d <= HY_TIGHTEN;
      items.push({
        dimension: "資金流",
        key: "credit-hy",
        rule: "credit-hy",
        factor: `高收益債利差 ${r2(now.value)}%（${LOOKBACK} 筆 ${d > 0 ? "+" : ""}${d} pt）${widen ? "：信用擴大，風險趨避" : tighten ? "：信用收斂，風險偏好" : ""}${note}`,
        direction: widen ? "short" : tighten ? "long" : "neutral",
        weight: widen || tighten ? w(1) : 0,
        evidence: `${then.date} ${r2(then.value)}% → ${now.date} ${r2(now.value)}%；門檻 +${HY_WIDEN} / ${HY_TIGHTEN} pt`,
        source: "FRED BAMLH0A0HYM2（ICE BofA US High Yield OAS）",
      });
      lines.push(`HY 利差 ${r2(now.value)}%（${d > 0 ? "+" : ""}${d}）`);
    }
  }
  return { items, lines };
}
