import type { Candle } from "../data-sources/ohlcv";

/**
 * 成交量分布 / Market Profile — the auction's own map of where trade happened.
 *
 * Built from the bars we have. Where the feed carries volume (index and oil
 * futures, crypto) each bar's volume is spread evenly over the price range it
 * covered. Where it does not (spot FX, spot gold) each bar adds one unit of
 * *time* to every price it touched — Time-Price-Opportunity, the original
 * Market Profile — so the shape still says where the market spent its time.
 * The source is always stated.
 *
 * What is read, following the standard vocabulary:
 *  - 控制點 POC: the price with the most activity.
 *  - 價值區 VA: the 70% of activity around the POC; VAH / VAL its edges.
 *  - 分布形態: D (balanced, POC mid-range), P (POC high, thin below — short
 *    covering / buyers in control), b (POC low, thin above — long liquidation).
 *  - 趨勢分布: thin and elongated, no dominant node, closing at an extreme.
 *  - 雙重分布: two high-volume nodes separated by a low-volume node.
 *  - 低成交量節點 LVN: thin prices between nodes — the market moved through
 *    them fast and tends to again.
 *  - POC 遷移: where this window's POC sits against the previous window's.
 *  - 裸 POC: a previous window's POC that price has not traded back through —
 *    a magnet.
 *  - 平頂 Poor high / 平底: activity piled flat against the extreme, an
 *    unfinished auction that tends to be revisited.
 *  - 尾部 Tail: a few thin prints at an extreme — a fast rejection.
 *
 * Pure. Nothing fetches.
 */

export const BINS = 24;
export const VALUE_AREA_SHARE = 0.7;
/** How many earlier windows may hold a naked POC worth naming. */
export const NAKED_LOOKBACK_WINDOWS = 6;

export type ProfileSource = "volume" | "tpo";
export type ProfileShape = "D" | "P" | "b" | "trend-up" | "trend-down" | "double";

export interface Profile {
  low: number;
  high: number;
  step: number;
  /** Activity per bin, bottom to top. */
  bins: number[];
  poc: number;
  vah: number;
  val: number;
  source: ProfileSource;
  bars: number;
}

export interface ProfileReading {
  profile: Profile;
  /** The window's last close — where price sits on the profile. */
  lastClose: number;
  shape: ProfileShape;
  shapeLabel: string;
  /** Where the last close sits against value. */
  acceptance: "above" | "inside" | "below";
  pocMigration: "up" | "down" | "flat" | null;
  priorPoc: number | null;
  tail: { side: "top" | "bottom"; from: number; to: number } | null;
  poor: { high: boolean; low: boolean };
  lvns: number[];
  nakedPocs: number[];
  /** Plain-language lines for the card, most important first. */
  lines: string[];
}

const mid = (p: Profile, i: number) => p.low + (i + 0.5) * p.step;

function hasVolume(bars: Candle[]): boolean {
  const n = bars.filter((b) => typeof b.volume === "number" && b.volume > 0).length;
  return n >= Math.max(1, Math.floor(bars.length * 0.8));
}

export function buildProfile(bars: Candle[], bins = BINS): Profile | null {
  if (bars.length < 5) return null;
  const low = Math.min(...bars.map((b) => b.low));
  const high = Math.max(...bars.map((b) => b.high));
  if (!(high > low)) return null;
  const step = (high - low) / bins;
  const source: ProfileSource = hasVolume(bars) ? "volume" : "tpo";
  const out = new Array<number>(bins).fill(0);
  for (const b of bars) {
    const lo = Math.max(0, Math.min(bins - 1, Math.floor((b.low - low) / step)));
    const hi = Math.max(0, Math.min(bins - 1, Math.floor((b.high - low) / step)));
    const span = hi - lo + 1;
    const amount = source === "volume" ? (b.volume ?? 0) / span : 1;
    for (let i = lo; i <= hi; i++) out[i] += amount;
  }
  // Ties go to the bin nearest the range's centre — the Market Profile
  // convention. Taking the lowest tied bin skewed balanced ranges toward b.
  const centre = (bins - 1) / 2;
  let pocIdx = 0;
  for (let i = 1; i < bins; i++) {
    if (out[i] > out[pocIdx] + 1e-9 || (Math.abs(out[i] - out[pocIdx]) <= 1e-9 && Math.abs(i - centre) < Math.abs(pocIdx - centre))) pocIdx = i;
  }
  const total = out.reduce((a, b) => a + b, 0);
  // Value area: grow from the POC, taking the heavier neighbour each step.
  let lo = pocIdx;
  let hi = pocIdx;
  let acc = out[pocIdx];
  while (acc < total * VALUE_AREA_SHARE && (lo > 0 || hi < bins - 1)) {
    const below = lo > 0 ? out[lo - 1] : -1;
    const above = hi < bins - 1 ? out[hi + 1] : -1;
    if (above >= below) acc += out[++hi];
    else acc += out[--lo];
  }
  const p: Profile = { low, high, step, bins: out, poc: 0, vah: 0, val: 0, source, bars: bars.length };
  p.poc = mid(p, pocIdx);
  p.vah = low + (hi + 1) * step;
  p.val = low + lo * step;
  return p;
}

/** Bins below 30% of the POC lying between two bins above 60% of it. */
function lowVolumeNodes(p: Profile): number[] {
  const peak = Math.max(...p.bins);
  const out: number[] = [];
  for (let i = 1; i < p.bins.length - 1; i++) {
    if (p.bins[i] > peak * 0.3) continue;
    const leftHvn = p.bins.slice(0, i).some((v) => v >= peak * 0.6);
    const rightHvn = p.bins.slice(i + 1).some((v) => v >= peak * 0.6);
    const localMin = p.bins[i] <= p.bins[i - 1] && p.bins[i] <= p.bins[i + 1];
    if (leftHvn && rightHvn && localMin) out.push(mid(p, i));
  }
  return out;
}

function shapeOf(p: Profile, lastClose: number): ProfileShape {
  const n = p.bins.length;
  const total = p.bins.reduce((a, b) => a + b, 0) || 1;
  const peak = Math.max(...p.bins);
  const mean = total / n;
  const pocPos = (p.poc - p.low) / (p.high - p.low);
  const third = Math.floor(n / 3);
  const lowerShare = p.bins.slice(0, third).reduce((a, b) => a + b, 0) / total;
  const upperShare = p.bins.slice(n - third).reduce((a, b) => a + b, 0) / total;
  const closePos = (lastClose - p.low) / (p.high - p.low);
  // Elongated and flat: no node dominates, and the close sits at an extreme.
  if (peak / mean < 1.6 && (closePos >= 0.8 || closePos <= 0.2)) return closePos >= 0.8 ? "trend-up" : "trend-down";
  if (lowVolumeNodes(p).length > 0) {
    const peaks = p.bins.filter((v, i) => v >= peak * 0.6 && (i === 0 || v >= p.bins[i - 1]) && (i === n - 1 || v >= p.bins[i + 1]));
    if (peaks.length >= 2) return "double";
  }
  if (pocPos >= 0.62 && lowerShare < 0.22) return "P";
  if (pocPos <= 0.38 && upperShare < 0.22) return "b";
  return "D";
}

const SHAPE_LABEL: Record<ProfileShape, string> = {
  D: "D 形（平衡、雙向拍賣）",
  P: "P 形（上方成交集中、下方稀薄：空頭回補／買方控盤）",
  b: "b 形（下方成交集中、上方稀薄：多頭了結／賣方控盤）",
  "trend-up": "趨勢分布（細長、無主峰、收在高位）",
  "trend-down": "趨勢分布（細長、無主峰、收在低位）",
  double: "雙重分布（兩個成交密集區，中間是低量節點）",
};

function tailOf(p: Profile): ProfileReading["tail"] {
  const peak = Math.max(...p.bins);
  const thin = (v: number) => v <= peak * 0.15;
  let top = 0;
  for (let i = p.bins.length - 1; i >= 0 && thin(p.bins[i]); i--) top++;
  let bottom = 0;
  for (let i = 0; i < p.bins.length && thin(p.bins[i]); i++) bottom++;
  // A tail is at least two thin prints at one extreme and none at the other.
  if (top >= 2 && bottom < 2) return { side: "top", from: p.high - top * p.step, to: p.high };
  if (bottom >= 2 && top < 2) return { side: "bottom", from: p.low, to: p.low + bottom * p.step };
  return null;
}

function poorOf(p: Profile): ProfileReading["poor"] {
  const peak = Math.max(...p.bins);
  const n = p.bins.length;
  return { high: p.bins[n - 1] >= peak * 0.6, low: p.bins[0] >= peak * 0.6 };
}

/**
 * The current window against the one before it, and the earlier windows'
 * POCs that price never traded back through.
 */
export function readProfile(candles: Candle[], window = 20, atr: number | null = null): ProfileReading | null {
  if (candles.length < window + 5) return null;
  const current = candles.slice(-window);
  const prior = candles.slice(-2 * window, -window);
  const profile = buildProfile(current);
  if (!profile) return null;
  const last = current[current.length - 1].close;
  const shape = shapeOf(profile, last);
  const acceptance: ProfileReading["acceptance"] = last > profile.vah ? "above" : last < profile.val ? "below" : "inside";
  const priorProfile = prior.length >= 5 ? buildProfile(prior) : null;
  const moveFloor = (atr ?? profile.step * 2) * 0.5;
  const pocMigration = priorProfile
    ? profile.poc - priorProfile.poc >= moveFloor
      ? "up"
      : priorProfile.poc - profile.poc >= moveFloor
        ? "down"
        : "flat"
    : null;

  // Naked POCs: the POC of each earlier window (stepping back by `window`),
  // kept while every bar since has stayed off it.
  // Six windows back (about six months on D1): a POC from years ago is not a
  // magnet, it is history. The first version scanned the whole series and
  // always found four untouched levels somewhere far from price.
  const nakedPocs: number[] = [];
  const oldest = Math.max(window, candles.length - window * NAKED_LOOKBACK_WINDOWS);
  for (let end = candles.length - window; end - window >= 0 && end >= oldest && nakedPocs.length < 4; end -= window) {
    const prof = buildProfile(candles.slice(end - window, end));
    if (!prof) continue;
    const since = candles.slice(end);
    const touched = since.some((b) => b.low <= prof.poc && b.high >= prof.poc);
    if (!touched) nakedPocs.push(prof.poc);
  }

  const tail = tailOf(profile);
  const poor = poorOf(profile);
  const lvns = lowVolumeNodes(profile);
  const fmt = (n: number) => (Math.abs(n) < 10 ? n.toFixed(4) : n.toFixed(2));
  const src = profile.source === "volume" ? "成交量" : "TPO（時間）";
  const lines = [
    `${SHAPE_LABEL[shape]}｜近 ${window} 根、以${src}計`,
    `POC ${fmt(profile.poc)}，價值區 ${fmt(profile.val)}–${fmt(profile.vah)}；收盤${acceptance === "above" ? "在價值區上方（被接受於高位）" : acceptance === "below" ? "在價值區下方（被接受於低位）" : "在價值區內"}`,
  ];
  if (pocMigration && priorProfile) lines.push(`POC 遷移：${pocMigration === "up" ? "上移" : pocMigration === "down" ? "下移" : "持平"}（前段 ${fmt(priorProfile.poc)} → ${fmt(profile.poc)}）`);
  if (tail) lines.push(`${tail.side === "bottom" ? "下方買方尾部" : "上方賣方尾部"} ${fmt(tail.from)}–${fmt(tail.to)}（快速拒絕）`);
  if (poor.high) lines.push(`平頂 Poor High ${fmt(profile.high)}：拍賣未完成，常被回補`);
  if (poor.low) lines.push(`平底 Poor Low ${fmt(profile.low)}：拍賣未完成，常被回補`);
  if (lvns.length > 0) lines.push(`低成交量節點 LVN：${lvns.map(fmt).join("、")}（價格容易快速穿越）`);
  if (nakedPocs.length > 0) lines.push(`裸 POC：${nakedPocs.map(fmt).join("、")}（尚未回測，磁吸位）`);

  return { profile, lastClose: last, shape, shapeLabel: SHAPE_LABEL[shape], acceptance, pocMigration, priorPoc: priorProfile?.poc ?? null, tail, poor, lvns, nakedPocs, lines };
}
