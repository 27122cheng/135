"use client";

import type { TradeSignal } from "@/types/signal";

/**
 * 大戶動向・財報・盤面 — three short columns. Who holds and who is moving
 * (CFTC), what the earnings calendar says, and US market internals. The
 * votes behind these lines are in the factor list; this is the reading.
 */
export function MarketDepthCard({ signal }: { signal: TradeSignal }) {
  const d = signal.market_depth ?? null;
  if (!d) return null;
  const cols: Array<{ title: string; sub?: string; lines: string[] }> = [];
  if (d.bigPlayers) {
    cols.push({
      title: "大戶動向",
      sub: `${d.bigPlayers.report === "TFF" ? "CFTC 金融期貨分類" : d.bigPlayers.report === "Disaggregated" ? "CFTC 商品分類" : "CFTC 傳統報告"}${d.bigPlayers.asOf ? `・${d.bigPlayers.asOf}` : ""}`,
      lines: d.bigPlayers.lines,
    });
  }
  if (d.earnings.length > 0) cols.push({ title: "財報", sub: "Nasdaq 財報日曆", lines: d.earnings });
  if (d.internals.length > 0) cols.push({ title: "盤面內部", sub: "廣度・VIX 期限・信用利差", lines: d.internals });
  if (cols.length === 0) return null;
  const tone = (l: string) =>
    /擁擠|極端|倒掛|集中|差於|擴大|相反/.test(l) ? "text-amber-300" : /顯著|優於|擴散|收斂/.test(l) ? "text-emerald-300" : undefined;
  return (
    <div className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3">
        <p className="text-xs font-medium text-neutral-200">大戶動向・財報・盤面</p>
        {d.bigPlayers?.headline && <p className="text-[11px] text-emerald-300">{d.bigPlayers.headline}</p>}
      </div>
      <div className={`grid grid-cols-1 gap-2 ${cols.length >= 3 ? "sm:grid-cols-3" : cols.length === 2 ? "sm:grid-cols-2" : ""}`}>
        {cols.map((c) => (
          <ul key={c.title} className="flex flex-col gap-0.5 text-[11px] leading-relaxed text-neutral-400">
            <li className="text-[10px] text-neutral-500">
              {c.title}
              {c.sub ? `（${c.sub}）` : ""}
            </li>
            {c.lines.map((l) => (
              <li key={l} className={tone(l)}>
                {l}
              </li>
            ))}
          </ul>
        ))}
      </div>
    </div>
  );
}
