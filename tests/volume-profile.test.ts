import { check, report } from "./_harness";
import { buildProfile, NAKED_LOOKBACK_WINDOWS, readProfile, VALUE_AREA_SHARE } from "@/lib/analysis/volume-profile";
import { analyzeTechnical } from "@/lib/analysis/technical";
import { CONDITIONS, buildContext } from "@/lib/analysis/lab-conditions";
import type { Candle } from "@/lib/data-sources/ohlcv";

/** 成交量分布 / Market Profile — the twelve readings from the reference chart. */

let day = 0;
const bar = (lo: number, hi: number, close: number, volume: number | null = 1000): Candle => ({
  time: new Date(Date.UTC(2024, 0, 1 + day++)).toISOString(), open: (lo + hi) / 2, high: hi, low: lo, close, volume,
});

{
  // Most bars trade 100–102, a few reach 110.
  day = 0;
  const bars = [...Array.from({ length: 15 }, () => bar(100, 102, 101)), ...Array.from({ length: 5 }, () => bar(100, 110, 105))];
  const p = buildProfile(bars)!;
  check("the POC is where trade concentrated", p.poc > 100 && p.poc < 102.5, p.poc);
  check("VAL ≤ POC ≤ VAH", p.val <= p.poc && p.poc <= p.vah);
  const total = p.bins.reduce((a, b) => a + b, 0);
  const inside = p.bins.reduce((a, v, i) => { const m = p.low + (i + 0.5) * p.step; return m >= p.val && m <= p.vah ? a + v : a; }, 0);
  check("the value area holds at least 70%", inside / total >= VALUE_AREA_SHARE - 1e-9, inside / total);
  check("with volume on the bars, volume is used", p.source === "volume");
  const tpo = buildProfile(bars.map((b) => ({ ...b, volume: null })))!;
  check("without volume, time at price (TPO) is used", tpo.source === "tpo");
}

function lead(n: number, price: number): Candle[] {
  return Array.from({ length: n }, () => bar(price - 1, price + 1, price));
}
{
  // P: a fast rally from 100 to 120, then twenty days of trade near the top.
  day = 0;
  const rally = Array.from({ length: 4 }, (_, i) => bar(100 + i * 5, 105 + i * 5, 104 + i * 5));
  const top = Array.from({ length: 16 }, () => bar(117, 120, 119));
  const r = readProfile([...lead(25, 100), ...rally, ...top], 20)!;
  check("a rally then acceptance at the top reads P", r.shape === "P", r.shape);
  check("and the POC moved up from the prior window", r.pocMigration === "up", r.pocMigration);
}
{
  // b: a fast drop, then trade near the bottom.
  day = 0;
  const drop = Array.from({ length: 4 }, (_, i) => bar(115 - i * 5, 120 - i * 5, 116 - i * 5));
  const bottom = Array.from({ length: 16 }, () => bar(100, 103, 101));
  const r = readProfile([...lead(25, 120), ...drop, ...bottom], 20)!;
  check("a drop then acceptance at the bottom reads b", r.shape === "b", r.shape);
  check("and the POC moved down", r.pocMigration === "down");
}
{
  // D: a balanced range, heaviest in the middle.
  day = 0;
  const range = Array.from({ length: 20 }, (_, i) => (i % 4 === 0 ? bar(100, 110, 105) : bar(103.5, 106.5, 105)));
  const r = readProfile([...lead(25, 105), ...range], 20)!;
  check("a balanced range reads D", r.shape === "D", r.shape);
  check("a close in the middle is inside value", r.acceptance === "inside");
}
{
  // Tail: a single spike down, the rest well above.
  day = 0;
  const bars = [...Array.from({ length: 19 }, () => bar(108, 112, 110)), bar(100, 112, 111)];
  const r = readProfile([...lead(25, 110), ...bars], 20)!;
  check("thin prints at the low with none at the high are a buying tail", r.tail?.side === "bottom", r.tail);
}
{
  // Poor high: activity piled flat against the top.
  day = 0;
  const bars = [...Array.from({ length: 5 }, () => bar(100, 104, 103)), ...Array.from({ length: 15 }, () => bar(106, 110, 109))];
  const r = readProfile([...lead(25, 102), ...bars], 20)!;
  check("trade stacked at the high is a poor high", r.poor.high);
}
{
  // Double distribution with an LVN between.
  day = 0;
  const bars = [...Array.from({ length: 10 }, () => bar(100, 102, 101)), bar(101, 109, 108), ...Array.from({ length: 9 }, () => bar(108, 110, 109))];
  const r = readProfile([...lead(25, 101), ...bars], 20)!;
  check("two nodes with thin trade between read as a double distribution", r.shape === "double", r.shape);
  check("and the thin price is a low-volume node", r.lvns.length > 0 && r.lvns.every((x) => x > 102 && x < 108), r.lvns);
}
{
  // Naked POC: an earlier window traded far away and price never returned —
  // but only within the lookback.
  day = 0;
  const far = lead(20, 50);
  const recent = Array.from({ length: 20 * (NAKED_LOOKBACK_WINDOWS + 1) }, () => bar(99, 101, 100));
  const r = readProfile([...far, ...recent], 20)!;
  check("a POC beyond the lookback is not reported", !r.nakedPocs.some((x) => x < 60), r.nakedPocs);
  day = 0;
  const r2 = readProfile([...lead(20, 100), ...lead(20, 120), ...lead(20, 140)], 20)!;
  check("an untouched recent POC is a naked POC", r2.nakedPocs.some((x) => Math.abs(x - 120) < 2), r2.nakedPocs);
}

{
  // Integration: the technical analyzer votes with one dedupe key for the auction and one for the tail.
  day = 0;
  const d1 = [...Array.from({ length: 200 }, (_, i) => bar(100 + i * 0.1 - 1, 100 + i * 0.1 + 1, 100 + i * 0.1)), ...Array.from({ length: 20 }, (_, i) => bar(125 + i, 127 + i, 126.8 + i))];
  const tech = analyzeTechnical({ D1: d1 }, d1.at(-1)!.close, 2, []);
  const prof = tech.biasItems.filter((i) => i.rule?.startsWith("prof-"));
  check("the analyzer returns the reading", tech.profile !== null && tech.profile !== undefined);
  check("profile votes are tagged for validation", prof.length > 0 && prof.every((i) => i.dimension === "技術面" && i.weight <= 1), prof.map((i) => i.rule));
  check("shape, acceptance and migration share one dedupe key", prof.filter((i) => i.rule !== "prof-tail").every((i) => i.key === "volume-profile"));

  const fade = tech.biasItems.find((i) => i.rule === "prof-poc-migration-fade");
  const migration = tech.biasItems.find((i) => i.rule === "prof-poc-migration");
  if (migration) {
    check("POC migration ships its reverse reading as a weight-0 candidate",
      fade?.weight === 0 && fade.direction === "neutral" && fade.candidateDirection === (migration.direction === "long" ? "short" : "long"), fade);
  }

  // Lab: the acceptance condition works on TPO alone.
  const noVol = d1.map((c) => ({ ...c, volume: null }));
  const ctx = buildContext(noVol);
  const cond = CONDITIONS.find((c) => c.id === "profile-above-value")!;
  check("the lab's value-acceptance condition needs no volume", cond.test(ctx, noVol.length - 1, "long"));
  check("and is directional", !cond.test(ctx, noVol.length - 1, "short"));
}

report("volume-profile");
