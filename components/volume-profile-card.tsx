"use client";

import type { TradeSignal } from "@/types/signal";

/**
 * 成交量分布 — the D1 20-bar profile drawn sideways like the reference
 * charts: bars per price, POC highlighted, value area shaded, the last close
 * marked, the readings beside it. Volume where the feed has it, TPO (time)
 * where it does not, and the card says which.
 */
export function VolumeProfileCard({ signal }: { signal: TradeSignal }) {
  const r = signal.volume_profile ?? null;
  if (!r) return null;
  const p = r.profile;
  const n = p.bins.length;
  const peak = Math.max(...p.bins) || 1;
  const W = 150;
  const rowH = 6;
  const H = n * rowH;
  const y = (price: number) => H - ((price - p.low) / (p.high - p.low)) * H;
  const fmt = (v: number) => (Math.abs(v) < 10 ? v.toFixed(4) : v.toFixed(2));
  const inVa = (i: number) => {
    const midPrice = p.low + (i + 0.5) * p.step;
    return midPrice >= p.val && midPrice <= p.vah;
  };
  const pocIdx = p.bins.indexOf(Math.max(...p.bins));
  return (
    <div className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3">
        <p className="text-xs font-medium text-neutral-200">成交量分布（Market Profile）</p>
        <p className="text-[10px] text-neutral-500">D1 近 {p.bars} 根・{p.source === "volume" ? "成交量" : "TPO（時間，無集中成交量）"}</p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row">
        <svg viewBox={`0 0 ${W + 50} ${H + 8}`} className="w-full max-w-[280px] shrink-0 sm:w-48" role="img" aria-label="成交量分布圖">
          {p.bins.map((v, i) => {
            const top = H - (i + 1) * rowH + 4;
            const w = (v / peak) * W;
            return (
              <rect
                key={i}
                x={0}
                y={top}
                width={Math.max(1, w)}
                height={rowH - 1}
                fill={i === pocIdx ? "#a78bfa" : inVa(i) ? "#6d5fa8" : "#3f3f46"}
                rx={1}
              />
            );
          })}
          {[{ v: p.vah, c: "#a1a1aa", t: "VAH" }, { v: p.val, c: "#a1a1aa", t: "VAL" }, { v: p.poc, c: "#c4b5fd", t: "POC" }].map((l) => (
            <g key={l.t}>
              <line x1={0} x2={W} y1={y(l.v) + 4} y2={y(l.v) + 4} stroke={l.c} strokeWidth={0.6} strokeDasharray="2 2" />
              <text x={W + 3} y={y(l.v) + 7} fontSize={7} fill={l.c}>{l.t}</text>
            </g>
          ))}
          <circle cx={W - 4} cy={Math.min(H + 4, Math.max(4, y(r.lastClose) + 4))} r={3} fill="#f5f5f5" />
          <text x={W + 3} y={Math.min(H + 7, Math.max(7, y(r.lastClose) + 7))} fontSize={7} fill="#f5f5f5">現價</text>
        </svg>
        <ul className="flex min-w-0 flex-col gap-0.5 text-[11px] leading-relaxed text-neutral-400">
          {r.lines.map((l) => (
            <li key={l} className={/上方（|上移|買方尾部|P 形|收在高位/.test(l) ? "text-emerald-300" : /下方（|下移|賣方尾部|b 形|收在低位/.test(l) ? "text-red-300" : undefined}>
              {l}
            </li>
          ))}
          <li className="text-[10px] text-neutral-600">
            POC {fmt(p.poc)}・VA {fmt(p.val)}–{fmt(p.vah)}・區間 {fmt(p.low)}–{fmt(p.high)}；各讀法每週逐商品回測，無效的在該商品不投票
          </li>
        </ul>
      </div>
    </div>
  );
}
