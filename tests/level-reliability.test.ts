import { check, report } from "./_harness";
import { levelReliability, MIN_TOUCHES } from "@/lib/analysis/level-reliability";
import { cotIndex } from "@/lib/analysis/positioning";
import type { Candle } from "@/lib/data-sources/ohlcv";

/** 支撐可靠度與 COT 指數 — measured, not asserted. */

function bar(o: number, h: number, l: number, c: number, i: number): Candle {
  return { time: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), open: o, high: h, low: l, close: c, volume: 1000 };
}
// Price oscillates around 100: each visit to 95 is followed by a bounce (held) or a break.
function visits(outcomes: Array<"held" | "broke">): Candle[] {
  const out: Candle[] = [];
  let i = 0;
  for (const o of outcomes) {
    out.push(bar(100, 101, 99, 100, i++), bar(100, 100.5, 98, 99, i++));
    out.push(bar(99, 99.5, 94.9, 95.5, i++)); // the touch: low at the level, close just above it
    if (o === "held") {
      out.push(bar(95.5, 97.5, 95.2, 97, i++), bar(97, 99, 96.5, 98.5, i++));
    } else {
      out.push(bar(95.5, 95.8, 92, 92.5, i++), bar(92.5, 93, 91, 91.5, i++));
    }
    out.push(bar(98, 100, 97, 99.5, i++), bar(99.5, 101, 99, 100, i++));
  }
  out.push(bar(100, 101, 99, 100, i++), bar(100, 101, 99, 100, i++), bar(100, 101, 99, 100, i++));
  return out;
}

{
  const r = levelReliability(visits(["held", "held", "broke", "held"]), 95, "support", 2);
  check("every visit is counted once", r.touches === 4, r);
  check("holds and breaks are told apart", r.held === 3 && r.broke === 1, r);
  check("the rate is held over decided", r.rate === 75, r.rate);
}
{
  const r = levelReliability(visits(["broke", "broke"]), 95, "support", 2);
  check("two visits are not enough for a rate", r.touches === 2 && r.rate === null, r);
  check("the floor is the exported constant", MIN_TOUCHES === 3);
}
{
  // Resistance: mirror.
  const mirrored = visits(["held", "broke", "held"]).map((c) => ({ ...c, open: 200 - c.open, close: 200 - c.close, high: 200 - c.low, low: 200 - c.high }));
  const r = levelReliability(mirrored, 105, "resistance", 2);
  check("resistance is scored the same way", r.touches === 3 && r.held === 2 && r.broke === 1, r);
}
check("no ATR means no verdict", levelReliability(visits(["held"]), 95, "support", null).touches === 0);

{
  check("COT index: the max is 100", cotIndex([1, 5, 10], 10) === 100);
  check("the min is 0", cotIndex([1, 5, 10], 1) === 0);
  check("the middle is proportional", cotIndex([0, 100], 25) === 25);
  check("a flat window has no index", cotIndex([5, 5, 5], 5) === null);
}

report("level-reliability");
