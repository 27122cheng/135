import type { BiasItem } from "@/types/signal";
import type { Candle } from "../data-sources/ohlcv";
import type { CotReport } from "../data-sources/cftc";
import type { CotDetailKind, CotDetailRow } from "../data-sources/cftc-detail";
import { FLOW_SHARE, FLOW_WEEKS, INDEX_HIGH, INDEX_LOW, positionIndex } from "./big-players";
import { BREADTH_PCT, HY_TIGHTEN, HY_WIDEN, VIX_INVERTED } from "./internals";

/**
 * 因子歷史驗證 — did each rule, fired on its own history, predict the move
 * that followed? The lab does this for price conditions; this does it for
 * the readings that come from outside the chart (CFTC positioning, market
 * internals), which until now voted on faith.
 *
 * Method, per rule and instrument:
 *  - Replay the rule over the history, exactly as the live analyzer reads it,
 *    using only data published by that date (COT is released three days
 *    after its Tuesday report date).
 *  - For each firing, the forward return over `horizon` trading days from
 *    the first close after publication. A hit is a move in the rule's
 *    direction.
 *  - Non-overlapping: after a firing the rule is ignored until its window has
 *    passed. A rule that fires eight weeks running is one observation, not
 *    eight.
 *  - Baseline: the share of all same-length windows over the same span that
 *    moved up. A long rule on an index that rose 60% of the time must beat
 *    60%, not 50% — drift is not edge.
 *
 * Verdict: fewer than MIN_N firings → 樣本不足; hit rate − baseline ≤ 0 →
 * 無效 (the live item is set to weight 0); ≥ +VALID_EDGE → 有效; between →
 * 偏弱 (left as is). Only ever subtracts: a validated rule keeps weight 1,
 * it is not promoted.
 */

/**
 * Rules that add a vote rather than qualify one: they ship at weight 0 and
 * vote only where their own record is valid. Everything else only subtracts.
 */
export const PROOF_GATED_RULES = new Set(["cot-fast-crowding-trend", "cot-noncomm-crowding-trend", "prof-poc-migration-fade"]);

export const MIN_N = 20;
/**
 * 權重提升 — a validated rule voting at weight 1 is raised to 2 (the cap every
 * single fact has) only when its edge is at least this many standard errors
 * above the drift baseline. "Valid" (+5 pt) alone is not enough evidence to
 * double a vote; significance is.
 */
export const PROMOTE_Z = 2.5;

/** Standard errors the hit rate sits above the drift baseline. */
export function edgeZ(s: RuleStat): number | null {
  if (s.hitRate === null || s.baseRate === null || s.n <= 0) return null;
  const p = Math.min(0.99, Math.max(0.01, s.baseRate));
  return Math.round(((s.hitRate - s.baseRate) / Math.sqrt((p * (1 - p)) / s.n)) * 100) / 100;
}
export const VALID_EDGE = 0.05;
export const COT_HORIZON = 20;
export const DAILY_HORIZON = 10;
/** Tuesday positions, Friday release. */
const COT_RELEASE_LAG_DAYS = 3;

export type Verdict = "valid" | "weak" | "invalid" | "insufficient";

export interface RuleStat {
  n: number;
  hits: number;
  hitRate: number | null;
  baseRate: number | null;
  /** hitRate − baseRate, in points of probability (0.07 = 7 pt). */
  edge: number | null;
  /** Mean forward return in the rule's direction, percent. */
  meanReturnPct: number | null;
  horizon: number;
  verdict: Verdict;
  from: string | null;
  to: string | null;
}

export interface RuleEvent {
  time: string;
  direction: "long" | "short";
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

function firstIndexAfter(candles: Candle[], time: string): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].time > time) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function validateRule(events: RuleEvent[], candles: Candle[], horizon: number): RuleStat {
  const empty: RuleStat = { n: 0, hits: 0, hitRate: null, baseRate: null, edge: null, meanReturnPct: null, horizon, verdict: "insufficient", from: null, to: null };
  if (candles.length < horizon + 2 || events.length === 0) return empty;
  const sorted = [...events].sort((a, b) => a.time.localeCompare(b.time));
  let nextFree = -1;
  let n = 0;
  let hits = 0;
  let expected = 0;
  let sumRet = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  const samples: Array<{ k: number; direction: "long" | "short" }> = [];
  for (const e of sorted) {
    const k = firstIndexAfter(candles, e.time);
    if (k <= nextFree || k + horizon >= candles.length) continue;
    samples.push({ k, direction: e.direction });
    nextFree = k + horizon;
    if (firstIdx < 0) firstIdx = k;
    lastIdx = k + horizon;
  }
  if (samples.length === 0) return empty;
  // Baseline over the same span: non-overlapping windows, share that rose.
  let ups = 0;
  let windows = 0;
  for (let k = firstIdx; k + horizon <= lastIdx && k + horizon < candles.length; k += horizon) {
    windows++;
    if (candles[k + horizon].close > candles[k].close) ups++;
  }
  const upRate = windows > 0 ? ups / windows : 0.5;
  for (const { k, direction } of samples) {
    const ret = candles[k + horizon].close / candles[k].close - 1;
    const signed = direction === "long" ? ret : -ret;
    n++;
    if (signed > 0) hits++;
    expected += direction === "long" ? upRate : 1 - upRate;
    sumRet += signed;
  }
  const hitRate = hits / n;
  const baseRate = expected / n;
  const edge = hitRate - baseRate;
  const verdict: Verdict = n < MIN_N ? "insufficient" : edge <= 0 ? "invalid" : edge >= VALID_EDGE ? "valid" : "weak";
  return {
    n,
    hits,
    hitRate: r3(hitRate),
    baseRate: r3(baseRate),
    edge: r3(edge),
    meanReturnPct: Math.round((sumRet / n) * 10000) / 100,
    horizon,
    verdict,
    from: candles[firstIdx]?.time.slice(0, 10) ?? null,
    to: candles[Math.min(lastIdx, candles.length - 1)]?.time.slice(0, 10) ?? null,
  };
}

const releaseTime = (reportDate: string) =>
  new Date(Date.parse(`${reportDate}T00:00:00Z`) + COT_RELEASE_LAG_DAYS * 86_400_000).toISOString();

const signedDir = (x: number, invert: boolean): "long" | "short" | null =>
  x === 0 ? null : (x > 0) !== invert ? "long" : "short";

/** Every rule's firings over the CFTC history — the same tests the live analyzers apply. */
export function cotRuleEvents(
  legacy: CotReport[],
  detail: CotDetailRow[],
  _kind: CotDetailKind,
  invert: boolean,
): Record<string, RuleEvent[]> {
  const out: Record<string, RuleEvent[]> = {
    "cot-slow-flow": [],
    "cot-fast-flow": [],
    "cot-fast-crowding": [],
    "cot-commercial-crowding": [],
    "cot-noncomm-crowding": [],
  };
  const MIN_HISTORY = 52;
  for (let i = FLOW_WEEKS; i < detail.length; i++) {
    const now = detail[i];
    const prior = detail[i - FLOW_WEEKS];
    const oi = now.openInterest;
    if (!(oi > 0)) continue;
    // Both sides are replayed: the record says whether the side that does
    // not vote today should, and whether the one that does should keep it.
    for (const who of ["slow", "fast"] as const) {
      const d = now[who].net - prior[who].net;
      if (Math.abs(d) / oi < FLOW_SHARE) continue;
      const dir = signedDir(d, invert);
      if (dir) out[`cot-${who}-flow`].push({ time: releaseTime(now.reportDate), direction: dir });
    }
    if (i >= MIN_HISTORY) {
      const idx = positionIndex(detail.slice(0, i + 1).map((r) => r.fast.net), now.fast.net);
      if (idx !== null && (idx >= INDEX_HIGH || idx <= INDEX_LOW)) {
        const dir = signedDir(idx >= INDEX_HIGH ? -1 : 1, invert);
        if (dir) out["cot-fast-crowding"].push({ time: releaseTime(now.reportDate), direction: dir });
      }
    }
  }
  for (let i = MIN_HISTORY; i < legacy.length; i++) {
    const now = legacy[i];
    const window = legacy.slice(0, i + 1);
    if (typeof now.netCommercial === "number") {
      const idx = positionIndex(window.filter((r) => typeof r.netCommercial === "number").map((r) => r.netCommercial!), now.netCommercial);
      if (idx !== null && (idx >= INDEX_HIGH || idx <= INDEX_LOW)) {
        const dir = signedDir(idx >= INDEX_HIGH ? 1 : -1, invert);
        if (dir) out["cot-commercial-crowding"].push({ time: releaseTime(now.reportDate), direction: dir });
      }
    }
    const nidx = positionIndex(window.map((r) => r.netNonCommercial), now.netNonCommercial);
    if (nidx !== null && (nidx >= 90 || nidx <= 10)) {
      const dir = signedDir(nidx >= 90 ? -1 : 1, invert);
      if (dir) out["cot-noncomm-crowding"].push({ time: releaseTime(now.reportDate), direction: dir });
    }
  }
  // 順勢讀法 — the same firings, read the other way.
  const flip = (e: RuleEvent): RuleEvent => ({ time: e.time, direction: e.direction === "long" ? "short" : "long" });
  out["cot-fast-crowding-trend"] = out["cot-fast-crowding"].map(flip);
  out["cot-noncomm-crowding-trend"] = out["cot-noncomm-crowding"].map(flip);
  return out;
}

/** Market-internals firings over daily history (US indices). */
export function internalsRuleEvents(data: {
  rsp?: Candle[] | null;
  spy?: Candle[] | null;
  vix?: Candle[] | null;
  vix3m?: Candle[] | null;
  hy?: Array<{ date: string; value: number | null }> | null;
}): Record<string, RuleEvent[]> {
  const out: Record<string, RuleEvent[]> = { breadth: [], "vix-term": [], "credit-hy": [] };
  const L = 20;
  if (data.rsp && data.spy) {
    const spyBy = new Map(data.spy.map((c) => [c.time.slice(0, 10), c.close]));
    const pairs = data.rsp
      .map((c) => ({ t: c.time, ratio: c.close / (spyBy.get(c.time.slice(0, 10)) ?? NaN) }))
      .filter((p) => Number.isFinite(p.ratio) && p.ratio > 0);
    for (let i = L; i < pairs.length; i++) {
      const chg = (pairs[i].ratio / pairs[i - L].ratio - 1) * 100;
      if (chg >= BREADTH_PCT) out.breadth.push({ time: pairs[i].t, direction: "long" });
      else if (chg <= -BREADTH_PCT) out.breadth.push({ time: pairs[i].t, direction: "short" });
    }
  }
  if (data.vix && data.vix3m) {
    const v3By = new Map(data.vix3m.map((c) => [c.time.slice(0, 10), c.close]));
    for (const c of data.vix) {
      const v3 = v3By.get(c.time.slice(0, 10));
      if (v3 && v3 > 0 && c.close / v3 >= VIX_INVERTED) out["vix-term"].push({ time: c.time, direction: "short" });
    }
  }
  if (data.hy) {
    const pts = data.hy.filter((p): p is { date: string; value: number } => typeof p.value === "number");
    for (let i = L; i < pts.length; i++) {
      const d = pts[i].value - pts[i - L].value;
      const t = `${pts[i].date}T00:00:00.000Z`;
      if (d >= HY_WIDEN) out["credit-hy"].push({ time: t, direction: "short" });
      else if (d <= HY_TIGHTEN) out["credit-hy"].push({ time: t, direction: "long" });
    }
  }
  return out;
}

export interface SymbolValidation {
  updatedAt: string;
  rules: Record<string, RuleStat>;
}

export const FACTOR_VALIDATION_KEY = "FACTOR_VALIDATION";

export function parseValidation(raw: string | null | undefined): Record<string, SymbolValidation> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, SymbolValidation>) : {};
  } catch {
    return {};
  }
}

const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 1000) / 10}%`);

/** One line for the card and the lab page. */
export function describeStat(s: RuleStat): string {
  return `${s.n} 次，勝率 ${pct(s.hitRate)} vs 基準 ${pct(s.baseRate)}（${s.edge !== null && s.edge > 0 ? "+" : ""}${s.edge === null ? "—" : Math.round(s.edge * 1000) / 10} pt），${s.horizon} 日`;
}

/**
 * Applies a symbol's stored record to live items, in place. Invalid rules
 * lose their vote and say why; valid ones carry their record. Never adds
 * weight. Items without a rule, or with no record, are untouched.
 */
export function applyFactorValidation(items: BiasItem[], record: SymbolValidation | null | undefined): { muted: string[]; confirmed: string[] } {
  const muted: string[] = [];
  const confirmed: string[] = [];
  if (!record) return { muted, confirmed };
  for (const item of items) {
    if (!item.rule) continue;
    const stat = record.rules[item.rule];
    if (!stat) continue;
    if (PROOF_GATED_RULES.has(item.rule)) {
      // A candidate earns its vote here or not at all.
      if (stat.verdict === "valid" && item.candidateDirection) {
        item.weight = 1;
        item.direction = item.candidateDirection;
        item.factor = item.factor.replace("（候選規則，歷史驗證有效前不投票）", "");
        item.evidence = `${item.evidence}；歷史驗證有效，順勢投票：${describeStat(stat)}`;
        confirmed.push(item.rule);
      } else {
        item.evidence = `${item.evidence}；歷史紀錄：${describeStat(stat)}（${stat.verdict === "insufficient" ? "樣本不足" : "未達有效"}）`;
      }
      continue;
    }
    if (stat.verdict === "invalid" && item.weight > 0) {
      item.weight = 0;
      item.direction = "neutral";
      item.factor = `${item.factor}（歷史回測無預測力：${describeStat(stat)}，本次不投票）`;
      muted.push(item.rule);
    } else if (stat.verdict === "valid") {
      const z = edgeZ(stat);
      if (z !== null && z >= PROMOTE_Z && item.weight === 1) {
        item.weight = 2;
        item.factor = `${item.factor}（歷史顯著 z=${z}，權重提升為 2）`;
      }
      item.evidence = `${item.evidence}；歷史驗證有效：${describeStat(stat)}${z !== null ? `，z=${z}` : ""}`;
      confirmed.push(item.rule);
    } else if (stat.verdict === "weak") {
      item.evidence = `${item.evidence}；歷史驗證偏弱：${describeStat(stat)}`;
    }
  }
  return { muted, confirmed };
}
