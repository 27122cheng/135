import { check, report } from "./_harness";
import { technicalRuleEvents, weeklyFromDaily, WINDOW, TECH_RULES } from "@/lib/analysis/technical-replay";
import { analyzeTechnical } from "@/lib/analysis/technical";
import { atr } from "@/lib/analysis/indicators";
import type { Candle } from "@/lib/data-sources/ohlcv";

/** 技術面投票的歷史重播 — the live analyzer on each window, nothing re-implemented. */

function series(n: number): Candle[] {
  // A wave on a rising drift: swings exist, EMAs stack, MACD flips.
  return Array.from({ length: n }, (_, i) => {
    const p = 100 + i * 0.08 + 6 * Math.sin(i / 9);
    return { time: new Date(Date.UTC(2015, 0, 5 + i)).toISOString(), open: p - 0.3, high: p + 0.8, low: p - 0.8, close: p, volume: 1000 };
  });
}

{
  const d1 = series(30);
  const w = weeklyFromDaily(d1);
  check("daily bars fold into Monday-start weeks", w.length >= 4 && w.length <= 6 && new Date(w[1].time).getUTCDay() === 1, w.map((c) => c.time.slice(0, 10)));
  check("a week's high is the max of its days", w[1].high === Math.max(...d1.filter((c) => c.time >= w[1].time && c.time < w[2].time).map((c) => c.high)));
}
{
  const d1 = series(WINDOW + 300);
  const ev = technicalRuleEvents(d1);
  check("every tagged rule has a series", TECH_RULES.every((r) => Array.isArray(ev[r])));
  check("the trending wave fires the structure and MACD rules", ev["tech-structure"].length > 0 && ev["tech-macd"].length > 0, Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, v.length])));

  // Parity: the last replayed window is exactly what the live analyzer votes on that window.
  const lastIdx = WINDOW + Math.floor((d1.length - 1 - WINDOW) / 5) * 5;
  const slice = d1.slice(lastIdx - WINDOW, lastIdx + 1);
  const live = analyzeTechnical({ D1: slice, W1: weeklyFromDaily(slice).slice(0, -1) }, slice.at(-1)!.close, atr(slice, 14), []);
  const liveMacd = live.biasItems.find((i) => i.rule === "tech-macd");
  const replayMacd = ev["tech-macd"].find((e) => e.time === slice.at(-1)!.time);
  check("the replay's MACD firing at a bar equals the live vote at that bar", !!liveMacd && liveMacd.weight > 0 ? replayMacd?.direction === liveMacd.direction : replayMacd === undefined, [liveMacd?.direction, replayMacd]);
  check("too short a history replays nothing", Object.values(technicalRuleEvents(series(WINDOW))).every((v) => v.length === 0));
}

report("technical-replay");
