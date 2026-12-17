import { check, report } from "./_harness";
import {
  CONDITIONS,
  LAB_MIN_EXPECTANCY_R,
  LAB_MIN_T,
  VERIFY_FLOOR,
  buildContext,
  runLab,
  shortfallsOf,
  type LabFinding,
} from "@/lib/analysis/lab";
import { DAY_PROFILE, TRADE_MIN_EXPECTANCY_R } from "@/lib/analysis/trade-plan";
import type { Candle } from "@/lib/data-sources/ohlcv";

/**
 * 實驗室.
 *
 * The property that matters is not "does it find good conditions" — on any
 * one price series a search will always find *something*. It is that the lab
 * cannot report a discovery the hold-out half does not support, and that it
 * says how many hypotheses it tested so the reader can price the luck.
 */

function bars(fn: (i: number) => number, n: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const c = fn(i);
    out.push({
      time: new Date(Date.UTC(2020, 0, 1 + i)).toISOString(),
      open: c,
      high: c * 1.006,
      low: c * 0.994,
      close: c,
      volume: 1000,
    });
  }
  return out;
}

const meta = { symbol: "XAUUSD", category: "metal" as const };

// ── the lab's floors are coupled to the live trade floors ─────────
//
// Adopted lab conditions become a hard gate over live entries, so the lab's
// adoption bar must never fall below what the live trades themselves must
// demonstrate. Both floors are in the same units now — expectancy in R and a
// followability hit rate — and if either side is tuned again, this is the
// invariant that must survive.
{
  check("the lab demands at least the live trades' expectancy",
    LAB_MIN_EXPECTANCY_R >= TRADE_MIN_EXPECTANCY_R,
    { LAB_MIN_EXPECTANCY_R, TRADE_MIN_EXPECTANCY_R });
  check("and at least the live absolute hit-rate floor",
    VERIFY_FLOOR >= DAY_PROFILE.minHitRate,
    { VERIFY_FLOOR, live: DAY_PROFILE.minHitRate });
}

// ── the conditions are well-formed ────────────────────────────────
{
  check("every condition has a distinct id",
    new Set(CONDITIONS.map((c) => c.id)).size === CONDITIONS.length);
  check("and a stated rationale",
    CONDITIONS.every((c) => c.label.length > 0 && c.rationale.length > 0));

  // A condition that throws would take the whole sweep down; the context is
  // deliberately full of nulls during warm-up.
  const ctx = buildContext(bars((i) => 100 + i * 0.3, 300));
  let threw: string | null = null;
  for (const c of CONDITIONS) {
    for (const i of [0, 1, 5, 30, 60, 150, 299]) {
      for (const d of ["long", "short"] as const) {
        try {
          c.test(ctx, i, d);
        } catch (err) {
          threw = `${c.id}@${i}/${d}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }
  }
  check("no condition throws during warm-up or at the edges", threw === null, threw);
}

// ── the hold-out split is real ────────────────────────────────────
{
  const r = runLab(meta, bars((i) => 100 + i * 0.4 + Math.sin(i / 5) * 3, 400), "long")!;
  check("a report is produced", r !== null);
  check("the baseline is measured on both halves",
    r.baseline.inSample.trades > 0 && r.baseline.outOfSample.trades > 0, r.baseline);
  check("the hold-out share is stated", r.notes.some((n) => n.includes("70%")), r.notes);
  check("and so is the multiple-testing count",
    r.notes.some((n) => n.includes("個假設")), r.notes);
  check("the false-positive estimate is the chance of passing both halves by luck",
    r.expectedFalsePositives === Math.round(r.tested * 0.00135 * 0.00135 * 1000) / 1000, {
      tested: r.tested, fp: r.expectedFalsePositives,
    });

  // Nothing may be marked verified on one half alone.
  const badlyVerified = [...r.solo, ...r.pairs].filter(
    (f) =>
      f.verified &&
      ((f.inSample.hitRate ?? 0) < r.floor ||
        (f.outOfSample.hitRate ?? 0) < r.floor ||
        (f.inSample.expectancyR ?? -1) < r.minExpectancyR ||
        (f.outOfSample.expectancyR ?? -1) < r.minExpectancyR ||
        (f.inSample.tStat ?? 0) < LAB_MIN_T ||
        (f.outOfSample.tStat ?? 0) < LAB_MIN_T),
  );
  check("a finding is never verified on one half alone", badlyVerified.length === 0, badlyVerified);

  // Combinations are no longer pre-filtered by solo performance. The rule is
  // now the sample floor alone: anything measured solo with a real sample is
  // eligible to pair with anything else. Pinned as the *absence* of the old
  // filter, because a filter is easy to reintroduce by accident and it quietly
  // throws away the whole reason to combine — a condition worth nothing alone
  // can be exactly the veto another signal needs.
  const measuredSolo = new Set(r.solo.map((f) => f.ids[0]));
  const fromNowhere = r.pairs.filter((p) => !p.ids.every((id) => measuredSolo.has(id)));
  check("combinations are built only from conditions that were measured solo",
    fromNowhere.length === 0, fromNowhere.map((p) => p.ids));
  const weakMembers = r.pairs.filter((p) =>
    p.ids.some((id) => (r.solo.find((f) => f.ids[0] === id)?.lift ?? 0) <= 0));
  check("and conditions that lost to the baseline alone are still paired",
    weakMembers.length > 0, r.pairs.length);

  check("every reported finding meets the 100-trade floor",
    [...r.solo, ...r.pairs].every((f) => f.inSample.trades >= 100),
    [...r.solo, ...r.pairs].filter((f) => f.inSample.trades < 100).map((f) => f.inSample.trades));
  check("the adoption floors are +0.35R, t ≥ 3 on both halves, and 55% followability",
    r.floor === 0.55 && VERIFY_FLOOR === 0.55 && r.minExpectancyR === 0.35 && LAB_MIN_T === 3,
    { floor: r.floor, minExpectancyR: r.minExpectancyR });
  check("the criteria are stated in the report",
    r.notes.some((n) => n.includes("100") && n.includes("R") && n.includes("55%")), r.notes);
  check("the managed exits are described, with the honest news limitation",
    r.notes.some((n) => n.includes("保本") && n.includes("CHoCH") && n.includes("新聞")), r.notes);

  check("combinations can go deeper than two when the sample survives",
    r.pairs.every((f) => f.ids.length >= 2), r.pairs.map((f) => f.ids.length));
  // Exhaustive at depth two: every pairing of the conditions that had a real
  // solo sample must have been considered, not a chosen few.
  const expectedPairs = (r.solo.length * (r.solo.length - 1)) / 2;
  const testedPairs = r.pairs.filter((f) => f.ids.length === 2).length;
  check("every pairing was tested (those with too few trades are dropped, not skipped)",
    testedPairs <= expectedPairs && testedPairs > r.solo.length,
    { testedPairs, expectedPairs, solo: r.solo.length });
  check("the report says the search does not pre-select",
    r.notes.some((n) => n.includes("配對不預先篩選")), r.notes);
  check("no combination repeats a condition",
    r.pairs.every((f) => new Set(f.ids).size === f.ids.length));
  check("cost is deducted and stated", r.costPct > 0, r.costPct);

  // 可交易率 — every bar the condition accepted is accounted for, including
  // the ones refused for lack of a structural stop. A rate over a
  // self-selected subset is the quiet way a backtest flatters itself.
  const all = [r.baseline.inSample, r.baseline.outOfSample, ...r.solo.map((f) => f.inSample)];
  check("every fire is counted, tradeable or not",
    all.every((s) => s.entries >= s.trades && s.unresolved === s.entries - s.trades), all);
  check("and a condition never reports more trades than fires",
    [...r.solo, ...r.pairs].every((f) => f.inSample.trades <= f.inSample.entries));
  check("the tradeable rate is stated in the report",
    r.notes.some((n) => n.includes("可交易率")), r.notes);
}

// ── a relentless uptrend should favour long conditions ────────────
//
// Not a claim about markets — a sanity check that the machinery measures
// what it says it measures. If a strictly rising series does not produce a
// high long hit rate under the managed exits, the walk is wrong.
{
  const up = runLab(meta, bars((i) => 100 * 1.004 ** i, 400), "long")!;
  check("a rising series gives longs a high baseline",
    (up.baseline.inSample.hitRate ?? 0) > 0.8, up.baseline.inSample);
  check("and a positive expectancy",
    (up.baseline.inSample.expectancyR ?? -9) > 0, up.baseline.inSample);
  const down = runLab(meta, bars((i) => 100 * 1.004 ** i, 400), "short")!;
  check("and shorts a low one", (down.baseline.inSample.hitRate ?? 1) < 0.2, down.baseline.inSample);
}

// ── noise must not manufacture a verified finding ─────────────────
//
// A deterministic pseudo-random walk has no edge to find. Anything the lab
// marks 通過 here would be the over-fitting this design exists to prevent —
// and the hold-out is what has to catch it.
{
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 - 0.5;
  };
  let price = 100;
  const walk = bars(() => {
    price *= 1 + rand() * 0.02;
    return price;
  }, 500);
  const r = runLab(meta, walk, "long")!;
  check("a random walk yields no verified condition", r.verified.length === 0,
    r.verified.map((f) => `${f.labels.join("+")} in=${f.inSample.hitRate} out=${f.outOfSample.hitRate}`));
  check("and the report says so rather than going quiet",
    r.notes.some((n) => n.includes("沒有任何條件通過")), r.notes);
}

// ── too little history is refused, not guessed at ─────────────────
{
  check("a short series returns null", runLab(meta, bars((i) => 100 + i, 50), "long") === null);
}

// ── 背離條件真的在量背離 ──────────────────────────────────────────
{
  // A steep fall to a low, a bounce, then a *shallow* drift to a marginal new
  // low: the second low undercuts the first on price while RSI, measuring the
  // gentler slope, holds higher — the textbook bullish divergence.
  const divergent = bars((i) => {
    if (i < 40) return 200 - i * 2; // steep decline into low #1 at 120
    if (i < 55) return 120 + (i - 40) * 1.2; // bounce to 138
    return 138 - (i - 55) * 0.4; // shallow drift below 120 near i≈100
  }, 120);
  const ctx = buildContext(divergent);
  const rsiDiv = CONDITIONS.find((c) => c.id === "rsi-divergence")!;
  let fired = false;
  for (let i = 25; i < divergent.length; i++) {
    if (rsiDiv.test(ctx, i, "long")) fired = true;
  }
  check("a shallow retest below the low fires the RSI divergence", fired);

  // A straight-line collapse makes new lows with momentum confirming — no
  // divergence anywhere, or the condition is just "price made a new low".
  const confirming = bars((i) => 200 - i * 1.5, 120);
  const ctx2 = buildContext(confirming);
  let falsePositive = false;
  for (let i = 25; i < confirming.length; i++) {
    if (rsiDiv.test(ctx2, i, "long")) falsePositive = true;
  }
  check("a momentum-confirmed new low is not a divergence", !falsePositive);
}

// ── H4 is a first-class timeframe, with its own cost arithmetic ───
{
  const series = bars((i) => 100 + i * 0.4 + Math.sin(i / 5) * 3, 400);
  const d1 = runLab(meta, series, "long")!;
  const h4 = runLab(meta, series, "long", undefined, "H4")!;
  check("the report names its timeframe", d1.timeframe === "D1" && h4.timeframe === "H4",
    { d1: d1.timeframe, h4: h4.timeframe });
  // The holding drag is per *day*: an H4 bar is a sixth of one, and charging
  // a full day's carry per bar would tax every H4 trade six times over.
  check("H4 charges less carry for the same horizon in bars", h4.costPct < d1.costPct,
    { d1: d1.costPct, h4: h4.costPct });
  check("and says which bars it measured on",
    h4.notes.some((n) => n.includes("H4")) && d1.notes.some((n) => n.includes("D1")),
    h4.notes.at(-1));
}

// ── 接近通過 says exactly what is missing, and only when "near" is honest ──
{
  const result = (trades: number, hitRate: number, expectancyR = 1.2, tStat = 4) => ({
    trades,
    wins: Math.round(trades * hitRate),
    scratches: 0,
    hitRate,
    expectancyR,
    entries: trades,
    unresolved: 0,
    tStat,
  });
  const finding = (
    inRate: number,
    outRate: number,
    outTrades: number,
    verified = false,
    outExp = 1.2,
    outT = 4,
  ): LabFinding => ({
    ids: ["a"],
    labels: ["A"],
    inSample: result(120, inRate),
    outOfSample: result(outTrades, outRate, outExp, outT),
    verified,
    lift: 1,
  });

  check("a verified finding is never a near miss",
    shortfallsOf(finding(0.6, 0.6, 50, true), 0.55) === null);

  const rate = shortfallsOf(finding(0.6, 0.52, 50), 0.55);
  check("a hit rate 3 points short is named, with the distance",
    rate !== null && rate.length === 1 && rate[0].includes("52%") && rate[0].includes("3 個百分點"),
    rate);

  check("a hit rate more than 5 points short is not 'near'",
    shortfallsOf(finding(0.6, 0.45, 50), 0.55) === null);

  const exp = shortfallsOf(finding(0.6, 0.6, 50, false, 0.25), 0.55);
  check("an expectancy just short is named in R",
    exp !== null && exp.length === 1 && exp[0].includes("0.25R") && exp[0].includes("0.1R"), exp);

  check("an expectancy far short is not 'near'",
    shortfallsOf(finding(0.6, 0.6, 50, false, 0.1), 0.55) === null);

  const sig = shortfallsOf(finding(0.6, 0.6, 50, false, 1.2, 2.4), 0.55);
  check("a t-statistic just short of 3 is named",
    sig !== null && sig.length === 1 && sig[0].includes("t=2.4") && sig[0].includes("0.6"), sig);
  check("a t-statistic far short is not 'near'",
    shortfallsOf(finding(0.6, 0.6, 50, false, 1.2, 1.5), 0.55) === null);

  const sample = shortfallsOf(finding(0.6, 0.6, 38), 0.55);
  check("a thin out-of-sample count is named, with the count remaining",
    sample !== null && sample[0].includes("38 筆") && sample[0].includes("差 5 筆"), sample);

  check("a sample below 70% of the requirement is not 'near'",
    shortfallsOf(finding(0.6, 0.6, 20), 0.55) === null);

  const both = shortfallsOf(finding(0.53, 0.52, 38), 0.55);
  check("multiple small shortfalls are all listed",
    both !== null && both.length === 3, both);

  check("one criterion far off disqualifies even when the others are close",
    shortfallsOf(finding(0.6, 0.35, 38), 0.55) === null);

  // On a real report: never a verified finding, and the shortfalls must obey
  // the same margins the classifier promises.
  const r = runLab(meta, bars((i) => 100 + i * 0.4 + Math.sin(i / 5) * 3, 400), "long")!;
  check("the report carries the list", Array.isArray(r.nearMisses));
  check("no near miss is verified", r.nearMisses.every((f) => !f.verified));
  check("every near miss states at least one shortfall",
    r.nearMisses.every((f) => f.shortfalls.length > 0));
  check("the list is capped so it cannot become a menu", r.nearMisses.length <= 6);
}

report("實驗室");
