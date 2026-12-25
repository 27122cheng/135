"use client";

import { useEffect, useState } from "react";
import type { RuleStat, SymbolValidation, Verdict } from "@/lib/analysis/factor-validation";

/**
 * 因子歷史驗證 — per instrument, every rule's ten-year record against the
 * market's own drift. 無效 rules are muted in live signals; 有效 ones carry
 * their record in the factor's evidence.
 */

const RULE_LABEL: Record<string, string> = {
  "tech-structure": "D1 結構 HH/HL",
  "tech-ema-stack": "D1 EMA 完整排列",
  "tech-ema-partial": "D1 主趨勢（排列未完整）",
  "tech-rsi-divergence": "D1 RSI 背離",
  "tech-macd": "D1 MACD 柱狀圖",
  "tech-weekly": "W1 週線方向",
  "prof-shape": "分布形態（P／b／趨勢）",
  "prof-acceptance": "價值區外被接受",
  "prof-poc-migration": "POC 遷移",
  "prof-tail": "分布尾部",
  "prof-poc-migration-fade": "POC 遷移（反向，候選）",
  "cot-slow-flow": "慢錢 4 週流向",
  "cot-fast-flow": "快錢 4 週流向",
  "cot-fast-crowding": "快錢擁擠（反向）",
  "cot-commercial-crowding": "避險者極端",
  "cot-noncomm-crowding": "非商業擁擠（反向）",
  "cot-fast-crowding-trend": "快錢擁擠（順勢，候選）",
  "cot-noncomm-crowding-trend": "非商業擁擠（順勢，候選）",
  breadth: "市場廣度",
  "vix-term": "VIX 倒掛",
  "credit-hy": "高收益債利差",
};

const VERDICT: Record<Verdict, { text: string; tone: string }> = {
  valid: { text: "有效", tone: "text-emerald-300" },
  weak: { text: "偏弱", tone: "text-neutral-300" },
  invalid: { text: "無效", tone: "text-red-300" },
  insufficient: { text: "樣本不足", tone: "text-neutral-500" },
};

const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 1000) / 10}%`);

export function FactorValidationPanel() {
  const [data, setData] = useState<Record<string, SymbolValidation> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/lab/factors", { cache: "no-store" })
      .then((r) => r.json())
      .then((b: { bySymbol?: Record<string, SymbolValidation>; error?: string }) => {
        if (b.error) setError(b.error);
        setData(b.bySymbol ?? {});
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const symbols = Object.keys(data ?? {}).sort();
  return (
    <section className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
      <h2 className="text-sm font-medium text-neutral-200">因子歷史驗證（技術面、籌碼、盤面，十年）</h2>
      <p className="mt-1 text-[11px] leading-relaxed text-neutral-500">
        每條規則在各商品的歷史上重播：訊號公布後 {"N"} 個交易日的方向，對照同期市場本身的上漲比例（基準）。
        勝率不高於基準的規則在即時訊號中不投票；樣本 20 次以下不判定。每週日由實驗室排程更新。
      </p>
      {error && <p className="mt-2 text-xs text-amber-300">{error}</p>}
      {data && symbols.length === 0 && !error && (
        <p className="mt-2 text-xs text-neutral-500">尚未執行過（每週日排程，或在 GitHub Actions 手動執行 Lab auto-adoption）。</p>
      )}
      <div className="mt-2 flex flex-col gap-2">
        {symbols.map((sym) => {
          const rec = data![sym];
          const rules = Object.entries(rec.rules) as Array<[string, RuleStat]>;
          return (
            <details key={sym} className="rounded-lg border border-neutral-800 px-2.5 py-1.5">
              <summary className="cursor-pointer text-xs text-neutral-200">
                {sym}
                <span className="ml-2 text-[11px] text-emerald-300">{rules.filter(([, s]) => s.verdict === "valid").length} 有效</span>
                <span className="ml-1.5 text-[11px] text-red-300">{rules.filter(([, s]) => s.verdict === "invalid").length} 靜音</span>
                <span className="ml-1.5 text-[10px] text-neutral-500">{rec.updatedAt.slice(0, 10)}</span>
              </summary>
              <div className="overflow-x-auto">
                <table className="mt-1.5 w-full text-[11px]">
                  <thead className="text-neutral-500">
                    <tr>
                      <th className="text-left font-normal">規則</th>
                      <th className="text-right font-normal">次數</th>
                      <th className="text-right font-normal">勝率</th>
                      <th className="text-right font-normal">基準</th>
                      <th className="text-right font-normal">差距</th>
                      <th className="text-right font-normal">判定</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rules.map(([rule, s]) => (
                      <tr key={rule} className="border-t border-neutral-800/60 text-neutral-300">
                        <td className="whitespace-nowrap py-0.5">{RULE_LABEL[rule] ?? rule}<span className="ml-1 text-[10px] text-neutral-600">{s.horizon} 日</span></td>
                        <td className="text-right tabular-nums">{s.n}</td>
                        <td className="text-right tabular-nums">{pct(s.hitRate)}</td>
                        <td className="text-right tabular-nums text-neutral-500">{pct(s.baseRate)}</td>
                        <td className={`text-right tabular-nums ${s.edge !== null && s.edge > 0 ? "text-emerald-300" : "text-red-300"}`}>
                          {s.edge === null ? "—" : `${s.edge > 0 ? "+" : ""}${Math.round(s.edge * 1000) / 10}`}
                        </td>
                        <td className={`whitespace-nowrap text-right ${VERDICT[s.verdict].tone}`}>{VERDICT[s.verdict].text}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          );
        })}
      </div>
    </section>
  );
}
