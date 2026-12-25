"use client";

import { adminHeaders } from "@/lib/admin-client";

import { useCallback, useEffect, useState } from "react";
import { COMMODITIES } from "@/types/signal";
import { loadCustomSymbols } from "@/lib/custom-symbols";
import type { LabFinding, LabReport } from "@/lib/analysis/lab";
import type { LabAdoption } from "@/lib/analysis/lab-adoption";
import type { ForwardStat } from "@/lib/analysis/lab-forward";
import type { LabTradeRow } from "@/lib/db";
import { SiteNav } from "@/components/site-nav";
import { FactorValidationPanel } from "@/components/factor-validation-panel";

/**
 * 實驗室 — the page where entry conditions have to prove themselves.
 *
 * The layout follows the method rather than the results: baseline first
 * (nothing means anything without it), then conditions alone, then the pairs
 * built from the ones that survived, and only at the end the handful that
 * cleared the floor on data the search never saw. The multiple-testing count
 * sits next to the findings, not in a footnote — it is the reason most
 * "discoveries" here are not discoveries.
 */

interface LabResponse {
  report?: LabReport;
  error?: string;
  gaps?: string[];
}

interface ForwardResponse {
  stats?: ForwardStat[];
  recent?: LabTradeRow[];
  total?: number;
  open?: number;
  since?: string | null;
  error?: string;
}

interface LiveStatus {
  symbol: string;
  direction: "long" | "short";
  met: boolean | null;
  blocked: boolean;
  detail: string | null;
  checkedAt: string | null;
}

interface AdoptResponse {
  adoptions?: LabAdoption[];
  live?: LiveStatus[];
  error?: string;
}

function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`;
}

function sameCombo(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join("+") === [...b].sort().join("+");
}

const fmtR = (r: number | null) => (r === null ? "—" : `${r >= 0 ? "+" : ""}${r}R`);

function FindingRow({
  f,
  floor,
  minExpectancyR,
  adopted,
  busy,
  onAdopt,
}: {
  f: LabFinding;
  floor: number;
  minExpectancyR: number;
  adopted: boolean;
  busy: boolean;
  onAdopt: (ids: string[]) => void;
}) {
  const inRate = f.inSample.hitRate ?? 0;
  const outRate = f.outOfSample.hitRate ?? 0;
  const inExp = f.inSample.expectancyR;
  const outExp = f.outOfSample.expectancyR;
  return (
    <tr className="border-t border-neutral-800">
      <td className="py-2 pr-2">
        <span className="text-[11px] leading-relaxed text-neutral-200">
          {f.labels.join(" ＋ ")}
        </span>
        {f.verified && (
          <span className="ml-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-400">
            通過
          </span>
        )}
        {/* 採用 only ever appears on a combination the hold-out confirmed —
            and the server re-verifies before believing this click anyway. */}
        {f.verified &&
          (adopted ? (
            <span className="ml-1.5 rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] text-sky-400">
              已採用
            </span>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAdopt(f.ids)}
              className="ml-1.5 rounded border border-emerald-500/40 px-1.5 py-0.5 text-[11px] text-emerald-400 hover:bg-emerald-500/10 disabled:opacity-40"
            >
              採用
            </button>
          ))}
      </td>
      <td
        className={`py-2 text-right font-mono text-[11px] ${
          inExp !== null && inExp >= minExpectancyR && inRate >= floor && (f.inSample.tStat ?? 0) >= 3
            ? "text-emerald-400"
            : "text-neutral-400"
        }`}
      >
        {fmtR(inExp)}
        <span
          className="ml-1 text-[11px] text-neutral-500"
          title={`勝率 ${pct(f.inSample.hitRate)}．${f.inSample.trades} 筆成交／${f.inSample.entries} 次符合（${f.inSample.unresolved} 次沒有合理結構停損可掛）`}
        >
          {pct(f.inSample.hitRate)}·n={f.inSample.trades}/{f.inSample.entries}
          {typeof f.inSample.tStat === "number" ? `·t=${f.inSample.tStat}` : ""}
        </span>
      </td>
      <td
        className={`py-2 text-right font-mono text-[11px] ${
          outExp !== null && outExp >= minExpectancyR && outRate >= floor && (f.outOfSample.tStat ?? 0) >= 3
            ? "text-emerald-400"
            : "text-red-400/70"
        }`}
      >
        {fmtR(outExp)}
        <span
          className="ml-1 text-[11px] text-neutral-500"
          title={`勝率 ${pct(f.outOfSample.hitRate)}．${f.outOfSample.trades} 筆成交／${f.outOfSample.entries} 次符合`}
        >
          {pct(f.outOfSample.hitRate)}·n={f.outOfSample.trades}/{f.outOfSample.entries}
          {typeof f.outOfSample.tStat === "number" ? `·t=${f.outOfSample.tStat}` : ""}
        </span>
      </td>
      <td
        className={`py-2 text-right font-mono text-[11px] ${
          (f.lift ?? 0) > 0 ? "text-emerald-400" : "text-neutral-500"
        }`}
      >
        {f.lift === null ? "—" : `${f.lift > 0 ? "+" : ""}${f.lift}`}
      </td>
    </tr>
  );
}

function Table({
  rows,
  floor,
  minExpectancyR,
  adoptedIds,
  busy,
  onAdopt,
}: {
  rows: LabFinding[];
  floor: number;
  minExpectancyR: number;
  adoptedIds: string[] | null;
  busy: boolean;
  onAdopt: (ids: string[]) => void;
}) {
  if (rows.length === 0) {
    return <p className="py-3 text-center text-[11px] text-neutral-500">樣本不足，沒有可報告的結果</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr className="text-left text-[11px] text-neutral-500">
            <th className="py-1 font-normal">條件</th>
            <th className="py-1 text-right font-normal">樣本內期望值</th>
            <th className="py-1 text-right font-normal">樣本外期望值</th>
            <th className="py-1 text-right font-normal">相對基準</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => (
            <FindingRow
              key={f.ids.join("+")}
              f={f}
              floor={floor}
              minExpectancyR={minExpectancyR}
              adopted={adoptedIds !== null && sameCombo(adoptedIds, f.ids)}
              busy={busy}
              onAdopt={onAdopt}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 自動採用與嚴格模式 — the two switches that bind trading to the lab.
 *
 * Auto-adoption runs weekly (GitHub workflow lab.yml) and adopts the best
 * verified combination per symbol/direction where nothing is adopted or
 * what is adopted has decayed. Strict mode makes an adopted, holding
 * combination a requirement for every entry. The floor is the hit rate
 * both halves must clear: 0.55 is the lab's default, 0.8 is the
 * operator's ask — and at 0.8 the number of symbols with anything to
 * trade is the honest price of it, shown here.
 */
function AutoAdoptionPanel({ onChanged }: { onChanged: () => void }) {
  const [state, setState] = useState<{
    strict?: boolean;
    floor?: number;
    adoptions?: number;
    auto?: number;
    probation?: number;
    lastRun?: string | null;
    error?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/lab/auto", { cache: "no-store" });
      setState(await res.json());
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const save = async (patch: { strict?: boolean; floor?: number }) => {
    setBusy(true);
    try {
      await fetch("/api/lab/auto", { method: "POST", headers: adminHeaders({ "content-type": "application/json" }), body: JSON.stringify(patch) });
      await load();
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const floor = state?.floor ?? 0.55;
  return (
    <section className="mb-4 rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
      <h2 className="mb-1.5 text-xs font-medium text-neutral-200">自動採用與嚴格模式</h2>
      {state?.error && <p className="text-[11px] text-amber-400">{state.error}</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-neutral-400">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={state?.strict === true}
            disabled={busy || !state}
            onChange={(e) => void save({ strict: e.target.checked })}
          />
          嚴格模式：只做實驗室驗證並採用的條件
        </label>
        <label className="flex items-center gap-1.5">
          驗證門檻（兩半勝率皆須 ≥）
          <select
            value={String(floor)}
            disabled={busy || !state}
            onChange={(e) => void save({ floor: Number(e.target.value) })}
            className="rounded border border-neutral-700 bg-neutral-950 px-1.5 py-0.5 text-neutral-200"
          >
            {["0.55", "0.6", "0.65", "0.7", "0.75", "0.8"].map((v) => (
              <option key={v} value={v}>{Math.round(Number(v) * 100)}%</option>
            ))}
          </select>
        </label>
        <span>
          已採用 {state?.adoptions ?? "—"} 組（自動 {state?.auto ?? "—"}，觀察期 {state?.probation ?? "—"}）
          {state?.lastRun ? `｜上次自動採用 ${state.lastRun.slice(5, 16).replace("T", " ")} UTC` : "｜尚未自動採用過"}
        </span>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-600">
        每週日由工作流對每個商品、每個方向重跑實驗，沒有採用、或已採用的進入觀察期時，自動採用驗證最佳的組合；
        人工採用的只標示不替換。門檻拉到 80% 會讓多數商品沒有可採用的組合 —— 嚴格模式下那就是沒有交易，參考價位照常紙上追蹤，代價看得到。
      </p>
    </section>
  );
}

export default function LabPage() {
  const [symbol, setSymbol] = useState("XAUUSD");
  const [direction, setDirection] = useState<"long" | "short">("long");
  const [timeframe, setTimeframe] = useState<"D1" | "H4">("D1");
  // Built-ins plus this browser's custom symbols — the lab runs on customs
  // too (crypto especially: Binance deep history is the best-covered series
  // in the whole system), and a picker that only lists built-ins hid that.
  const [instruments, setInstruments] = useState<{ symbol: string; label: string }[]>(
    COMMODITIES.map((c) => ({ symbol: c.symbol, label: c.label })),
  );
  useEffect(() => {
    const customs = loadCustomSymbols();
    if (customs.length > 0) {
      setInstruments([
        ...COMMODITIES.map((c) => ({ symbol: c.symbol, label: c.label })),
        ...customs.map((c) => ({ symbol: c.symbol, label: c.label })),
      ]);
    }
  }, []);
  const [data, setData] = useState<LabResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [adopt, setAdopt] = useState<AdoptResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const run = useCallback(async () => {
    setLoading(true);
    setData(null);
    try {
      const res = await fetch(
        `/api/lab?symbol=${symbol}&direction=${direction}&timeframe=${timeframe}`,
        { cache: "no-store" },
      );
      setData(await res.json());
    } catch (err) {
      setData({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [symbol, direction, timeframe]);

  const [forward, setForward] = useState<ForwardResponse | null>(null);
  const [advancing, setAdvancing] = useState(false);

  const loadForward = useCallback(async () => {
    try {
      const res = await fetch(`/api/lab/forward?symbol=${symbol}&direction=${direction}`, {
        cache: "no-store",
      });
      setForward(await res.json());
    } catch (err) {
      setForward({ error: err instanceof Error ? err.message : String(err) });
    }
  }, [symbol, direction]);

  const advance = useCallback(async () => {
    setAdvancing(true);
    try {
      await fetch(`/api/lab/forward?symbol=${symbol}`, { method: "POST", headers: adminHeaders() });
      await loadForward();
    } finally {
      setAdvancing(false);
    }
  }, [symbol, loadForward]);

  const loadAdoptions = useCallback(async () => {
    try {
      const res = await fetch("/api/lab/adopt", { cache: "no-store" });
      setAdopt(await res.json());
    } catch (err) {
      setAdopt({ error: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run]);

  useEffect(() => {
    void loadAdoptions();
  }, [loadAdoptions]);

  useEffect(() => {
    void loadForward();
  }, [loadForward]);

  const onAdopt = useCallback(
    async (ids: string[]) => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch("/api/lab/adopt", {
          method: "POST",
          headers: adminHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ symbol, direction, ids, timeframe }),
        });
        const body = (await res.json()) as AdoptResponse & { error?: string };
        if (!res.ok) {
          setNotice(body.error ?? "採用失敗");
        } else {
          setAdopt(body);
          setNotice("已採用。從下一次掃描起，這個商品這個方向的進場都要先通過這組條件。");
          void loadAdoptions();
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [symbol, direction, timeframe, loadAdoptions],
  );

  const onRevoke = useCallback(
    async (s: string, d: "long" | "short") => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch(`/api/lab/adopt?symbol=${s}&direction=${d}`, { method: "DELETE", headers: adminHeaders() });
        const body = (await res.json()) as AdoptResponse & { error?: string };
        if (!res.ok) setNotice(body.error ?? "撤銷失敗");
        else {
          setNotice("已撤銷，這組條件不再擋下進場。");
          void loadAdoptions();
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAdoptions],
  );

  const r = data?.report;
  const adoptions = adopt?.adoptions ?? [];
  const current = adoptions.find((a) => a.symbol === symbol && a.direction === direction) ?? null;
  const adoptedIds = current ? current.ids : null;

  return (
    <main className="mx-auto max-w-2xl px-4 py-5">
      <SiteNav title="實驗室" />

      <p className="mb-3 text-[11px] leading-relaxed text-neutral-500">
        進場條件不靠講理決定，靠量。條件庫涵蓋 SMC／ICT（結構突破、訂單塊、FVG、流動性掃蕩、折溢價區）、
        CRT 三根模型、裸K（吞噬、針形、內包突破）、量能行為（量能高潮、有量無價、巨量大實體）、
        以及商品與外匯的經典設定（唐奇安通道、布林收窄、前日高低、週開盤、整數關卡）。兩條腿：
        <span className="text-neutral-300">前進實驗</span>讓每個條件從今天起各自下單、各自結算，事前登記、事後不能改；
        <span className="text-neutral-300">回測</span>則把同一套條件放到十年日線上重跑一次，先單獨測，
        表現勝過基準的再層層疊加（兩個、三個、四個都試），全部扣掉交易成本。
        每一筆實驗交易都用和 live 相同的結構管理：停損掛在已確認 swing 外、停利掛在最近壓力、
        停利 ≥2R 先平一半落袋（不足則整筆出場）、走出 2R 才保本移停、新 swing 確認就墊高停損、
        結構翻轉（反向 CHoCH）就出場 —— 不是固定 R，盈虧以兩半各計一半的混合 R 結算。
        採用標準：<span className="text-neutral-300">樣本數 ≥100 筆、期望值 ≥ +1R、勝率 ≥55%（不含 |R|≤0.1 的打平）</span>，
        而且只用最舊的 70% 歷史搜尋 —— 最新的 30% 完全不參與搜尋，只用來驗證，兩邊都要達標。
      </p>

      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <select
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
          className="rounded-lg border border-neutral-700 bg-neutral-950 px-2.5 py-1 text-xs text-neutral-100"
        >
          {instruments.map((c) => (
            <option key={c.symbol} value={c.symbol}>
              {c.label}
            </option>
          ))}
        </select>
        {(["long", "short"] as const).map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => setDirection(d)}
            className={`rounded-full px-3 py-1 text-xs ${
              direction === d
                ? "bg-neutral-100 text-neutral-900"
                : "bg-neutral-800 text-neutral-400 hover:text-neutral-200"
            }`}
          >
            {d === "long" ? "做多條件" : "做空條件"}
          </button>
        ))}
        {/* H4 的樣本累積速度是日線的六倍 —— 同一套條件、同一套門檻，證據
            來得快得多；採用時 live 閘門也會用同一個時間框架檢查。 */}
        {(["D1", "H4"] as const).map((tf) => (
          <button
            key={tf}
            type="button"
            onClick={() => setTimeframe(tf)}
            className={`rounded-full px-3 py-1 text-xs ${
              timeframe === tf
                ? "bg-sky-200 text-sky-950"
                : "bg-neutral-800 text-neutral-400 hover:text-neutral-200"
            }`}
          >
            {tf === "D1" ? "日線" : "H4"}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void run()}
          disabled={loading}
          className="ml-auto rounded-lg border border-neutral-700 px-2.5 py-1 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
        >
          {loading ? "實驗中…" : "重跑實驗"}
        </button>
      </div>

      {notice && (
        <div className="mb-3 rounded-xl border border-sky-500/30 bg-sky-500/5 p-3 text-xs leading-relaxed text-sky-300">
          {notice}
        </div>
      )}

      <AutoAdoptionPanel onChanged={() => void loadAdoptions()} />

      <div className="mt-3">
        <FactorValidationPanel />
      </div>

      {/* 已採用 — first, because this is the part that touches real trades.
          Everything below it is research; this is what the scanner obeys. */}
      <section className="mb-4 rounded-xl border border-sky-500/30 bg-sky-500/5 p-3">
        <h2 className="mb-1.5 text-xs font-medium text-sky-300">
          已採用的進場條件（{adoptions.length}）
        </h2>
        {adopt?.error && <p className="text-[11px] text-amber-400">{adopt.error}</p>}
        {adoptions.length === 0 ? (
          <p className="text-[11px] leading-relaxed text-neutral-500">
            目前沒有任何條件被採用，交易建議照原本的規則產生。
            通過驗證的組合按下「採用」後，該商品該方向的每一次進場都必須先滿足它，不滿足就只給參考價位。
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {adoptions.map((a) => {
              const status = adopt?.live?.find(
                (l) => l.symbol === a.symbol && l.direction === a.direction,
              );
              return (
                <li
                  key={`${a.symbol}:${a.direction}`}
                  className="rounded-lg border border-neutral-800 bg-neutral-950/60 p-2"
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-[11px] font-medium text-neutral-100">{a.symbol}</span>
                    <span className="text-[11px] text-neutral-400">
                      {a.direction === "long" ? "做多" : "做空"}
                    </span>
                    <span className="rounded bg-sky-500/15 px-1 py-0.5 text-[11px] text-sky-400">
                      {a.timeframe === "H4" ? "H4" : "日線"}
                    </span>
                    <span className="text-[11px] text-neutral-300">{a.labels.join(" ＋ ")}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onRevoke(a.symbol, a.direction)}
                      className="ml-auto rounded border border-neutral-700 px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-neutral-800 disabled:opacity-40"
                    >
                      撤銷
                    </button>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-neutral-500">
                    <span>
                      採用時：樣本內{" "}
                      <span className="font-mono text-neutral-300">{pct(a.inSample.hitRate)}</span>
                      （n={a.inSample.trades}）．樣本外{" "}
                      <span className="font-mono text-neutral-300">
                        {pct(a.outOfSample.hitRate)}
                      </span>
                      （n={a.outOfSample.trades}）
                    </span>
                    <span>{a.adoptedAt.slice(0, 16).replace("T", " ")} UTC</span>
                  </div>
                  {/* The proof it is actually running: what the newest stored
                      signal's own gate recorded, not a re-derivation here. */}
                  <div className="mt-1 text-[11px] leading-relaxed">
                    {status?.met === null || !status ? (
                      <span className="text-neutral-500">
                        最新掃描狀態：{status?.detail ?? "尚無資料"}
                      </span>
                    ) : status.met ? (
                      <span className="text-emerald-400">
                        最新掃描：條件成立（{status.detail}），沒有擋下任何進場
                        {status.checkedAt ? `．${status.checkedAt.slice(0, 16).replace("T", " ")} UTC` : ""}
                      </span>
                    ) : (
                      <span className="text-amber-400">
                        最新掃描：條件未成立（{status.detail}）
                        {status.blocked ? "，已擋下一次進場建議" : "，當時本來也沒有進場建議"}
                        {status.checkedAt ? `．${status.checkedAt.slice(0, 16).replace("T", " ")} UTC` : ""}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 前進實驗 — the ledger. Above the backtest because it is the harder
          evidence: these trades were registered before the outcome existed. */}
      <section className="mb-4 rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <h2 className="text-xs font-medium text-neutral-300">
            前進實驗 · {symbol} {direction === "long" ? "做多" : "做空"}
          </h2>
          {forward?.total !== undefined && (
            <span className="text-[11px] text-neutral-500">
              累計 {forward.total} 筆．進行中 {forward.open ?? 0}
            </span>
          )}
          <button
            type="button"
            onClick={() => void advance()}
            disabled={advancing}
            className="ml-auto rounded-lg border border-neutral-700 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-800 disabled:opacity-40"
          >
            {advancing ? "推進中…" : "立即推進"}
          </button>
        </div>
        <p className="mb-2 text-[11px] leading-relaxed text-neutral-500">
          每個條件<span className="text-neutral-300">各自獨立</span>下單：條件成立且掛得出合理的結構停損，
          就以當根收盤價進場 —— 停損在已確認 swing 外 0.5×ATR、停利在最近壓力（沒有壓力就不設，靠移動停損出場）、
          停利 ≥2R 先平一半（不足則全出）、走出 2R 才保本移停、新 swing 墊高停損、反向 CHoCH 出場，
          最多持有 20 根後以市價結算；分批出場的紀錄以兩半的均價入帳。
          進場價與初始停損停利在開倉當下就寫進資料庫，之後只能結算、不能修改 ——
          這是<span className="text-neutral-300">事前登記</span>，和回測「事後翻歷史」是兩件事。
          每 4 小時的自動掃描會推進一次。前進帳本目前只跑日線 —— H4 的樣本速度優勢由上方回測提供。
        </p>
        {forward?.error && <p className="text-[11px] text-amber-400">{forward.error}</p>}
        {forward?.stats && forward.stats.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-left text-[11px] text-neutral-500">
                  <th className="py-1 font-normal">條件</th>
                  <th className="py-1 text-right font-normal">前進期望值</th>
                  <th className="py-1 text-right font-normal">勝／敗</th>
                  <th className="py-1 text-right font-normal">逾時</th>
                  <th className="py-1 text-right font-normal">進行中</th>
                </tr>
              </thead>
              <tbody>
                {forward.stats.map((s) => (
                  <tr key={`${s.direction}:${s.conditionId}`} className="border-t border-neutral-800">
                    <td className="py-1.5 pr-2 text-[11px] text-neutral-300">{s.label}</td>
                    <td
                      className={`py-1.5 text-right font-mono text-[11px] ${
                        s.expectancyR === null
                          ? "text-neutral-500"
                          : s.expectancyR > 0
                            ? "text-emerald-400"
                            : "text-neutral-400"
                      }`}
                    >
                      {s.expectancyR === null ? "—" : `${s.expectancyR >= 0 ? "+" : ""}${s.expectancyR}R`}
                      <span className="ml-1 text-[11px] text-neutral-500">
                        {pct(s.hitRate)}·n={s.resolved}
                      </span>
                    </td>
                    <td className="py-1.5 text-right font-mono text-[11px] text-neutral-500">
                      {s.wins}／{s.losses}
                      {s.scratches > 0 && (
                        <span className="text-neutral-500">／平{s.scratches}</span>
                      )}
                    </td>
                    <td className="py-1.5 text-right font-mono text-[11px] text-neutral-500">
                      {s.expired}
                    </td>
                    <td className="py-1.5 text-right font-mono text-[11px] text-neutral-500">
                      {s.open}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          !forward?.error && (
            <p className="text-[11px] leading-relaxed text-neutral-500">
              還沒有前進紀錄。第一次推進之後，每根新的日線都會讓條件各自開倉、結算，
              數字會從零開始累積 —— 這段等待正是它比回測可信的原因：它沒辦法作弊。
            </p>
          )
        )}
        <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
          帳本按商品分開 —— 這裡顯示的是「{symbol} {direction === "long" ? "做多" : "做空"}」
          的紀錄；換上方的商品／方向即可看其他標的（每次排程掃描時全部商品都在各自開倉結算）。
          全商品合計的前進成績在 /review 的前進實驗區。
        </p>
        {forward?.recent && forward.recent.length > 0 && (
          <details className="mt-2">
            <summary className="cursor-pointer text-[11px] text-neutral-500">
              最近 {forward.recent.length} 筆逐筆紀錄
            </summary>
            <ul className="mt-1 flex flex-col gap-0.5">
              {forward.recent.map((t) => (
                <li key={t.id} className="font-mono text-[11px] text-neutral-500">
                  {t.entryBarTime.slice(0, 10)} {t.conditionId} {t.direction === "long" ? "多" : "空"}{" "}
                  進 {t.entry.toFixed(2)} 損 {t.stop.toFixed(2)} 利{" "}
                  {t.target === null ? "無壓力・移動停損" : t.target.toFixed(2)}{" "}
                  <span
                    className={
                      t.status === "win"
                        ? "text-emerald-400"
                        : t.status === "loss"
                          ? "text-red-400"
                          : "text-neutral-500"
                    }
                  >
                    {t.status === "open"
                      ? "進行中"
                      : t.status === "win"
                        ? `獲利出場 ${t.exitPrice?.toFixed(2)}（持有 ${t.barsHeld} 根）`
                        : t.status === "loss"
                          ? `虧損出場 ${t.exitPrice?.toFixed(2)}（持有 ${t.barsHeld} 根）`
                          : `逾時出場 ${t.exitPrice?.toFixed(2)}（舊制）`}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {loading && <p className="py-8 text-center text-sm text-neutral-500">回測所有條件與組合中…</p>}

      {data?.error && (
        <div className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-400">
          <p>{data.error}</p>
          {/* 「取不到 K 棒」不是診斷 — the per-source failure lines are the
              diagnosis, and hiding them made every outage look identical.
              Which legs were tried and how each one failed decides whether
              the fix is a key to paste, a blocked venue, or patience. */}
          {(data.gaps ?? []).length > 0 && (
            <ul className="mt-2 flex flex-col gap-1 border-t border-amber-500/20 pt-2 text-[11px] text-amber-400/80">
              {(data.gaps ?? []).map((g, i) => (
                <li key={i}>· {g}</li>
              ))}
            </ul>
          )}
          <p className="mt-2 border-t border-amber-500/20 pt-2 text-[11px] leading-relaxed text-amber-400/70">
            免費來源的現實：行情代理（Yahoo）會間歇拒絕機房 IP、Binance 對美國機房固定回 451
            （已加入 Kraken 替補）、Twelve Data 需要在設定頁貼上免費金鑰（每日 800 次，
            是深度歷史最可靠的一腿）。貼上 TWELVEDATA 金鑰通常就能讓實驗跑起來。
          </p>
        </div>
      )}

      {r && (
        <div className="flex flex-col gap-4">
          {/* Baseline first: no number below means anything without it. */}
          <section className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
            <h2 className="mb-1.5 text-xs font-medium text-neutral-300">基準線（不加任何條件）</h2>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-neutral-400">
              <span>
                樣本內{" "}
                <span className="font-mono text-neutral-200">{pct(r.baseline.inSample.hitRate)}</span>
                <span className="text-neutral-500">
                  {" "}
                  n={r.baseline.inSample.trades}/{r.baseline.inSample.entries}
                </span>
              </span>
              <span>
                樣本外{" "}
                <span className="font-mono text-neutral-200">
                  {pct(r.baseline.outOfSample.hitRate)}
                </span>
                <span className="text-neutral-500">
                  {" "}
                  n={r.baseline.outOfSample.trades}/{r.baseline.outOfSample.entries}
                </span>
              </span>
              <span className="text-neutral-500">
                門檻 期望值 ≥ +{r.minExpectancyR}R、勝率 ≥{pct(r.floor)}．已扣成本 {r.costPct}%．{r.bars} 根 K 棒
              </span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-500">
              結構管理式出場（和 live 相同）：停損掛已確認 swing 外 0.5×ATR、停利掛最近壓力、
              停利 ≥2R 先平一半（不足則全出）、走完 2R 才保本移停、新 swing 墊高停損、反向 CHoCH 出場，
              最多持有 20 根後以市價結算。
              所有條件都用同一套管理規則測，比較的才是「條件」而不是「條件配上剛好適合它的出場」。
            </p>
          </section>

          {r.verified.length > 0 ? (
            <section className="rounded-xl border border-emerald-500/40 bg-emerald-500/5 p-3">
              <h2 className="mb-1.5 text-xs font-medium text-emerald-300">
                通過樣本外驗證（{r.verified.length}）
              </h2>
              <p className="mb-2 text-[11px] leading-relaxed text-neutral-400">
                樣本內 ≥100 筆、樣本外 ≥43 筆，兩邊期望值都 ≥ +{r.minExpectancyR}R、勝率都 ≥{pct(r.floor)}。
                這些是目前唯一有資格被納入交易條件的組合。按<span className="text-emerald-300">採用</span>
              就會生效 —— 伺服器會當場重跑一次驗證，通過才寫入。
              </p>
              <Table
                rows={r.verified}
                floor={r.floor}
                minExpectancyR={r.minExpectancyR}
                adoptedIds={adoptedIds}
                busy={busy}
                onAdopt={onAdopt}
              />
            </section>
          ) : (
            <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
              <h2 className="mb-1.5 text-xs font-medium text-amber-300">沒有條件通過驗證</h2>
              <p className="text-[11px] leading-relaxed text-amber-400/80">
                這是結論，不是失敗。代表在這段歷史上，沒有任何條件或組合能穩定把期望值推過門檻 ——
                硬把樣本內表現最好的那個拿來用，就是過度擬合，也正是多數策略上線後失效的原因。
              </p>
            </section>
          )}

          {r.nearMisses.length > 0 && (
            <section className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
              <h2 className="mb-1.5 text-xs font-medium text-neutral-300">
                接近通過（{r.nearMisses.length}）—— 值得繼續觀察，不是建議
              </h2>
              <p className="mb-2 text-[11px] leading-relaxed text-neutral-500">
                差距很小的落選者，差在哪裡寫在旁邊。勝率不足的要等新資料自己證明；
                樣本外筆數不足的會隨新 K 棒累積（新資料都落在樣本外那一半）。
                差距可能縮小也可能擴大 —— 兩種結果都是資訊。按「採用」時伺服器一律重新驗證，
                沒通過的照樣會被拒絕。
              </p>
              <ul className="flex flex-col gap-2">
                {r.nearMisses.map((f) => (
                  <li key={f.ids.join("+")} className="rounded-lg border border-neutral-800 bg-neutral-950/60 p-2">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-[11px] text-neutral-200">{f.labels.join(" ＋ ")}</span>
                      <span className="ml-auto font-mono text-[11px] text-neutral-500">
                        內 {fmtR(f.inSample.expectancyR)}·{pct(f.inSample.hitRate)}／外{" "}
                        {fmtR(f.outOfSample.expectancyR)}·{pct(f.outOfSample.hitRate)}
                      </span>
                    </div>
                    <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                      {f.shortfalls.map((line, i) => (
                        <li key={i} className="text-[11px] text-amber-400/80">· {line}</li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section>
            <h2 className="mb-1.5 text-xs font-medium text-neutral-300">
              單一條件（{r.solo.length}）
            </h2>
            <Table
              rows={r.solo}
              floor={r.floor}
              minExpectancyR={r.minExpectancyR}
              adoptedIds={adoptedIds}
              busy={busy}
              onAdopt={onAdopt}
            />
          </section>

          <section>
            <h2 className="mb-1.5 text-xs font-medium text-neutral-300">
              條件組合（{r.pairs.length}）
            </h2>
            <p className="mb-1.5 text-[11px] leading-relaxed text-neutral-500">
              <span className="text-neutral-400">不預先挑選</span>：每一組兩兩配對都測，
              不管單獨測的時候表現如何 —— 一個條件單獨看可能沒用，卻剛好是另一個訊號需要的否決條件。
              兩個測完之後，還有樣本數的再往三個、四個疊。
              每多疊一個條件，符合的 K 棒就更少 —— 掉到 100 筆以下的組合會直接被剔除，
              這正是擋掉「十一筆交易 100% 勝率」這種假發現的機制。
            </p>
            <Table
              rows={r.pairs}
              floor={r.floor}
              minExpectancyR={r.minExpectancyR}
              adoptedIds={adoptedIds}
              busy={busy}
              onAdopt={onAdopt}
            />
          </section>

          <section className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
            <h2 className="mb-1.5 text-xs font-medium text-neutral-300">這份實驗的誠實限制</h2>
            <ul className="flex flex-col gap-1.5">
              {r.notes.map((n, i) => (
                <li key={i} className="text-[11px] leading-relaxed text-neutral-500">
                  · {n}
                </li>
              ))}
              <li className="text-[11px] leading-relaxed text-neutral-500">
                · 停損停利由結構決定、和 live 同一套管理規則 —— 但「看法改變就出場」
                在回測裡只有結構（反向 CHoCH）這種可驗證的形式；基本面與新聞的看法
                改變沒有逐 bar 的歷史檔案可以重播，只有 live 監控在做。
              </li>
              <li className="text-[11px] leading-relaxed text-neutral-500">
                · 一個商品的結果不能套用到另一個。外匯與原油的行為不同，
                條件要各自驗證。
              </li>
            </ul>
          </section>
        </div>
      )}
    </main>
  );
}
