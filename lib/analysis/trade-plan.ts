import { completeAI, jsonSchema, type AiUnavailable } from "@/lib/ai";
import { TRADE_MIN_EXPECTANCY_R, TRADE_VETO_EXPECTANCY_R, TRADE_VETO_HIT_RATE } from "./floors";
import type { BiasItem, Grade, SwingVariant, TradePlan, TradeSignal } from "@/types/signal";
import { MIN_ENTRY_GRADE, gradeAllowsEntry } from "@/lib/scoring";
import { backtestPlanGeometry, type EntryStyle } from "./backtest";
import { isNearEntry } from "./proximity";
import type { Candle } from "../data-sources/ohlcv";
import type { PlanBacktest } from "@/types/signal";

interface Candidate {
  price: number;
  label: string;
  /** A pullback entry: it is bought (sold) AT a level, so it carries its own stops beyond that level. */
  pullback?: boolean;
}

/**
 * 每個進場配自己的停損 — the stop list used to be a few fixed prices shared by
 * every entry. A deeper pullback entry then sat 0.02×ATR above the structural
 * stop (a stop inside one tick of noise, scored as a 60R–90R "geometry"), or
 * below it (no valid trade at all — 38 of USDJPY's 54 combinations on
 * 2026-12-25). A pullback entry is taken AT a level; its honest stop is just
 * beyond that level. So each pullback entry adds two stops of its own, at
 * ENTRY_STOP_ATR multiples beyond the entry, and the backtest picks.
 */
export const ENTRY_STOP_ATR = [0.75, 1.25];

export function stopsFor(entry: Candidate, shared: Candidate[], direction: "long" | "short", atr: number | null): Candidate[] {
  if (!entry.pullback || !atr || atr <= 0) return shared;
  const own = ENTRY_STOP_ATR.map((m) => ({
    price: round(direction === "long" ? entry.price - atr * m : entry.price + atr * m),
    label: `進場價位外 ${m}×ATR（回測的價位失守即出場）`,
  }));
  return [...shared, ...own];
}

export interface TradePlanInput {
  symbol: string;
  direction: "long" | "short";
  grade: Grade;
  bias_score: number;
  entry_structure_score: number;
  total_score: number;
  bias_items: BiasItem[];
  entryCandidates: Candidate[];
  slCandidates: Candidate[];
  tpCandidates: Candidate[];
  narrative: string;
  /** data_gaps so far — the AI should weigh missing evidence when deciding. */
  knownGaps: string[];
  /**
   * True when the hard scoring rules already returned no-trade. The AI may
   * still explain and say what to wait for, but must not turn it into an entry.
   */
  gradeForcesWait: boolean;
  /**
   * The instrument's own history, used to rank candidate geometries by what has
   * actually happened rather than by which one has the prettiest ratio. Optional
   * so a caller without candles still gets a plan — it just gets the old rule
   * and is told so.
   */
  candles?: Candle[];
  /**
   * D1 ATR, for the sizing screens. Without it the ratio floor is the only
   * constraint, and a ratio cannot tell a stop inside the noise from a sane one.
   */
  atr?: number | null;
  /**
   * 實績校準 — points of hit rate real entries have been delivering *below*
   * what backtests promise, from lib/journal/interventions.ts. Subtracted
   * from every backtest's hit rate before the expectancy veto is applied,
   * so a geometry is vetoed when its edge only existed at the promised rate
   * — never by a raised hit-rate bar, which is the supplementary metric and
   * must not gate. Only ever ≥ 0 and capped; 0 or absent means no
   * calibration (too few real trades, or they are delivering as promised).
   */
  hitRateShortfall?: number;
  /**
   * 行情性質給的目標可及距離，in ATR — from the thesis's playbook.
   *
   * A range's targets are bounded by the range; a trend's are not. Passing
   * it here is what turns 「讀了行情性質卻不改打法」 into an actual change
   * of behaviour. Absent falls back to the profile's own default.
   */
  regimeMaxTargetAtr?: number;
  /**
   * `symbol:h4BarTime` — a stable identity for the AI cache, so an hourly
   * sweep inside one H4 bar asks the model once rather than four times.
   */
  aiCacheKey?: string;
  /** What is left of the scan's own clock; see CompleteOptions.budgetMs. */
  aiBudgetMs?: number;
}

/** The day profile with the realized-results calibration applied. */
export function effectiveDayProfile(shortfall: number | undefined): HorizonProfile {
  const s = Math.max(0, Math.min(0.2, shortfall ?? 0));
  if (s === 0) return DAY_PROFILE;
  // Carried as its own field so the veto line and the calibration stay
  // separately visible in every message — the line never moves.
  return { ...DAY_PROFILE, hitRateShortfall: s };
}

/**
 * 依行情性質調整目標可及距離 —— the one place the playbook actually bites.
 *
 * A range has a ceiling by definition: its width. A trend does not. Applying
 * the same 2×ATR target reach to both was the concrete form of 「一套打法用
 * 到底」 — in a trend it truncated every winner at the nearest shelf, and in
 * a range it admitted targets the range could never deliver.
 *
 * Reach only. The veto lines, the payoff floor and the ATR stop screens are
 * untouched: this decides how far a target may sit, not whether a measured
 * loser may trade.
 */
export function regimeAdjustedProfile(
  profile: HorizonProfile,
  maxTargetAtr: number | undefined,
): HorizonProfile {
  if (typeof maxTargetAtr !== "number" || !Number.isFinite(maxTargetAtr) || maxTargetAtr <= 0) {
    return profile;
  }
  if (maxTargetAtr === profile.maxTargetAtr) return profile;
  return { ...profile, maxTargetAtr };
}

function round(n: number): number {
  return Math.round(n * 100000) / 100000;
}

function riskReward(
  direction: "long" | "short",
  entry: number,
  sl: number,
  tp: number,
): number | null {
  const risk = Math.abs(entry - sl);
  const reward = Math.abs(tp - entry);
  if (risk <= 0) return null;
  // Sanity: the stop must sit on the losing side and the target on the winning side.
  const stopOk = direction === "long" ? sl < entry : sl > entry;
  const targetOk = direction === "long" ? tp > entry : tp < entry;
  if (!stopOk || !targetOk) return null;
  return Math.round((reward / risk) * 100) / 100;
}


/**
 * A trade that risks more than it stands to make isn't worth taking.
 * Named because two code paths enforce it and they must not drift.
 */
/** 至少 1.5R — the operator's floor: a trade must stand to make 1.5× its risk. */
const MIN_RISK_REWARD = 1.5;

/** Prompt size caps — see buildPrompt for why each is where it is. */
const MAX_CANDIDATES = 6;
const MAX_BIAS_ITEMS = 8;
const MAX_NARRATIVE_CHARS = 300;

interface StanceVerdict {
  stance: "enter" | "wait";
  summary: string;
  waitFor: string | null;
}

/**
 * Whether to trade at all — decided by the scoring rules, never by the model.
 *
 * The AI used to return `stance`, which meant the same score could produce
 * 進場 on one run and 觀望 on the next: the board showed a full set of levels
 * for SPX500 while the detail page, built a minute later from identical
 * inputs, said 觀望. Both were "real"; neither was reproducible.
 *
 * Making the model deterministic is not on the menu. Taking the decision away
 * from it is. What the AI still does — choose which of the listed structures to
 * use, and write the reasons — is judgement over a fixed menu, and a different
 * choice there changes the levels, not whether you are in the market.
 *
 * Pure and synchronous, so the rule is testable without a model or a network.
 */
export function decideStance(input: TradePlanInput): StanceVerdict {
  if (input.gradeForcesWait || !gradeAllowsEntry(input.grade)) {
    return {
      stance: "wait",
      summary:
        `評等 ${input.grade}（方向分 ${input.bias_score}、結構分 ${input.entry_structure_score}、` +
        `總分 ${input.total_score}）未達可進場門檻 ${MIN_ENTRY_GRADE}，依計分規則觀望。`,
      waitFor: `等待評等升到 ${MIN_ENTRY_GRADE} 以上 —— 需要更多面向同向，或價格回測到更強的結構。`,
    };
  }

  if (
    input.entryCandidates.length === 0 ||
    input.slCandidates.length === 0 ||
    input.tpCandidates.length === 0
  ) {
    return {
      stance: "wait",
      summary: "沒有足夠的真實結構可以組成進場／停損／停利，依規則觀望。",
      waitFor: "等待價格接近有效的支撐／壓力結構。",
    };
  }

  // Every listed combination loses on geometry alone. Checking all of them
  // rather than the first triple: the AI is about to pick from this menu, and
  // refusing here on the default choice while a workable pair exists would
  // stand aside from a trade the rules actually permit.
  const anyWorkable = input.entryCandidates.some((entry) =>
    stopsFor(entry, input.slCandidates, input.direction, input.atr ?? null).some((sl) =>
      input.tpCandidates.some((tp) => {
        const rr = riskReward(input.direction, entry.price, sl.price, tp.price);
        return rr !== null && rr >= MIN_RISK_REWARD;
      }),
    ),
  );
  if (!anyWorkable) {
    return {
      stance: "wait",
      summary: `現有結構的任何組合風險報酬比都低於 1:${MIN_RISK_REWARD}，賠率不划算，依規則觀望。`,
      waitFor: "等待價格回落到更好的進場位置，或等更遠的停利結構出現。",
    };
  }

  return { stance: "enter", summary: "", waitFor: null };
}

function waitPlan(
  summary: string,
  waitFor: string | null,
  decidedBy: "ai" | "fallback",
  fallbackReason: string | null = null,
): TradePlan {
  return {
    stance: "wait",
    entry: null,
    stop_loss: null,
    take_profit: null,
    entry_reason: "—",
    stop_loss_reason: "—",
    take_profit_reason: "—",
    risk_reward: null,
    confidence: "low",
    summary,
    add_ons: [],
    wait_for: waitFor,
    decided_by: decidedBy,
    fallback_reason: fallbackReason,
  };
}

/**
 * How many resolved samples a combination needs before its backtest is allowed
 * to rank it. Below this the hit rate is noise, and choosing a plan on noise is
 * worse than choosing it on arithmetic.
 */
const MIN_RESOLVED_FOR_RANKING = 30;

/** Expectancies within this of the best are treated as equal, so the tie-break decides. */
const EXPECTANCY_EPSILON = 0.05;

/**
 * A stop closer than this many ATR to the entry is not a stop, it is a coin
 * flip on noise.
 *
 * The live board produced US30 long at 53,289.30 with a stop at 53,160.77 —
 * 128 points, 0.24%, a fraction of a day's range on that index — against a
 * target 1,455 points away. 1:11.32 on paper, 15% hit rate in the backtest, and
 * the second number is a direct consequence of the first: the market crosses
 * that distance while doing nothing at all.
 *
 * Expectancy alone did not catch it, because 0.15 × 11.32 − 0.85 = +0.85R still
 * beats a sane 1:2. A positive expectation you get stopped out of six times in
 * seven is arithmetically fine and unusable — and the arithmetic is only fine
 * if the 15% is real, which a sample drawn from resolved cases at that
 * stop distance is not.
 */
const MIN_STOP_ATR = 0.6;

/**
 * A trading horizon: how far a target may sit and how often it must hit.
 *
 * Two are kept, per the standing request that both survive — 當沖 and 波段
 * are different trades on the same analysis, not one replacing the other.
 *
 *  - **當沖** targets within 2×D1 ATR — about what a market covers in one to
 *    two active days.
 *  - **波段** may reach 5×ATR — a multi-day structure trade — under the same
 *    floor. An edge you cannot sit through is still not an edge you will
 *    capture, which is why the floor exists at all; combinations below it are
 *    only used when nothing clears it, and the summary says so.
 */
export interface HorizonProfile {
  label: string;
  maxTargetAtr: number;
  /**
   * 持有上限 — bars the managed walk may hold before closing at the market.
   *
   * Was a flat 20 for every profile, which quietly made the 波段 tier a lie:
   * a target allowed to sit 5×ATR away was given the same month to get there
   * as a target 2×ATR away, and 10% of all sampled trades ended not at a
   * level but on the clock. A trade closed by a clock while it is in profit
   * is a small win *by construction*, and it was a measurable share of the
   * 「小獲利」 the operator reported. Extending only the swing tier — the one
   * whose targets are far — lifted the simulated average win from 1.43R to
   * 1.61R with no change to the average loss. The day tier keeps 20: a 當沖
   * held two months is not a 當沖, and stretching its clock would be tuning
   * the number rather than fixing the trade.
   */
  horizonBars: number;
  /**
   * 統計否決線（跟單性腿）— scratch-excluded hit rate BELOW which the
   * combination is vetoed. A veto floor, not a qualifying bar: the analysis
   * decides, this only removes what is measurably unfollowable.
   */
  minHitRate: number;
  /**
   * 統計否決線（期望值腿）— managed expectancy BELOW which the combination
   * is vetoed (it measurably loses money on this instrument's history).
   */
  minExpectancyR?: number;
  /**
   * 實績校準 — hit-rate points to subtract from a backtest before judging
   * its expectancy. See meetsProfileFloor. Only ≥ 0; never moves minHitRate.
   */
  hitRateShortfall?: number;
}

/**
 * The floors were the operator's flat numbers: 當沖/波段 70%, 參考價位 55%,
 * payoff ≥ 1.5R everywhere. The flat 70% turned out to be the reason the
 * scanner almost never traded and Telegram stayed silent — and it rejected the
 * wrong plans while doing it: 70% at the minimum payoff 1:1.5 is +0.75R per
 * trade, and the floor refused a demonstrated 58% at 1:2.51 (+1.04R) — more
 * edge, fewer wins.
 *
 * So the floor demands expectancy directly. And since the backtest simulates
 * the *managed* trade (breakeven at 1R, structure trailing, opposite-CHoCH
 * exit — the same rules the monitor runs on the live position), the
 * expectancy is measured directly instead of being derived from the payoff
 * ratio. The hit-rate leg
 * stays as an absolute followability floor: below 55% the losses come too
 * often to sit through, whatever the arithmetic pays. A floor that cannot be
 * *demonstrated* — too little history to backtest — still reads as unmet: an
 * unverifiable rate is not a rate.
 */
// The constants live in ./floors (a leaf module the client bundle can print
// without dragging the AI/data-source graph in); re-exported here so server
// code keeps its import path. The architectural history — how the floors
// went from primary arbiter to supplementary veto on the operator's
// instruction — is on the constants themselves.
export { TRADE_MIN_EXPECTANCY_R };
// 統計附加審查，非主審：the profiles carry VETO lines. A combination is
// removed when the managed backtest measures it as losing money (expectancy
// < 0 net of costs) or unfollowable (scratch-excluded hit rate < 40%);
// everything else is admissible and the ANALYSIS — grade, trend, structure,
// confluence — makes the call. TRADE_MIN_EXPECTANCY_R (0.35R) and 55% live
// on as the 「強」 tier label, not as gates. The 實績校準 bump still raises
// the veto line when realized results lag the promises — win rate doing its
// real job: after-the-fact correction.
export const DAY_PROFILE: HorizonProfile = {
  label: "當沖",
  maxTargetAtr: 2,
  horizonBars: 20,
  minHitRate: TRADE_VETO_HIT_RATE,
  minExpectancyR: TRADE_VETO_EXPECTANCY_R,
};
export const SWING_PROFILE: HorizonProfile = {
  label: "波段",
  maxTargetAtr: 5,
  horizonBars: 40,
  minHitRate: TRADE_VETO_HIT_RATE,
  minExpectancyR: TRADE_VETO_EXPECTANCY_R,
};
// The reference tier vetoes the same way — it exists to show the structure
// the analysis found, minus only what measurably loses.
export const REFERENCE_PROFILE: HorizonProfile = {
  label: "參考價位",
  maxTargetAtr: 2,
  horizonBars: 20,
  minHitRate: TRADE_VETO_HIT_RATE,
  minExpectancyR: TRADE_VETO_EXPECTANCY_R,
};

/** The 「強」 display tier — the old qualifying bar, demoted to a label. */
export function isStrongBacktest(bt: {
  hitRate: number | null;
  expectancyR: number | null;
}): boolean {
  return (bt.expectancyR ?? -Infinity) >= TRADE_MIN_EXPECTANCY_R && (bt.hitRate ?? 0) >= 0.55;
}

/**
 * The hit-rate leg of a profile's veto line. It is the profile's own number
 * and nothing else: the realized-results calibration used to be added here,
 * which turned "the backtests are optimistic" into "veto everything under
 * 50%" — a shutdown on the supplementary metric. Calibration now lives in
 * the expectancy leg (see meetsProfileFloor); this line never moves.
 */
export function profileHitFloor(profile: HorizonProfile): number {
  return Math.round(profile.minHitRate * 10000) / 10000;
}

/**
 * 校準後期望值 — what this geometry is expected to pay once the backtest's
 * hit rate is haircut by what real entries have actually been delivering.
 *
 *     E' = (h − s) · avgWin − (1 − h + s) · |avgLoss|
 *
 * Null when the backtest cannot supply the pieces (a sample with no win or
 * no loss to average, or a row written before the payoff shape was
 * measured) — the caller then falls back to the uncalibrated expectancy
 * rather than inventing one.
 */
export function calibratedExpectancy(
  bt: { hitRate: number | null; avgWinR?: number | null; avgLossR?: number | null },
  shortfall: number,
): number | null {
  if (bt.hitRate === null || bt.avgWinR == null || bt.avgLossR == null) return null;
  const h = Math.max(0, bt.hitRate - Math.max(0, shortfall));
  return Math.round((h * bt.avgWinR - (1 - h) * Math.abs(bt.avgLossR)) * 100) / 100;
}

/**
 * Whether a measured backtest survives a profile's VETO lines.
 *
 * Supplementary review, per the operator's architecture: true means "the
 * statistic found nothing disqualifying", not "the statistic endorses it".
 * Both legs are read straight off the managed backtest — the walk already
 * applies scale-out, breakeven, structure trailing and the CHoCH exit, so
 * the expectancy is the trade's real expectancy.
 */
/**
 * 跟單性否決線，隨賠率調整 —— the hit rate below which a geometry is judged
 * unfollowable, given how much each of its wins pays.
 *
 * The line was a flat 40%, and a live sweep showed what that costs: WTI's
 * AI-chosen combination measured **+1.08R** at 38% and was thrown out for
 * the 2 points. A geometry paying 2.5R breaks even at 29%; 38% is nine
 * points of margin, and any trader would sit through it. The flat line was
 * pricing followability as if every win paid the same.
 *
 * So the line bends with payoff, in one direction only: it can drop below
 * the profile's number when the wins are large enough, and it can never
 * rise above it. A 1.5R geometry is judged at 40% exactly as before; a
 * 2.5R one is judged at breakeven + 10 points ≈ 39%; a 4R one at ≈ 30%.
 * Never below {@link FOLLOWABILITY_ABSOLUTE_MIN} — under that a positive
 * expectancy is a lottery ticket, not a trade a person will keep taking.
 *
 * Volume-positive by construction: it only ever admits geometries the flat
 * line refused. The expectancy leg — now calibrated by realized results —
 * still catches the ones whose edge is thin.
 */
export const FOLLOWABILITY_MARGIN = 0.1;
export const FOLLOWABILITY_ABSOLUTE_MIN = 0.25;

export function followabilityFloor(
  profile: HorizonProfile,
  bt: { avgWinR?: number | null; avgLossR?: number | null },
): number {
  const flat = profileHitFloor(profile);
  if (bt.avgWinR == null || bt.avgLossR == null || !(bt.avgWinR > 0)) return flat;
  const loss = Math.abs(bt.avgLossR);
  if (!(loss > 0)) return flat;
  const breakeven = loss / (bt.avgWinR + loss);
  const bent = Math.max(FOLLOWABILITY_ABSOLUTE_MIN, breakeven + FOLLOWABILITY_MARGIN);
  return Math.round(Math.min(flat, bent) * 10000) / 10000;
}

export function meetsProfileFloor(
  profile: HorizonProfile,
  bt: {
    hitRate: number | null;
    expectancyR: number | null;
    avgWinR?: number | null;
    avgLossR?: number | null;
  },
): boolean {
  if ((bt.hitRate ?? 0) < followabilityFloor(profile, bt)) return false;
  if (profile.minExpectancyR != null) {
    // 實績校準 acts here, on the number that actually decides whether a
    // trade pays: when real entries have been landing s points under what
    // backtests promise, judge each backtest as if it had promised s less.
    const shortfall = profile.hitRateShortfall ?? 0;
    const judged =
      shortfall > 0 ? (calibratedExpectancy(bt, shortfall) ?? bt.expectancyR) : bt.expectancyR;
    if ((judged ?? -Infinity) < profile.minExpectancyR) return false;
  }
  return true;
}

/** One sentence describing a profile's veto lines, shared by every refusal text. */
export function floorText(profile: HorizonProfile): string {
  const hit = Math.round(profileHitFloor(profile) * 100);
  if (profile.minExpectancyR == null) return `回測勝率 ≥${hit}%`;
  const s = profile.hitRateShortfall ?? 0;
  const calibrated =
    s > 0 ? `（實績校準：回測勝率先扣 ${Math.round(s * 100)} 點再算期望值）` : "";
  return (
    `統計否決線：實測期望值 <${profile.minExpectancyR === 0 ? "0（虧錢）" : `+${profile.minExpectancyR}R`}` +
    `${calibrated}或勝率 <${hit}%（不含打平；賠率高時此線依損益兩平點下修）即排除 —— ` +
    `附加審查，只擋明顯不利，不是資格門檻`
  );
}

/**
 * The risk/reward a given hit rate needs just to break even.
 *
 * `hitRate × rr − (1 − hitRate) = 0` → `rr = (1 − hitRate) / hitRate`.
 *
 * Worth having as a function because the request that keeps coming back —
 * "keep the win rate around 80%" — is answerable with it, and the answer is not
 * the one it sounds like. At 80% the breakeven ratio is 0.25: you would be
 * risking four to make one. Every trade wins four times out of five and one
 * loss erases four wins, so the whole edge lives in never having two losses in
 * a row, which is not a property any of these markets has.
 *
 * A high hit rate is not something a system is tuned *to*; it is what falls out
 * of putting the target close. It is always purchasable — move the target in
 * far enough and you can have 95% — and it is never free.
 */
export function breakevenRr(hitRate: number): number {
  if (hitRate <= 0) return Infinity;
  if (hitRate >= 1) return 0;
  return Math.round(((1 - hitRate) / hitRate) * 100) / 100;
}

interface Combo {
  entry: Candidate;
  sl: Candidate;
  tp: Candidate;
  rr: number;
  backtest: PlanBacktest | null;
  /** The entry style whose managed backtest paid better on this geometry. */
  entryStyle?: EntryStyle;
}

/**
 * 兩種進場方式都量，留下付得更多的那個. A resting limit and a confirmation
 * entry are two different trades on the same three prices; the journal's
 * S1/S2 stop-outs say the limit fills on breakdowns, and the only honest
 * way to act on that is to measure both and let expectancy choose. Ties
 * go to the limit (it fills more often, so the sample it was measured on
 * is the larger one).
 */
function bestEntryStyle(
  direction: "long" | "short",
  entry: number,
  sl: number,
  tp: number,
  candles: Candle[],
  horizonBars: number,
  symbol: string,
): { backtest: PlanBacktest | null; entryStyle: EntryStyle } {
  const limit = backtestPlanGeometry(direction, entry, sl, tp, candles, horizonBars, symbol, "limit");
  // A market entry has no pullback to confirm; the walk reports it as limit.
  if (!limit || limit.entryStyle !== "limit" || limit.basis?.includes("現價進場")) {
    return { backtest: limit, entryStyle: "limit" };
  }
  const confirm = backtestPlanGeometry(direction, entry, sl, tp, candles, horizonBars, symbol, "confirm");
  if (
    confirm &&
    confirm.resolved >= MIN_RESOLVED_FOR_RANKING &&
    confirm.expectancyR !== null &&
    (limit.expectancyR === null || confirm.expectancyR > limit.expectancyR + EXPECTANCY_EPSILON)
  ) {
    return { backtest: confirm, entryStyle: "confirm" };
  }
  return { backtest: limit, entryStyle: "limit" };
}

interface ComboScreen {
  combos: Combo[];
  /** Why combinations were dropped, for the summary. Empty when none were. */
  rejected: string[];
}

/**
 * Every combination that clears the risk/reward floor *and* is sized like a
 * trade rather than like a lottery ticket.
 *
 * The two ATR screens are what the risk/reward floor cannot express. A ratio is
 * scale-free by construction — 1:11 says nothing about whether the stop is
 * inside a day's noise or the target is a month away — and both of those are
 * exactly the questions that decide whether the plan is takeable.
 */
function viableCombos(input: TradePlanInput, profile: HorizonProfile): ComboScreen {
  const out: Combo[] = [];
  const atr = input.atr && input.atr > 0 ? input.atr : null;
  let tooTight = 0;
  let tooFar = 0;
  let badRr = 0;

  for (const entry of input.entryCandidates) {
    for (const sl of stopsFor(entry, input.slCandidates, input.direction, atr)) {
      for (const tp of input.tpCandidates) {
        const rr = riskReward(input.direction, entry.price, sl.price, tp.price);
        if (rr === null || rr < MIN_RISK_REWARD) {
          badRr++;
          continue;
        }
        if (atr) {
          if (Math.abs(entry.price - sl.price) < atr * MIN_STOP_ATR) {
            tooTight++;
            continue;
          }
          if (Math.abs(tp.price - entry.price) > atr * profile.maxTargetAtr) {
            tooFar++;
            continue;
          }
        }
        out.push({ entry, sl, tp, rr, backtest: null });
      }
    }
  }

  const rejected: string[] = [];
  if (tooTight > 0) rejected.push(`${tooTight} 組停損距離不足 ${MIN_STOP_ATR}×ATR（在雜訊內）`);
  if (tooFar > 0)
    rejected.push(`${tooFar} 組停利超過 ${profile.maxTargetAtr}×ATR（超出${profile.label}的範圍）`);
  if (badRr > 0) rejected.push(`${badRr} 組風報比低於 1:${MIN_RISK_REWARD}`);

  // Nothing survived the ATR screens but something cleared the ratio floor:
  // rather than refusing outright, fall back to the ratio-only set and say the
  // sizing screens found nothing. Standing aside is still available downstream
  // if the geometry is genuinely unusable.
  //
  // Only the *target* screen is relaxed. A stop inside the noise is never
  // re-admitted: its R unit is a fraction of a bar's range, so every number
  // the backtest reports in R explodes (USDJPY 2026-12-25: "average win
  // +114.92R, average loss −3.75R") and ranking by expectancy picks the
  // most absurd one.
  if (out.length === 0 && atr) {
    for (const entry of input.entryCandidates) {
      for (const sl of stopsFor(entry, input.slCandidates, input.direction, atr)) {
        if (Math.abs(entry.price - sl.price) < atr * MIN_STOP_ATR) continue;
        for (const tp of input.tpCandidates) {
          const rr = riskReward(input.direction, entry.price, sl.price, tp.price);
          if (rr === null || rr < MIN_RISK_REWARD) continue;
          out.push({ entry, sl, tp, rr, backtest: null });
        }
      }
    }
    if (out.length > 0) rejected.push("沒有任何組合通過停利距離的 ATR 篩選，改用停利不設上限的組合（停損仍須在雜訊之外）");
  }

  return { combos: out, rejected };
}

/**
 * Pick the plan's geometry.
 *
 * **Was: highest risk/reward.** That is the wrong objective, and the live board
 * showed exactly how it fails — NAS100 came back at 1:9.38 with a local hit
 * rate of 13% (30 wins in 230). Maximising the ratio always drifts to the
 * furthest target and the furthest entry, because distance mechanically
 * improves the ratio and nothing pushed back. The result is a plan that reads
 * beautifully and gets stopped out six times in seven.
 *
 * **Now: highest historical expectancy**, measured on the instrument's own
 * candles with the same backtest already shown on the card. Expectancy in R —
 * `hitRate × rr − (1 − hitRate)` — is the quantity that actually says whether a
 * geometry has been worth taking, and it prices the trade-off the ratio ignores:
 * a 1:9 that fills 13% of the time (+0.35R) loses to a 1:2 that fills half
 * (+0.5R).
 *
 * Two guards keep this honest:
 *
 *  - A combination is only *ranked* by its backtest once it has
 *    {@link MIN_RESOLVED_FOR_RANKING} resolved samples. Fewer than that and the
 *    hit rate is noise; picking on noise is worse than picking on arithmetic,
 *    so the old ratio rule is used instead and says so.
 *  - Among expectancies that are effectively tied, the higher hit rate wins.
 *    Two plans with the same edge are not the same plan to hold, and the one
 *    that resolves in your favour more often is the one a person can actually
 *    follow.
 */
function chooseGeometry(
  input: TradePlanInput,
  profile: HorizonProfile = DAY_PROFILE,
): { combo: Combo; basis: string; meetsFloor: boolean } | null {
  const { combos, rejected } = viableCombos(input, profile);
  if (combos.length === 0) return null;
  const screen = rejected.length > 0 ? `（已排除：${rejected.join("、")}）` : "";

  // Highest ratio, nearest entry on a tie — the previous rule, kept as the
  // fallback for when there is not enough history to measure anything.
  const byRatio = combos.reduce((best, c) => (c.rr > best.rr ? c : best));

  const candles = input.candles;
  if (!candles || candles.length < 60) {
    return {
      combo: byRatio,
      basis:
        `歷史 K 棒不足以回測各組合，改以風險報酬比最佳者為準（本組 1:${byRatio.rr}）${screen}` +
        `⚠ 統計附加審查缺席（無可回測的歷史）—— 本計畫僅憑分析成立，倉位酌減。`,
      // 附加審查缺席不構成否決 — the operator's architecture: statistics
      // supplement the analysis, and an absent supplement is not a veto.
      // The absence is stated loudly instead of silently standing aside.
      meetsFloor: true,
    };
  }

  for (const c of combos) {
    // 波段 gets a longer clock than 當沖 — see HorizonProfile.horizonBars.
    const best = bestEntryStyle(
      input.direction, c.entry.price, c.sl.price, c.tp.price, candles, profile.horizonBars, input.symbol,
    );
    c.backtest = best.backtest;
    c.entryStyle = best.entryStyle;
  }

  const rankable = combos.filter(
    (c) =>
      c.backtest !== null &&
      c.backtest.resolved >= MIN_RESOLVED_FOR_RANKING &&
      c.backtest.expectancyR !== null,
  );
  if (rankable.length === 0) {
    return {
      combo: byRatio,
      basis:
        `各組合的回測樣本都不足 ${MIN_RESOLVED_FOR_RANKING} 筆，不足以比較，` +
        `改以風險報酬比最佳者為準（本組 1:${byRatio.rr}）${screen}` +
        `⚠ 統計附加審查缺席（樣本不足）—— 本計畫僅憑分析成立，倉位酌減。`,
      // Same rule as above: an absent supplement is stated, never a veto.
      meetsFloor: true,
    };
  }

  // 統計附加審查：veto the combinations the backtest measures as bad
  // (losing money net of costs, or unfollowably low hit rate), then let the
  // best expectancy among the survivors carry the ANALYSIS's decision. When
  // every combination is vetoed, that is the one thing the supplement is for
  // — the wait branch downstream says so. Both legs are measured on the
  // managed walk (scale-out, breakeven, trailing, flip — the monitor's own
  // rules), so what the veto judges is the trade that will actually run.
  const admissible = rankable.filter((c) => meetsProfileFloor(profile, c.backtest!));
  const allVetoed = admissible.length === 0;
  const pool = allVetoed ? rankable : admissible;

  const bestExpectancy = Math.max(...pool.map((c) => c.backtest!.expectancyR!));
  const tied = pool.filter(
    (c) => c.backtest!.expectancyR! >= bestExpectancy - EXPECTANCY_EPSILON,
  );
  // 同分時比賠率結構，不比勝率。
  //
  // This tie-break used to prefer the higher hit rate, on the reasoning that
  // two plans with the same edge are not the same plan to hold and the one
  // that resolves in your favour more often is the one a person can follow.
  // True as far as it goes — and it was quietly buying the exact profile the
  // operator then reported: 「篩選出來的交易容易小獲利或是止損」. A hit rate
  // is purchasable by moving the target in (see breakevenRr above), so among
  // statistically indistinguishable geometries the rule reliably picked the
  // nearest target — a small win when it worked and a full stop when it did
  // not, over and over.
  //
  // Followability is still enforced, in the place it belongs: minHitRate is a
  // veto line, and anything below it never reached this pool. Above that line
  // the better plan is the one whose winners are worth more relative to its
  // losers, which is what survives a losing streak and what the operator
  // actually wants to see on the card.
  const payoffOf = (c: Combo) => c.backtest!.payoffRatio ?? 0;
  const chosen = tied.reduce((best, c) => (payoffOf(c) > payoffOf(best) ? c : best));

  const bt = chosen.backtest!;
  const hitPct = Math.round((bt.hitRate ?? 0) * 100);
  // 賠率結構 — the shape behind the expectancy. Printed because the same
  // +0.3R can be 60%×1.0R or 30%×2.6R, and those are not the same trade to
  // hold; without this line the card could not answer "what does a win here
  // actually look like".
  const shape =
    bt.avgWinR !== null && bt.avgLossR !== null
      ? `賠率結構：平均一勝 +${bt.avgWinR}R、平均一敗 ${bt.avgLossR}R` +
        `（${bt.payoffRatio !== null ? `一勝抵 ${bt.payoffRatio} 敗` : "—"}），` +
        `另有 ${bt.scratches} 次打平。`
      : "";
  const tier = isStrongBacktest(bt)
    ? "評級「強」（期望值 ≥ +0.35R 且勝率 ≥55%）"
    : "評級「合格」（統計未否決；未達「強」標籤的 0.35R／55%）";
  const note =
    (chosen === byRatio
      ? ""
      : `（賠率最高的一組是 1:${byRatio.rr}，但本地回測期望值較低，未採用）`) +
    (chosen.entryStyle === "confirm"
      ? "進場方式：回踩後確認 —— 同一組價位用掛單直接接的實測較差，改為等價格觸及後收回再進。"
      : "");
  const warn = allVetoed
    ? `⚠ 全部組合都被統計否決（${floorText(profile)}）—— 附加審查在此行使它唯一的職權：` +
      `實測明顯不利的交易不放行。`
    : "";
  return {
    combo: chosen,
    basis: allVetoed
      ? `在 ${combos.length} 組真實結構組合中無一通過統計附加審查：本組已是最佳，` +
        `${bt.resolved} 次中 ${bt.wins} 勝（勝率 ${hitPct}%，不含打平），` +
        `每單位風險期望 ${bt.expectancyR}R。${shape}${screen}${warn}`
      : `分析選出的結構組合，統計附加審查未否決（${floorText(profile)}）。` +
        `實測：${bt.resolved} 次中 ${bt.wins} 勝（勝率 ${hitPct}%，不含打平），` +
        `每單位風險期望 ${bt.expectancyR}R，風報比 1:${chosen.rr}，${tier}。${shape}${note}${screen}`,
    meetsFloor: !allVetoed,
  };
}

/**
 * The best geometry available *without* recommending it — 參考價位.
 *
 * When the rules stand aside, the card still shows an entry zone, a stop and a
 * ladder of targets. Those were the raw computed levels: the mid of the entry
 * zone, the nearest protecting structure, the nearest obstacles ahead. Nothing
 * chose among them, so the reference prices were the one part of the card that
 * had not been through any of the work that makes the traded plan trustworthy —
 * no ATR sizing screen, no backtest, no expectancy, no hit rate. They were
 * levels, not an analysis, and they were being read as an analysis.
 *
 * This runs the identical selection the traded plan gets. Same screens, same
 * ranking, same numbers printed. The only difference is what it means: this is
 * "if the rules had let you take something, this is what it would have been",
 * and the card says so.
 */
export interface ReferenceGeometry {
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskReward: number;
  entryReason: string;
  stopReason: string;
  targetReason: string;
  /** How it was chosen — the same sentence the traded plan carries. */
  basis: string;
  backtest: PlanBacktest | null;
  /** False when the statistical veto refused it — tracked anyway, labelled. */
  vetoed: boolean;
  vetoNote: string | null;
}

/**
 * 紙上追蹤一律成立 —— the paper tier is not a second gate.
 *
 * It used to be withheld whenever the veto fired, and the live monitor then
 * reported 「觀望且沒有可追蹤的參考價位」 on 8 of 11 symbols: the learning
 * loop had no input, the review page's paper bucket stayed empty, and the
 * question the paper tier exists to answer — *is the gate costing money?* —
 * became structurally unanswerable, because the gate also decided what got
 * measured. A paper position costs nothing, alerts nobody and risks no
 * money; the only thing it can do is produce evidence.
 *
 * So the best available geometry is always returned, carrying the veto's
 * own verdict. Renderers show a vetoed reference differently and the
 * journal marks its rows 紙上追蹤 — nobody is told to take it. What changes
 * is that in a month there is a measured answer instead of an empty table.
 */
export function selectReferenceGeometry(input: TradePlanInput): ReferenceGeometry | null {
  const picked = chooseGeometry(input, REFERENCE_PROFILE);
  if (!picked) return null;
  const { entry, sl, tp, rr, backtest } = picked.combo;
  return {
    entry: round(entry.price),
    stopLoss: round(sl.price),
    takeProfit: round(tp.price),
    riskReward: rr,
    entryReason: entry.label,
    stopReason: sl.label,
    targetReason: tp.label,
    basis: picked.basis,
    backtest,
    vetoed: !picked.meetsFloor,
    vetoNote: picked.meetsFloor
      ? null
      : backtest
        ? `實測期望值 ${backtest.expectancyR ?? "未知"}R、勝率 ${
            backtest.hitRate === null ? "未知" : `${Math.round(backtest.hitRate * 100)}%`
          }（不含打平）觸及否決線；仍以紙上追蹤累積證據，未建議進場`
        : "樣本不足以驗證；仍以紙上追蹤累積證據，未建議進場",
  };
}

/**
 * The same analysis at the larger horizon — 波段, offered beside 當沖.
 *
 * Runs the identical screens and ranking with SWING_PROFILE: targets out to
 * 5×ATR under the same RR-aware floor. Deliberately *not* a second monitored
 * trade — one position at a time is the standing rule — so it ships as levels
 * with their own backtest numbers, for the reader who holds longer than a
 * session. The caller gates it on the larger timeframe actually agreeing with
 * the direction; a swing against the D1 trend is a countertrend hold, which
 * is the trade this system does not make.
 */
export function selectSwingVariant(input: TradePlanInput): SwingVariant | null {
  const picked = chooseGeometry(input, SWING_PROFILE);
  if (!picked || !picked.meetsFloor) return null;
  const { entry, sl, tp, rr, backtest } = picked.combo;
  return {
    entry: round(entry.price),
    stop_loss: round(sl.price),
    take_profit: round(tp.price),
    risk_reward: rr,
    hit_rate: backtest?.hitRate ?? null,
    summary: `${picked.basis}`,
  };
}

/** Deterministic choice used when the AI is unavailable or returns anything invalid. */
function fallbackPlan(input: TradePlanInput, why: string | null): TradePlan {
  if (input.gradeForcesWait) {
    return waitPlan(
      `評等為 no-trade（方向分 ${input.bias_score}、結構分 ${input.entry_structure_score}、總分 ${input.total_score}），依硬性規則不進場。`,
      "等待評等回到 C 以上，或等價格回測到有效結構再重新評估。",
      "fallback",
      why,
    );
  }

  const dayProfile = regimeAdjustedProfile(
    effectiveDayProfile(input.hitRateShortfall),
    input.regimeMaxTargetAtr,
  );
  const picked = chooseGeometry(input, dayProfile);
  if (!picked) {
    // Either there were no candidates at all, or every combination lost on
    // geometry. decideStance already refuses the second case before the AI is
    // called, so reaching here means the lists themselves were empty.
    return waitPlan(
      input.entryCandidates.length === 0 ||
        input.slCandidates.length === 0 ||
        input.tpCandidates.length === 0
        ? "缺少可用的進場、停損或停利結構，無法組成計畫。"
        : `現有結構的任何組合風險報酬比都低於 1:${MIN_RISK_REWARD}，賠率不划算，建議觀望。`,
      "等待價格接近有效的支撐／壓力結構，或等更遠的停利結構出現。",
      "fallback",
      why,
    );
  }

  // 統計否決 — the supplement's one legitimate power: every available
  // combination measured as losing money or unfollowably low on this
  // instrument's own history. The analysis wanted the trade; the measured
  // record disqualified every way of expressing it, and that is worth a
  // wait. When the realized-results calibration is active the expectancy
  // quoted is the calibrated one — the number that actually failed.
  if (!picked.meetsFloor) {
    const bt = picked.combo.backtest;
    const hit = bt?.hitRate;
    const s = dayProfile.hitRateShortfall ?? 0;
    const cal = bt && s > 0 ? calibratedExpectancy(bt, s) : null;
    const exp = cal ?? bt?.expectancyR;
    const bumped =
      cal !== null && bt?.expectancyR != null
        ? `（實績校準後：回測 ${bt.expectancyR >= 0 ? "+" : ""}${bt.expectancyR}R，扣 ${Math.round(s * 100)} 點勝率後 ${cal >= 0 ? "+" : ""}${cal}R）`
        : "";
    return waitPlan(
      `統計否決：最佳組合${
        hit != null
          ? `實測勝率 ${Math.round(hit * 100)}%（不含打平）、期望值 ${exp != null ? `${exp >= 0 ? "+" : ""}${exp}R` : "未知"}`
          : "無法驗證"
      }，觸及${dayProfile.label}否決線${bumped}（${floorText(dayProfile)}）` +
        ` —— 分析支持這筆交易，但每一種價位表達在歷史上都實測不利，附加審查不放行。${picked.basis}`,
      `等待未被統計否決的組合出現（${floorText(dayProfile)}），且風報比 ≥1:${MIN_RISK_REWARD}。`,
      "fallback",
      why,
    );
  }

  const { entry, sl, tp, rr } = picked.combo;
  return {
    stance: "enter",
    entry: round(entry.price),
    stop_loss: round(sl.price),
    take_profit: round(tp.price),
    entry_style: picked.combo.entryStyle ?? "limit",
    entry_reason: entry.label,
    stop_loss_reason: sl.label,
    take_profit_reason: tp.label,
    risk_reward: rr,
    confidence: input.grade === "A+" || input.grade === "A" ? "medium" : "low",
    summary: `${why ?? "未使用 AI 判斷"}。${picked.basis}。`,
    add_ons: [],
    wait_for: null,
    decided_by: "fallback",
    fallback_reason: why,
  };
}

/**
 * Everything the model needs to pick levels, and nothing else.
 *
 * Rewritten after `stance` became deterministic. The old version spent a third
 * of its length arguing the case for standing aside — instructions for a
 * decision the model is no longer asked to make and has no field to answer in.
 * Dead prompt is not free: it is tokens on every call, on a free tier measured
 * in tokens per day.
 *
 * The trims are all "does this change which index gets picked":
 *  - bias items capped to the 8 heaviest; a weight-0 factor cannot tip a choice
 *  - the narrative truncated — it is prose *about* the factors already listed
 *  - gaps reduced to a count; which source failed doesn't change level choice,
 *    it changes confidence, and that is computed elsewhere
 *  - candidate lists capped at 6, which is more structures than any of these
 *    instruments produces near price anyway
 */
function buildPrompt(input: TradePlanInput): string {
  const list = (items: Candidate[]) =>
    items
      .slice(0, MAX_CANDIDATES)
      .map((c, i) => `  [${i}] ${c.price} — ${c.label}`)
      .join("\n");

  const heaviest = [...input.bias_items]
    .filter((b) => b.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_BIAS_ITEMS);

  return (
    `你是交易計畫決策助手。以下是 ${input.symbol} 的分析結果，訊號方向為 ${input.direction === "long" ? "做多" : "做空"}。\n` +
    `是否進場已由計分規則決定為「進場」，你的工作只是從清單中挑出最合適的三個價位並說明理由。\n\n` +
    `評等：${input.grade}（方向分 ${input.bias_score}、結構分 ${input.entry_structure_score}、總分 ${input.total_score}）\n\n` +
    `分析摘要：\n${input.narrative.slice(0, MAX_NARRATIVE_CHARS)}\n\n` +
    `主要因子（依權重前 ${MAX_BIAS_ITEMS}）：\n` +
    (heaviest.length > 0
      ? heaviest
          .map((b) => `  - [${b.dimension}/${b.direction}/權重${b.weight}] ${b.factor}`)
          .join("\n")
      : "  （無）") +
    (input.knownGaps.length > 0
      ? `\n\n注意：本次有 ${input.knownGaps.length} 項資料缺口，部分面向資訊不完整。`
      : "") +
    `\n\n可選的進場點：\n${list(input.entryCandidates)}\n` +
    `\n可選的停損點：\n${list(input.slCandidates)}\n` +
    `\n可選的停利點：\n${list(input.tpCandidates)}\n\n` +
    `嚴格規則：\n` +
    `1. 你只能從上面清單中「選編號」，絕對不可以自己提出任何新的價格數字。\n` +
    `2. 只准根據以上提供的資料推論，不准補充未提供的事實。`
  );
}

interface AiResponse {
  entry_index?: number;
  sl_index?: number;
  tp_index?: number;
  entry_reason?: string;
  sl_reason?: string;
  tp_reason?: string;
  summary?: string;
}

/**
 * Shape only — the index *values* are validated against the real candidate
 * lists in buildTradePlan, since the schema has no view of how many candidates
 * were offered. That check is what stops a model from naming a price we never
 * computed, so it must not be relaxed into this schema.
 */
const PLAN_SCHEMA = jsonSchema<AiResponse>(
  "trade-plan",
  `輸出嚴格的 JSON（不要 markdown code fence、不要其他文字）：\n` +
    `{"entry_index": number, "sl_index": number, "tp_index": number, ` +
    `"entry_reason": string, "sl_reason": string, "tp_reason": string, ` +
    `"summary": string}\n` +
    `三個 reason 各用一句繁體中文說明為何選這個點，wait_for 填空字串。\n` +
    `summary 一律用繁體中文 80 字內總結你的判斷邏輯與主要風險。`,
  // Validated on the indices, not on a stance field — this schema is only
  // reached once the rules have already decided to enter, so "should we trade"
  // is not a question the model is asked and not a field it can answer.
  (v) => (typeof v.entry_index === "number" ? (v as AiResponse) : null),
);

function validIndex(value: unknown, list: Candidate[]): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < list.length;
}

/**
 * Asks the AI to decide 進場 vs 觀望, and when entering, to pick the best
 * entry/SL/TP *by index* from candidates derived entirely from real structure.
 * Any invalid or out-of-range index — i.e. any attempt to answer with a price
 * we didn't offer — falls back to the deterministic plan rather than trusting
 * the model with a raw number.
 *
 * That guarantee is provider-independent by construction: the model never sees
 * a field where a price would be accepted, so swapping Gemini for Groq or
 * anything else cannot widen what it is able to say.
 */
export async function buildTradePlan(input: TradePlanInput, gaps: string[]): Promise<TradePlan> {
  // 進場與否是計分規則的決定，不是 AI 的。
  const verdict = decideStance(input);
  if (verdict.stance === "wait") {
    // No AI call at all on this path. It has nothing left to decide, and a
    // scan that stands aside shouldn't spend quota to be told so.
    return waitPlan(verdict.summary, verdict.waitFor, "fallback");
  }

  // Captured so the card can say *why* the AI was skipped. "未設定金鑰、額度
  // 用盡或呼叫失敗" is three guesses in one sentence, and it led with the one
  // that blamed the reader for a setting they had got right.
  let unavailable: AiUnavailable | null = null;
  const result = await completeAI(buildPrompt(input), PLAN_SCHEMA, gaps, {
    cacheKey: input.aiCacheKey,
    budgetMs: input.aiBudgetMs,
    maxTokens: 900,
    onUnavailable: (why) => {
      unavailable = why;
    },
  });
  if (!result) {
    const why = (unavailable as AiUnavailable | null)?.message ?? "AI 未回應，改用預設規則";
    gaps.push("交易計畫改用預設規則判斷");
    return fallbackPlan(input, why);
  }
  const parsed = result.value;

  if (
    !validIndex(parsed.entry_index, input.entryCandidates) ||
    !validIndex(parsed.sl_index, input.slCandidates) ||
    !validIndex(parsed.tp_index, input.tpCandidates)
  ) {
    gaps.push("交易計畫 AI 回傳的價位編號無效（可能試圖給出清單外的價格），已改用預設規則");
    return fallbackPlan(input, "AI 回傳的價位編號無效，已改用預設規則");
  }

  const entry = input.entryCandidates[parsed.entry_index];
  const sl = input.slCandidates[parsed.sl_index];
  const tp = input.tpCandidates[parsed.tp_index];
  const rr = riskReward(input.direction, entry.price, sl.price, tp.price);
  if (rr === null) {
    gaps.push("AI 選出的停損／停利方向不合理（停損未在虧損側或停利未在獲利側），已改用預設規則");
    return fallbackPlan(input, "AI 選出的停損／停利方向不合理，已改用預設規則");
  }
  // The same floor the deterministic path applies. It was missing here, so the
  // AI could hand back a trade risking more than it stood to make while the
  // fallback would have refused the identical geometry.
  if (rr < MIN_RISK_REWARD) {
    gaps.push(`AI 選出的組合風險報酬比僅 1:${rr}，低於 1:${MIN_RISK_REWARD} 門檻，已改用預設規則`);
    return fallbackPlan(input, `AI 選出的組合風報比僅 1:${rr}，低於門檻，已改用預設規則`);
  }
  // The same hit-rate floor the deterministic path enforces. Without it the
  // AI's pick was the one door around 未達門檻一律觀望 — the identical
  // geometry the fallback would refuse could walk in wearing "AI 判斷".
  const aiDayProfile = regimeAdjustedProfile(
    effectiveDayProfile(input.hitRateShortfall),
    input.regimeMaxTargetAtr,
  );
  const aiBest =
    input.candles && input.candles.length >= 60
      ? bestEntryStyle(
          input.direction, entry.price, sl.price, tp.price, input.candles,
          aiDayProfile.horizonBars, input.symbol,
        )
      : null;
  const aiBacktest = aiBest?.backtest ?? null;
  const aiHit = aiBacktest?.hitRate ?? null;
  if (
    aiBacktest === null ||
    aiBacktest.resolved < MIN_RESOLVED_FOR_RANKING ||
    !meetsProfileFloor(aiDayProfile, aiBacktest)
  ) {
    gaps.push(
      `AI 選出的組合實測${
        aiHit != null
          ? `勝率 ${Math.round(aiHit * 100)}%、期望值 ${aiBacktest?.expectancyR ?? "?"}R`
          : "無法驗證"
      }，未達門檻（${floorText(aiDayProfile)}），已改用預設規則`,
    );
    return fallbackPlan(input, "AI 選出的組合未達門檻，已改用預設規則");
  }

  // Not taken from the model. `lib/analysis/confidence.ts` computes the number
  // the card actually shows, from the grade, the geometry, the gap count and
  // the local backtest; letting the plan carry a *different*, model-authored
  // word beside it would be two answers to one question.
  //
  // Approximated here from what this function can see — the full computation
  // needs the assembled signal, which does not exist yet at this point.
  const confidence: "high" | "medium" | "low" =
    input.grade === "A+" || input.grade === "A" ? "high" : input.grade === "B" ? "medium" : "low";

  return {
    stance: "enter",
    entry: round(entry.price),
    stop_loss: round(sl.price),
    take_profit: round(tp.price),
    entry_style: aiBest?.entryStyle ?? "limit",
    entry_reason: parsed.entry_reason?.trim() || entry.label,
    stop_loss_reason: parsed.sl_reason?.trim() || sl.label,
    take_profit_reason: parsed.tp_reason?.trim() || tp.label,
    risk_reward: rr,
    confidence,
    summary: parsed.summary?.trim() || "（AI 未提供總結）",
    add_ons: [],
    wait_for: null,
    decided_by: "ai",
  };
}

/** Builds the candidate lists from an already-computed signal's real structures. */
export function collectCandidates(
  signal: Pick<
    TradeSignal,
    "direction" | "entry_zone" | "stop_loss" | "take_profits" | "entry_structures"
  > & { volume_profile?: TradeSignal["volume_profile"] },
  atr: number | null,
): { entryCandidates: Candidate[]; slCandidates: Candidate[]; tpCandidates: Candidate[] } {
  const mid = (signal.entry_zone.low + signal.entry_zone.high) / 2;
  const entryCandidates: Candidate[] = [
    { price: round(mid), label: `現價進場（${signal.entry_zone.reason}）` },
  ];
  // Pullback entries: protecting structures the price could retrace into.
  for (const s of signal.entry_structures) {
    const isPullback =
      signal.direction === "long" ? s.role === "support" && s.price < mid : s.role === "resistance" && s.price > mid;
    if (isPullback && isNearEntry(s, mid, atr)) {
      entryCandidates.push({
        price: round(s.price),
        label: `等回測 ${s.timeframe} ${s.type}（強度 ${s.strength}，距現價 ${s.distance_pct}%）`,
        pullback: true,
      });
    }
  }

  const slCandidates: Candidate[] = [
    {
      price: signal.stop_loss.price,
      label: `${signal.stop_loss.structure}｜${signal.stop_loss.reason}`,
    },
  ];
  // Wider alternatives beyond the same structure, for noisier conditions.
  // Two steps rather than one: the managed backtest already measures every
  // stop against this instrument's own candles, so the cheapest honest way
  // to learn how much buffer a symbol needs is to offer the search the
  // choice and let expectancy pick. A stop swept by routine noise (S3 in
  // the journal) is exactly what the wider candidates exist to test, and
  // they cost nothing in trade volume — a combination is only ever added
  // to the menu, never removed from it.
  if (atr && atr > 0) {
    for (const mult of [0.5, 1.0]) {
      const wider =
        signal.direction === "long"
          ? signal.stop_loss.price - atr * mult
          : signal.stop_loss.price + atr * mult;
      slCandidates.push({
        price: round(wider),
        label: `同結構外再放寬 ${mult}×ATR（較不易被雜訊掃到，風險較大）`,
      });
    }
  }

  const tpCandidates: Candidate[] = signal.take_profits.map((tp) => ({
    price: tp.price,
    label: `${tp.structure}｜${tp.reason}`,
  }));

  // 成交量分布價位 — the auction's own reference prices, offered to the
  // search like any structure: a value-area edge or the POC as a pullback
  // entry, and the POC, the far value edge or an untouched (naked) POC as a
  // target. Nothing is forced: each combination is backtested on this
  // instrument's candles and only chosen if it measures best. Without these
  // the menu was sometimes two combinations, and when both lost the veto
  // stood the trade aside even though the direction was sound.
  const vp = signal.volume_profile;
  if (vp) {
    const long = signal.direction === "long";
    const tol = (atr ?? vp.profile.step) * 0.25;
    const fresh = (list: Candidate[], price: number) => list.every((c) => Math.abs(c.price - price) > tol);
    const entries: Array<{ price: number; label: string }> = [
      { price: long ? vp.profile.val : vp.profile.vah, label: long ? "等回測價值區下緣 VAL（成交量分布）" : "等反彈至價值區上緣 VAH（成交量分布）" },
      { price: vp.profile.poc, label: "等回測控制點 POC（成交量分布）" },
    ];
    for (const e of entries) {
      const pullback = long ? e.price < mid : e.price > mid;
      const near = isNearEntry({ price: e.price, distance_pct: mid > 0 ? ((e.price - mid) / mid) * 100 : Infinity }, mid, atr);
      if (pullback && near && fresh(entryCandidates, e.price)) entryCandidates.push({ price: round(e.price), label: e.label, pullback: true });
    }
    const targets: Array<{ price: number; label: string }> = [
      { price: vp.profile.poc, label: "控制點 POC（成交量分布：價格常回到成交最密集處）" },
      { price: long ? vp.profile.vah : vp.profile.val, label: long ? "價值區上緣 VAH（成交量分布）" : "價值區下緣 VAL（成交量分布）" },
      ...vp.nakedPocs.map((p) => ({ price: p, label: "裸 POC（尚未回測的前段控制點，磁吸位）" })),
    ];
    for (const t of targets) {
      const ahead = long ? t.price > mid : t.price < mid;
      if (ahead && fresh(tpCandidates, t.price)) tpCandidates.push({ price: round(t.price), label: t.label });
    }
  }

  return { entryCandidates, slCandidates, tpCandidates };
}
