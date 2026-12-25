import Link from "next/link";
import { EntryChecklistStrip } from "@/components/entry-checklist";
import { QuantFlowCard } from "@/components/quant-flow-card";
import { MarketDepthCard } from "@/components/market-depth-card";
import { VolumeProfileCard } from "@/components/volume-profile-card";
import { OrderTicket } from "@/components/order-ticket";
import { levelEvidence } from "@/lib/analysis/level-evidence";
import { TRADE_MIN_EXPECTANCY_R } from "@/lib/analysis/floors";
import type { BiasItem, NewsDigest, TradeSignal } from "@/types/signal";
import type { AppliedIntervention } from "@/types/journal";
import { Card, CardContent } from "@/components/ui/card";
import { GradeBadge } from "@/components/grade-badge";
import { DimensionBars } from "@/components/dimension-bars";
import { TradePlanCard } from "@/components/trade-plan-card";
import { PositionSizing } from "@/components/position-sizing";
import { formatPrice, formatTime } from "@/lib/format";
import { groupDataGaps, KEY_SOURCES } from "@/lib/data-gaps";
import { summariseRegime } from "@/lib/analysis/regime-summary";
import { buildTraderView } from "@/lib/analysis/trader-view";
import { cn } from "@/lib/utils";
import { PayoffShape } from "./payoff-shape";
import {
  CONFIDENT_ENTRY_MIN,
  LEVEL_LABEL,
  clearsEntryBar,
  planConfidence,
  takeProfitConfidence,
  type Confidence,
  type ConfidenceLevel,
} from "@/lib/analysis/confidence";

const IMPACT_STYLE: Record<string, { label: string; className: string }> = {
  long: { label: "偏多", className: "bg-emerald-500/15 text-emerald-400" },
  short: { label: "偏空", className: "bg-red-500/15 text-red-400" },
  neutral: { label: "中性", className: "bg-neutral-700 text-neutral-300" },
};

/**
 * What the news actually said, and what the AI made of it.
 *
 * The sentiment score alone was already feeding the 新聞面 dimension, but the
 * headlines behind it and the reasoning over them were never shown — so a
 * number moved the grade and nobody could check it. Each takeaway links to the
 * headlines it was drawn from; the model cites by index into a list we supplied,
 * so a citation can never point at an article that doesn't exist.
 */
function NewsDigestCard({ digest }: { digest: NewsDigest }) {
  const tone =
    digest.score > 0.15 ? "text-emerald-400" : digest.score < -0.15 ? "text-red-400" : "text-neutral-400";
  return (
    <details className="rounded-xl border border-neutral-800 bg-neutral-900/40" open>
      <summary className="cursor-pointer list-none px-4 py-3">
        <span className="text-sm font-medium text-neutral-200">新聞重點</span>
        <span className="ml-2 text-xs text-neutral-500">
          {digest.headline_count} 則 · 情緒分{" "}
          <span className={`font-mono ${tone}`}>{digest.score.toFixed(2)}</span>
        </span>
      </summary>

      <div className="space-y-3 px-4 pb-4">
        <p className="text-xs leading-relaxed text-neutral-300">{digest.summary}</p>

        {digest.key_points.length > 0 && (
          <ul className="space-y-2">
            {digest.key_points.map((k, i) => {
              const style = IMPACT_STYLE[k.impact] ?? IMPACT_STYLE.neutral;
              return (
                <li key={i} className="border-l-2 border-neutral-700 pl-3">
                  <div className="flex items-start gap-2">
                    <span
                      className={`mt-0.5 shrink-0 rounded-full px-1.5 py-0.5 text-[11px] ${style.className}`}
                    >
                      {style.label}
                    </span>
                    <p className="text-xs leading-relaxed text-neutral-200">{k.point}</p>
                  </div>
                  {k.sources.length > 0 && (
                    <p className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-neutral-500">
                      依據：
                      {k.sources.map((idx) => {
                        const src = digest.sources[idx];
                        if (!src) return null;
                        return (
                          <a
                            key={idx}
                            href={src.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline hover:text-neutral-400"
                            title={src.headline}
                          >
                            [{idx}] {src.domain}
                          </a>
                        );
                      })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <details className="border-t border-neutral-800 pt-2">
          <summary className="cursor-pointer text-[11px] text-neutral-500 hover:text-neutral-400">
            看 {digest.sources.length} 則原始標題
          </summary>
          <ul className="mt-2 space-y-1.5">
            {digest.sources.map((s, i) => (
              <li key={i} className="text-[11px] leading-relaxed">
                <span className="font-mono text-neutral-500">[{i}]</span>{" "}
                <a
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-neutral-400 hover:text-neutral-200 hover:underline"
                >
                  {s.headline}
                </a>
                <span className="ml-1 text-neutral-500">
                  — {s.domain} · {s.datetime.slice(5, 16).replace("T", " ")}
                </span>
              </li>
            ))}
          </ul>
        </details>

        <p className="text-[11px] text-neutral-500">
          分析者：{digest.analyzed_by}。只根據上列標題推論，未補充標題以外的事實。
        </p>
      </div>
    </details>
  );
}

/**
 * 本次已套用的干涉 — required by the spec to show not just what was tightened
 * but which past stop-losses caused it, so the constraint is auditable rather
 * than mysterious.
 */
function Interventions({ items }: { items: AppliedIntervention[] }) {
  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium text-amber-300">本次已套用的干涉</h3>
        <Link href="/review" className="shrink-0 text-[11px] text-neutral-500 hover:text-neutral-300">
          看復盤 →
        </Link>
      </div>
      <p className="mb-2 text-[11px] leading-relaxed text-neutral-500">
        這些是因為過去的停損紀錄自動加嚴的條件。干涉只會降級或收緊，不會放寬。
      </p>
      <ul className="space-y-2">
        {items.map((item, i) => (
          <li key={i} className="border-l-2 border-amber-500/40 pl-3">
            <p className="text-xs text-neutral-200">
              {item.tag && <span className="font-mono text-amber-400">{item.tag} </span>}
              {item.effect}
            </p>
            <p className="mt-0.5 text-[11px] text-neutral-500">{item.evidence}</p>
            {item.triggered_by.length > 0 && (
              <p className="mt-0.5 text-[11px] text-neutral-500">
                觸發來源：{item.triggered_by.join("、")}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DataGaps({ gaps }: { gaps: string[] }) {
  const { missingKeys, keyRelated, other, stale, permanent, informational } = groupDataGaps(gaps);
  // The headline count covers only what someone could actually fix. Permanent
  // limitations are still listed, just not counted as warnings — a number that
  // can never reach zero is a number people stop reading.
  const actionable = keyRelated.length + other.length;
  return (
    <details className="rounded-xl border border-amber-500/30 bg-amber-500/5">
      <summary className="cursor-pointer list-none px-4 py-3 text-sm text-amber-400">
        {actionable > 0 ? `⚠ ${actionable} 項資料缺口` : "資料來源說明"}
        {missingKeys.length > 0 && (
          <span className="ml-1 text-amber-500/70">（{missingKeys.length} 個金鑰未設定）</span>
        )}
        {actionable === 0 && stale.length + permanent.length + informational.length > 0 && (
          <span className="ml-1 text-neutral-500">
            （{stale.length + permanent.length + informational.length} 項說明，無需處理）
          </span>
        )}
      </summary>
      <div className="space-y-4 px-4 pb-4">
        {missingKeys.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-amber-300">
              設定以下金鑰即可補上 {keyRelated.length} 項缺口
            </p>
            <ul className="space-y-1 text-xs text-amber-300/80">
              {missingKeys.map((k) => (
                <li key={k}>
                  <code className="text-amber-200">{k}</code>
                  {KEY_SOURCES[k] && <span className="text-amber-400/60"> — {KEY_SOURCES[k]}</span>}
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-[11px] text-amber-500/60">
              到{" "}
              <Link href="/settings" className="underline hover:text-amber-300">
                金鑰設定
              </Link>{" "}
              貼上即可，不用重新部署。
            </p>
          </div>
        )}
        {other.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-amber-300">本次取得失敗</p>
            {/* The list below is auxiliary sources — witnesses, yields, the
                calendar, AI narration. The tradable price has its own chain;
                when THAT fails the whole card says 休市/停更 instead of a
                bullet here. Without this line the section reads as "the price
                itself was not fetched", which is the one thing it never means. */}
            <p className="mb-1.5 text-[11px] leading-relaxed text-amber-300/50">
              這裡列的是輔助資料來源（對照報價、殖利率、財經日曆、AI 敘述等）。
              交易用的即時價格另有主鏈：若主鏈拿不到價，整張卡會標示休市或報價停更，
              而不是出現在這份清單裡 —— 看到這份清單時，價格本身是有拿到的。
            </p>
            <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-amber-300/70">
              {other.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
        {stale.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-neutral-400">
              資料不是即時（有拿到，只是舊的）
            </p>
            <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-neutral-500">
              {stale.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
        {informational.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-neutral-400">
              系統行為說明（規則照設計運作的紀錄，不是缺資料）
            </p>
            <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-neutral-500">
              {informational.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
        {permanent.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-neutral-400">
              先天限制（免費資料源就是沒有，不需處理）
            </p>
            <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-neutral-500">
              {permanent.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

/** True when the pipeline couldn't get a price at all (see buildNoPriceSignal). */
function hasNoPrice(signal: TradeSignal): boolean {
  return signal.entry_zone.low === 0 && signal.entry_zone.high === 0;
}


const CONFIDENCE_STYLE: Record<ConfidenceLevel, string> = {
  high: "bg-emerald-500/15 text-emerald-400",
  medium: "bg-amber-500/15 text-amber-400",
  low: "bg-neutral-700/60 text-neutral-400",
};

/**
 * Shows the number and the word, never one without the other.
 *
 * "中" alone hides that 45 and 69 are both 中; "62" alone reads as a
 * probability. Together they say what they are: a ranking with a threshold.
 */

/**
 * Which way the levels point.
 *
 * Repeated here rather than left to the card header because the two are far
 * apart on a phone: by the time you have scrolled to a stop of 1.35300 above an
 * entry of 1.34610, the 做空 that makes those numbers coherent is off-screen,
 * and a stop *above* the entry reads as a mistake instead of a short.
 */
function DirectionChip({ signal }: { signal: TradeSignal }) {
  if (signal.direction_tie) {
    return (
      <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-[11px] font-medium text-neutral-400">
        中性
      </span>
    );
  }
  const long = signal.direction === "long";
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-[11px] font-medium",
        long ? "bg-emerald-500/15 text-emerald-400" : "bg-red-500/15 text-red-400",
      )}
    >
      {long ? "做多 ▲" : "做空 ▼"}
    </span>
  );
}

function ConfidenceBadge({ c, compact = false }: { c: Confidence; compact?: boolean }) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 font-medium tabular-nums",
        compact ? "text-[11px]" : "text-[11px]",
        CONFIDENCE_STYLE[c.level],
      )}
    >
      {compact ? "" : "信心 "}
      {LEVEL_LABEL[c.level]} {c.score}
    </span>
  );
}

function PriceRow({
  label,
  value,
  detail,
  tone,
  confidence,
}: {
  label: string;
  value: string;
  detail: string;
  tone: "entry" | "sl" | "tp";
  confidence?: Confidence;
}) {
  return (
    <details className="group border-b border-neutral-800 last:border-0">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-2.5">
        <span className="flex items-center gap-2 text-sm text-neutral-400">
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              tone === "entry" && "bg-neutral-400",
              tone === "sl" && "bg-red-500",
              tone === "tp" && "bg-emerald-500",
            )}
          />
          {label}
          <span className="text-xs text-neutral-500 group-open:hidden">▾</span>
        </span>
        <span className="flex items-center gap-2">
          {confidence && <ConfidenceBadge c={confidence} compact />}
          <span
            className={cn(
              "text-right font-mono text-base font-semibold tabular-nums",
              tone === "sl" && "text-red-400",
              tone === "tp" && "text-emerald-400",
              tone === "entry" && "text-neutral-100",
            )}
          >
            {value}
          </span>
        </span>
      </summary>
      <div className="pb-3">
        <p className="whitespace-pre-line text-xs leading-relaxed text-neutral-500">{detail}</p>
        {confidence && (
          <ul className="mt-2 space-y-0.5 border-t border-neutral-800/60 pt-2 text-[11px] leading-relaxed text-neutral-500">
            {confidence.factors.map((f, i) => (
              <li key={i}>· {f}</li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

const PATTERN_STATUS: Record<
  NonNullable<TradeSignal["chart_patterns"]>[number]["status"],
  { label: string; className: string }
> = {
  confirmed: { label: "已確認", className: "bg-emerald-500/15 text-emerald-400" },
  broken_out: { label: "已突破待回踩", className: "bg-amber-500/15 text-amber-400" },
  forming: { label: "形成中", className: "bg-neutral-700 text-neutral-300" },
  failed: { label: "假突破", className: "bg-red-500/15 text-red-400" },
};

/**
 * 圖形交易 — the patterns on the chart and, more importantly, what each one is
 * still waiting for.
 *
 * Unconfirmed patterns are shown rather than filtered out. The rule is that a
 * break is not a trade until price retests and the level holds with volume, so
 * "頭肩底已突破，待回踩守住" is the single most useful line this card can
 * carry: it names a setup that is close, and it names the exact thing that has
 * to happen before it counts. Hiding it until it qualifies would mean the card
 * only ever shows patterns you have already missed.
 *
 * Every check is listed with its arithmetic, because the whole claim of this
 * section is that the verdict is reproducible.
 */
function ChartPatterns({ patterns }: { patterns: NonNullable<TradeSignal["chart_patterns"]> }) {
  if (patterns.length === 0) return null;
  const confirmed = patterns.filter((p) => p.status === "confirmed").length;

  return (
    <Section
      title={`圖形型態（${patterns.length}）`}
      defaultOpen={confirmed > 0}
      aside={
        confirmed > 0 ? (
          <span className="rounded px-1.5 py-0.5 text-[11px] font-medium bg-emerald-500/15 text-emerald-400">
            {confirmed} 個已確認
          </span>
        ) : (
          <span className="text-[11px] text-neutral-500">無已確認型態</span>
        )
      }
    >
      <ul className="flex flex-col gap-2.5">
        {patterns.map((p, i) => {
          const status = PATTERN_STATUS[p.status];
          return (
            <li key={i} className="rounded-lg border border-neutral-800 bg-neutral-950/50 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-neutral-200">{p.name}</span>
                <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", status.className)}>
                  {status.label}
                </span>
                <span className="text-[11px] text-neutral-500">
                  {p.timeframe}·{p.bars} 根·{p.kind === "reversal" ? "反轉" : p.kind === "continuation" ? "續勢" : "待定"}
                </span>
                <span
                  className={cn(
                    "ml-auto text-[11px]",
                    p.direction === "long" ? "text-emerald-400" : "text-red-400",
                  )}
                >
                  {p.direction === "long" ? "做多" : "做空"}
                </span>
              </div>

              <dl className="mt-2 grid grid-cols-3 gap-2">
                <div>
                  <dt className="text-[11px] text-neutral-500">頸線／邊界</dt>
                  <dd className="font-mono text-xs text-neutral-300">
                    {formatPrice(p.breakout_level)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-neutral-500">目標</dt>
                  <dd className="font-mono text-xs text-emerald-400/80">{formatPrice(p.target)}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-neutral-500">失效</dt>
                  <dd className="font-mono text-xs text-red-400/80">
                    {formatPrice(p.invalidation_level)}
                  </dd>
                </div>
              </dl>

              <ul className="mt-2 flex flex-col gap-0.5">
                {p.checks.map((c, j) => (
                  <li key={j} className="flex gap-1.5 text-[11px] leading-relaxed">
                    <span className={c.passed ? "text-emerald-500" : "text-neutral-500"}>
                      {c.passed ? "✓" : "○"}
                    </span>
                    <span className={c.passed ? "text-neutral-400" : "text-amber-500/80"}>
                      <span className="text-neutral-500">{c.label}：</span>
                      {c.detail}
                    </span>
                  </li>
                ))}
              </ul>

              <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-500">
                {p.note}
                <br />
                目標算法：{p.target_basis}
              </p>
            </li>
          );
        })}
      </ul>
      <p className="mt-2.5 text-[11px] leading-relaxed text-neutral-500">
        只有「已確認」的型態會影響評分、成為停損可錨定的結構、並把目標放進停利階梯。
        已突破但還沒回踩守住的，依規則不算可交易。
      </p>
    </Section>
  );
}

/**
 * The price every level below was computed from, and how long ago.
 *
 * Reported because the levels are only meaningful relative to it. A signal came
 * back with a long entry zone of 29,829–30,043 and a stop at 29,542 while the
 * instrument was trading 29,369 — already through the stop, before the trade
 * ever existed. Nothing on the card said what price the analysis had used, so
 * the only reading available was "the system told me to buy and it was instantly
 * wrong", when the truth was "these levels describe a market that has since
 * moved 1.9%".
 *
 * The entry zone is `analysis price ± 0.15×ATR` by construction, so its midpoint
 * *is* that price — no new field, no second source that could disagree with the
 * first.
 */
function AsOfNotice({ signal }: { signal: TradeSignal }) {
  const mid = (signal.entry_zone.low + signal.entry_zone.high) / 2;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  const ageMs = Date.now() - new Date(signal.generated_at).getTime();
  const hours = Number.isFinite(ageMs) ? ageMs / 3_600_000 : null;
  const age =
    hours === null
      ? ""
      : hours < 1
        ? `${Math.max(0, Math.round(hours * 60))} 分鐘前`
        : `${Math.round(hours)} 小時前`;
  // 4 hours is the refresh cycle; past it the levels describe a bar that has
  // closed and the whole set wants recomputing.
  const stale = hours !== null && hours >= 4;

  return (
    <p
      className={cn(
        "mb-2 rounded-lg px-3 py-1.5 text-[11px] leading-relaxed",
        stale ? "bg-amber-500/10 text-amber-400/90" : "text-neutral-500",
      )}
    >
      以下價位是用<span className="font-mono text-neutral-300">{formatPrice(mid)}</span>
      （分析當下價格，{age}）算出來的。
      {stale
        ? "已超過一個 H4 K 棒，市價若已離開這個區間，整組價位需要重新掃描才有效。"
        : "市價若已離開這個區間，整組價位就要重算。"}
    </p>
  );
}

/**
 * 休市 — analysed, but not announced, and not placeable.
 *
 * The system pushed "US30 做多 ▲ A+ 進場 53885.10" at 00:36 on a Sunday, into
 * an exchange that had been shut since Friday and would not reopen for a day
 * and a half. Knowing where the levels sit while the market is closed is worth
 * having — it is what Sunday preparation looks like — but the card has to say
 * which of the two it is, because the entry will not survive the weekly gap:
 * spot gold opened one session 2.4% above the previous close.
 */
function MarketClosed({ signal }: { signal: TradeSignal }) {
  if (!signal.market_closed) return null;
  return (
    <div className="rounded-xl border border-sky-500/40 bg-sky-500/5 p-4">
      <p className="text-sm font-medium text-sky-300">市場休市中 — 以下是分析，不是可下單的計畫</p>
      <p className="mt-1.5 text-xs leading-relaxed text-neutral-300">
        {signal.market_closed_reason}
      </p>
      <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
        價位仍然照算，開盤前可以先看。但開盤跳空常常直接越過進場區，
        真的要下單前務必重新掃描一次。
      </p>
    </div>
  );
}

/**
 * Why a signal that scored well is still no-trade.
 *
 * The card was showing "評等 no-trade（方向分 10、結構分 2、總分 12）未達可
 * 進場門檻 B" — which reads as a contradiction, because 12 points *is* an A by
 * the table it is quoting. The grade had been force-downgraded after scoring
 * (no anchorable stop, no target ahead, or an intervention), and the only trace
 * was one line buried among the data gaps.
 *
 * Shown as its own block rather than folded into the 觀望 box because it is a
 * different claim: the 觀望 box says what the rules decided, this says the
 * decision overrode the score and names what did it.
 */
function ForcedDowngrade({ signal }: { signal: TradeSignal }) {
  const scored = signal.graded_as;
  const reasons = signal.downgrades ?? [];
  if (!scored || scored === signal.grade || reasons.length === 0) return null;

  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
      <p className="text-sm text-amber-300">
        計分結果是 <span className="font-mono font-semibold">{scored}</span>
        （方向分 {signal.bias_score}、結構分 {signal.entry_structure_score}、總分{" "}
        {signal.total_score}），但被強制降為{" "}
        <span className="font-mono font-semibold">{signal.grade}</span>
      </p>
      <ul className="mt-2 space-y-1">
        {reasons.map((r, i) => (
          <li key={i} className="border-l-2 border-amber-500/40 pl-3 text-xs leading-relaxed text-neutral-300">
            {r}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
        分數說「證據夠強」，降級說「就算方向對，也沒有可以掛單的結構」。兩件事都成立時，
        沒有結構的那一邊贏 —— 沒有停損可以錨定的交易不是交易。
      </p>
    </div>
  );
}

/**
 * 參考價位, chosen the same way a traded plan is chosen.
 *
 * The block below this one lists the raw structures — entry zone, the nearest
 * protecting level, every target found. Useful, but it is a list of nearby
 * prices, and it was being read as a plan. This is the plan: one combination,
 * picked by the same ATR sizing screens, the same backtest, the same hit-rate
 * floor and the same expectancy ranking the traded signal goes through. The
 * only thing that differs is that nobody is recommending it.
 */
/**
 * 一眼看到結論 — the verdict, its three prices, and the single reason.
 *
 * The card is a stack of ten bordered boxes that all look alike, so the one
 * thing the reader came for — do I act, and at what price — was the same
 * weight as the trend-efficiency footnote. This is the answer, first, big:
 * enter with its levels, or wait with the reason it is waiting, or the
 * honest statement that there is nothing here at all.
 */
function VerdictStrip({ signal }: { signal: TradeSignal }) {
  const plan = signal.trade_plan;
  const entering = plan.stance === "enter" && plan.entry !== null;
  const ref = signal.reference_plan;

  if (entering) {
    return (
      <div className="mt-3 rounded-lg border border-emerald-500/40 bg-emerald-500/[0.07] px-3 py-2.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-lg font-bold text-emerald-300">進場</span>
          <span className="text-sm text-emerald-400/90">
            {signal.direction === "long" ? "做多 ▲" : "做空 ▼"}
          </span>
          {plan.risk_reward !== null && (
            <span className="ml-auto font-mono text-xs text-neutral-400">
              風報比 1:{plan.risk_reward}
            </span>
          )}
        </div>
        <div className="mt-2 flex gap-4">
          {[
            ["進場", plan.entry, "text-neutral-100"],
            ["停損", plan.stop_loss, "text-red-400"],
            ["停利", plan.take_profit, "text-emerald-400"],
          ].map(([label, price, tone]) => (
            <div key={label as string}>
              <p className="text-[11px] text-neutral-500">{label as string}</p>
              <p className={cn("font-mono text-base font-bold tabular-nums", tone as string)}>
                {typeof price === "number" ? formatPrice(price) : "—"}
              </p>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const isNoTrade = signal.grade === "no-trade";
  return (
    <div
      className={cn(
        "mt-3 rounded-lg border px-3 py-2.5",
        isNoTrade
          ? "border-neutral-700 bg-neutral-800/40"
          : "border-amber-500/40 bg-amber-500/[0.06]",
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span
          className={cn(
            "text-lg font-bold",
            isNoTrade ? "text-neutral-300" : "text-amber-300",
          )}
        >
          {isNoTrade ? "無交易" : "觀望"}
        </span>
        <span className="text-xs text-neutral-400">
          {isNoTrade ? "評等未達進場門檻" : "分析成立，但現在不進場"}
        </span>
      </div>
      {plan.wait_for && (
        <p className="mt-1.5 text-xs leading-relaxed text-neutral-300">
          <span className="text-neutral-500">要等的是：</span>
          {plan.wait_for}
        </p>
      )}
      {ref && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-500">
          {ref.vetoed ? "⚠ 未通過審查、僅紙上追蹤" : "參考價位"}：
          <span className="font-mono text-neutral-300"> {formatPrice(ref.entry)}</span>
          <span className="text-neutral-500"> / 損 </span>
          <span className="font-mono text-red-400/80">{formatPrice(ref.stop_loss)}</span>
          <span className="text-neutral-500"> / 利 </span>
          <span className="font-mono text-emerald-400/80">{formatPrice(ref.take_profit)}</span>
        </p>
      )}
    </div>
  );
}

function ReferencePlan({ signal }: { signal: TradeSignal }) {
  const ref = signal.reference_plan;
  if (!ref) return null;
  const bt = ref.backtest;
  const hit = bt?.hitRate ?? null;

  const vetoed = ref.vetoed === true;
  return (
    <div
      className={cn(
        "rounded-xl border p-4",
        vetoed
          ? "border-dashed border-amber-500/30 bg-amber-500/[0.02]"
          : "border-neutral-800 bg-neutral-900/40",
      )}
    >
      <div className="mb-2 flex flex-wrap items-baseline gap-2">
        <span className="text-sm font-medium text-neutral-200">若要做，會是這一組</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[11px]",
            vetoed ? "bg-amber-500/15 text-amber-400" : "bg-neutral-800 text-neutral-400",
          )}
        >
          {vetoed ? "未通過審查・僅紙上追蹤" : "非建議進場"}
        </span>
        <span className="ml-auto font-mono text-xs text-neutral-400">1:{ref.risk_reward}</span>
      </div>
      {vetoed && ref.vetoNote && (
        <p className="mb-2 rounded-lg bg-amber-500/[0.06] px-2.5 py-2 text-[11px] leading-relaxed text-amber-300/90">
          ⚠ 系統<span className="font-medium">不建議</span>進場：{ref.vetoNote}
          <br />
          <span className="text-amber-400/70">
            這組價位仍會被定時監控追蹤到停損或停利，結果記入
            <span className="text-amber-300">紙上追蹤</span>
            ——目的是回頭檢驗「門檻擋掉的交易，實際上是賺是賠」。門檻擋錯了，數字會說話。
          </span>
        </p>
      )}

      <dl className="grid grid-cols-3 gap-2">
        <div>
          <dt className="text-[11px] text-neutral-500">進場</dt>
          <dd className="font-mono text-sm text-neutral-200">{formatPrice(ref.entry)}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-neutral-500">停損</dt>
          <dd className="font-mono text-sm text-red-400/80">{formatPrice(ref.stop_loss)}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-neutral-500">停利</dt>
          <dd className="font-mono text-sm text-emerald-400/80">{formatPrice(ref.take_profit)}</dd>
        </div>
      </dl>

      {hit !== null && bt && (
        <p className="mt-2 text-[11px] leading-relaxed text-neutral-400">
          本地回測 <span className="font-mono text-neutral-200">{Math.round(hit * 100)}%</span>{" "}
          勝率（{bt.resolved} 次中 {bt.wins} 勝）
          {bt.expectancyR !== null && (
            <>
              ，每單位風險期望{" "}
              <span
                className={cn(
                  "font-mono",
                  bt.expectancyR > 0 ? "text-emerald-400" : "text-red-400",
                )}
              >
                {bt.expectancyR > 0 ? "+" : ""}
                {bt.expectancyR}R
              </span>
            </>
          )}
        </p>
      )}
      {bt && (
        <PayoffShape
          className="mt-2"
          avgWinR={bt.avgWinR}
          avgLossR={bt.avgLossR}
          payoffRatio={bt.payoffRatio}
          scratches={bt.scratches}
        />
      )}

      <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-500">
        {ref.entry_reason}｜停損：{ref.stop_reason}｜停利：{ref.target_reason}
      </p>
      <p className="mt-1 text-[11px] leading-relaxed text-neutral-500">{ref.basis}</p>
    </div>
  );
}

/**
 * 技術指標明細 — every technical reading with its number and its verdict.
 *
 * The values were always computed (EMA20/50/200, RSI, MACD histogram, the
 * swing structure) and always stored in the bias items' evidence — but they
 * only surfaced inside the collapsed 全部因子 list, mixed with five other
 * dimensions. The question the card kept failing to answer was the simplest
 * one: "所以 RSI 現在多少？" This section answers it, always visible, one row
 * per indicator: the verdict as a chip, the reading as the headline, and the
 * raw numbers underneath so the verdict can be checked.
 *
 * Weight-0 rows are readings that testify without voting (an RSI of 55 is a
 * fact, not a thesis) — shown dimmer, and labelled as such rather than hidden,
 * because "the indicator is neutral" and "the indicator wasn't computed" must
 * never look the same.
 */
/**
 * 市況與價格行為 — the readings that decide, promoted out of the flat list.
 *
 * Every technical reading used to land in one undifferentiated list of
 * seventeen, where a Spring at a named support (the highest-conviction
 * price-action signal this engine produces, weight 2) sat between an RSI
 * number that votes nothing and a dedupe note. The list is still there below;
 * this lifts the four readings a trader actually decides on — what regime we
 * are in, how good the trend is, whether a level was just defended, and
 * where the untraded gaps sit — into one strip at the top.
 *
 * Selection is by *matching what the analyzers emit*, not by index or order:
 * an analyzer that stops emitting one of these leaves a hole here rather than
 * mislabelling whatever took its place. Everything is optional and every
 * field is read defensively — this component renders stored signals written
 * by older builds, which is exactly how a detail page went to a black screen
 * once before.
 */
/**
 * 實驗室已採用條件 — the measured requirement, and whether it holds right now.
 *
 * Shown next to the plan rather than buried with the research because it is
 * the one gate whose threshold came from counting instead of arguing, and
 * because a trade being withheld needs a visible reason. When it blocked the
 * entry, the block says so in amber and prints the numbers the combination was
 * adopted on — so the cost of the gate is as legible as its benefit.
 */
function LabGateCard({ gate }: { gate: NonNullable<TradeSignal["lab_gate"]> }) {
  const tone = gate.blocked
    ? "border-amber-500/40 bg-amber-500/5"
    : gate.met
      ? "border-emerald-500/30 bg-emerald-500/5"
      : "border-neutral-800 bg-neutral-900/40";
  return (
    <div className={cn("rounded-xl border p-3", tone)}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-neutral-200">實驗室已採用條件</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[11px]",
            gate.met ? "bg-emerald-500/15 text-emerald-400" : "bg-amber-500/15 text-amber-400",
          )}
        >
          {gate.met ? "全數成立" : gate.blocked ? "未成立，已擋下進場" : "未成立"}
        </span>
      </div>

      {gate.unevaluable ? (
        <p className="text-xs leading-relaxed text-amber-400">{gate.unevaluable}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {gate.checks.map((c) => (
            <li key={c.id} className="flex items-start gap-2 text-xs">
              <span className={c.met ? "text-emerald-400" : "text-neutral-500"}>
                {c.met ? "✓" : "✗"}
              </span>
              <span className={c.met ? "text-neutral-300" : "text-neutral-500"}>{c.label}</span>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
        採用依據：樣本內 {gate.in_sample_trades} 筆勝率{" "}
        {Math.round(gate.in_sample_hit_rate * 100)}%、樣本外 {gate.out_of_sample_trades} 筆勝率{" "}
        {Math.round(gate.out_of_sample_hit_rate * 100)}%（
        {gate.adopted_at.slice(0, 10)} 於實驗室採用）。
        這個條件只會擋下交易，不會放行任何原本不成立的交易。
      </p>
    </div>
  );
}

function MarketRegime({ items }: { items: BiasItem[] }) {
  const r = summariseRegime(items);
  if (!r.hasAny) return null;

  const toneClass = (t: "long" | "short" | "neutral") =>
    t === "long" ? "text-emerald-400" : t === "short" ? "text-red-400" : "text-neutral-400";

  const cells: Array<{ title: string; cell: typeof r.structure; mono?: boolean }> = [
    { title: "日線結構", cell: r.structure },
    { title: "趨勢品質 ER", cell: r.efficiency, mono: true },
    { title: "週線方向", cell: r.weekly },
    { title: "均線排列", cell: r.emaStack },
  ];

  return (
    <Card>
      <CardContent className="p-4 pt-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <p className="text-sm font-medium text-neutral-300">市況與價格行為</p>
          <span className="text-[11px] text-neutral-500">先看這裡，再看細項</span>
        </div>

        <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {cells.map(({ title, cell, mono }) => (
            <div key={title} className="rounded-lg border border-neutral-800 bg-neutral-950/50 p-2.5">
              <dt className="text-[11px] text-neutral-500">{title}</dt>
              <dd
                className={cn(
                  "mt-0.5 text-sm font-medium",
                  mono ? "font-mono text-neutral-200" : toneClass(cell.tone),
                )}
              >
                {cell.label}
              </dd>
              {cell.detail && (
                <dd className="mt-0.5 text-[11px] leading-relaxed text-neutral-500">{cell.detail}</dd>
              )}
            </div>
          ))}
        </dl>

        {/* 假突破 gets its own band: it is the only weight-2 price-action
            verdict here, and a grid cell would undersell the one reading
            that says a level was actually defended. */}
        {r.falseBreak && (
          <div
            className={cn(
              "mt-3 rounded-lg border p-2.5",
              r.falseBreak.tone === "long"
                ? "border-emerald-500/40 bg-emerald-500/5"
                : "border-red-500/40 bg-red-500/5",
            )}
          >
            <p
              className={cn(
                "text-xs font-medium",
                r.falseBreak.tone === "long" ? "text-emerald-300" : "text-red-300",
              )}
            >
              ⚑ {r.falseBreak.factor}
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-neutral-400">
              {r.falseBreak.evidence}
            </p>
          </div>
        )}

        {r.gaps && (
          <div className="mt-3 rounded-lg border border-neutral-800 bg-neutral-950/50 p-2.5">
            <p className="text-[11px] leading-relaxed text-neutral-400">▤ {r.gaps.factor}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-neutral-500">{r.gaps.evidence}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}


/**
 * 頂級交易員視角 — what a desk would write down before touching the ticket.
 *
 * Deliberately above 新聞重點: news is an input, and a professional reads
 * their own thesis first so the headlines are judged against it rather than
 * the other way round. Everything here traces to a number elsewhere on the
 * card — see lib/analysis/trader-view.ts for why it is composed rather than
 * generated.
 */
/**
 * 論點 — the reasoning, the playbook, and the invalidation list.
 *
 * The card used to show conclusions and scores; a reader could not follow
 * "because A and B, therefore C, unless D". This is the D and the therefore.
 * Absent on rows written before the thesis existed — the card simply omits
 * the section rather than pretending.
 */
function ThesisCard({ signal }: { signal: TradeSignal }) {
  const t = signal.thesis;
  if (!t) return null;
  const p = t.playbook;

  return (
    <div className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-4">
      <div className="mb-3 flex flex-wrap items-baseline gap-2">
        <span className="text-sm font-medium text-neutral-200">分析論點</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[11px]",
            p.regime === "trending"
              ? "bg-emerald-500/15 text-emerald-400"
              : p.regime === "ranging"
                ? "bg-sky-500/15 text-sky-400"
                : "bg-neutral-800 text-neutral-400",
          )}
        >
          {p.regimeLabel}
        </span>
        <span className="text-[11px] text-neutral-400">打法：{p.label}</span>
      </div>

      {p.fightsRegime && p.fightNote && (
        <p className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-2.5 py-2 text-[11px] leading-relaxed text-amber-300">
          ⚠ {p.fightNote}
        </p>
      )}

      {/* 推理過程：ordered, each step carrying its own evidence. */}
      <ol className="flex flex-col gap-2.5">
        {t.reasoning.map((s) => (
          <li key={s.step} className="border-l-2 border-neutral-700 pl-3">
            <p className="text-[11px] text-neutral-500">{s.step}</p>
            <p className="mt-0.5 text-xs font-medium leading-relaxed text-neutral-200">{s.claim}</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {s.evidence.map((e, i) => (
                <li key={i} className="text-[11px] leading-relaxed text-neutral-500">
                  · {e}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      {/* 情境折扣：which votes this market discounts, and why. */}
      {t.convictionPenalty > 0 && (
        <details className="mt-3 border-t border-neutral-800 pt-3">
          <summary className="cursor-pointer text-xs text-neutral-400 hover:text-neutral-200">
            情境折扣：淨分 {t.rawBias} → {t.adjustedBias}
            <span className="ml-2 text-[11px] text-amber-400/80">
              −{t.convictionPenalty}
            </span>
          </summary>
          <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
            六個面向不是平行相加：落後三天的部位資料在剛起的趨勢裡系統性站錯邊，
            日線級別的利差若與盤面相反多半已反映在價格上，沒有排程數據推動的新聞情緒衰減得快。
            下面列出這個市場對每一票的折扣與理由。
          </p>
          <ul className="mt-2 flex flex-col gap-1.5">
            {t.conditional
              .filter((c) => c.multiplier !== 1 && c.raw !== 0)
              .map((c, i) => (
                <li key={i} className="text-[11px] leading-relaxed">
                  <span className="text-neutral-300">
                    {c.dimension} ×{c.multiplier}
                  </span>
                  <span className="font-mono text-neutral-500">
                    {" "}
                    {c.raw} → {c.effective}
                  </span>
                  <br />
                  <span className="text-neutral-500">{c.why}</span>
                </li>
              ))}
          </ul>
        </details>
      )}

      {/* 反證條件 — written before the position exists, on purpose. */}
      {t.invalidations.length > 0 && (
        <div className="mt-3 border-t border-neutral-800 pt-3">
          <p className="mb-1.5 text-xs text-neutral-400">
            什麼會證明這個論點看錯
            <span className="ml-2 text-[11px] text-neutral-500">
              進場前先寫下來，進場後心會自己談判
            </span>
          </p>
          <ul className="flex flex-col gap-1.5">
            {t.invalidations.map((inv, i) => (
              <li key={i} className="text-[11px] leading-relaxed">
                <span className="text-red-400/80">✕ {inv.trigger}</span>
                <br />
                <span className="text-neutral-500">{inv.meaning}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TraderViewCard({ signal }: { signal: TradeSignal }) {
  const view = buildTraderView(signal);
  const convictionLabel = { high: "高", medium: "中", low: "低" }[view.conviction];
  const convictionTone = {
    high: "bg-emerald-500/15 text-emerald-400",
    medium: "bg-sky-500/15 text-sky-400",
    low: "bg-neutral-700/60 text-neutral-300",
  }[view.conviction];

  // **粗體** in the composed lines, rendered without a markdown dependency.
  const withBold = (text: string) =>
    text.split(/\*\*(.+?)\*\*/g).map((part, i) =>
      i % 2 === 1 ? (
        <span key={i} className="font-medium text-neutral-200">
          {part}
        </span>
      ) : (
        <span key={i}>{part}</span>
      ),
    );

  const stanceStyle: Record<string, string> = {
    多: "bg-emerald-500/15 text-emerald-400",
    空: "bg-red-500/15 text-red-400",
    中性: "bg-neutral-700/60 text-neutral-400",
  };

  return (
    <Card>
      <CardContent className="p-4 pt-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-neutral-200">頂級交易員視角</p>
          <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", convictionTone)}>
            信心 {convictionLabel}
          </span>
          <span className="ml-auto text-[11px] text-neutral-500">
            以下每一句都對應卡片上的具體數字，非模型自由發揮
          </span>
        </div>

        <p className="mb-3 rounded-lg border border-neutral-800 bg-neutral-950/60 p-2.5 text-xs leading-relaxed text-neutral-100">
          {view.headline}
        </p>

        {view.thesis.length > 0 && (
          <div className="mb-3">
            <p className="mb-1 text-[11px] text-neutral-500">我的判斷依據</p>
            <ul className="flex flex-col gap-1.5">
              {view.thesis.map((t, i) => (
                <li key={i} className="text-[11px] leading-relaxed text-neutral-400">
                  {withBold(t)}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mb-3">
          <p className="mb-1 text-[11px] text-neutral-500">操作方式</p>
          <ul className="flex flex-col gap-1.5">
            {view.execution.map((t, i) => (
              <li key={i} className="text-[11px] leading-relaxed text-neutral-400">
                {withBold(t)}
              </li>
            ))}
          </ul>
        </div>

        {/* The line amateurs leave out. */}
        <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5">
          <p className="mb-0.5 text-[11px] font-medium text-amber-300">什麼會證明我錯</p>
          <p className="text-[11px] leading-relaxed text-amber-400/80">{view.invalidation}</p>
        </div>

        <div className="mb-3">
          <p className="mb-1 text-[11px] text-neutral-500">我擔心的地方</p>
          <ul className="flex flex-col gap-1">
            {view.risks.map((t, i) => (
              <li key={i} className="text-[11px] leading-relaxed text-neutral-500">
                · {t}
              </li>
            ))}
          </ul>
        </div>

        {view.macro.length > 0 && (
          <details className="border-t border-neutral-800 pt-2.5">
            <summary className="cursor-pointer list-none text-[11px] text-neutral-400">
              影響市場的宏觀因素（{view.macro.length}）—— 每項都標明偏多或偏空
            </summary>
            <ul className="mt-2 flex flex-col gap-1.5">
              {view.macro.map((m, i) => (
                <li key={i} className="rounded-lg border border-neutral-800 bg-neutral-950/50 p-2">
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 text-[11px] leading-relaxed text-neutral-300">
                      <span className="mr-1.5 text-neutral-500">{m.dimension}</span>
                      {m.name}
                    </p>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium",
                        stanceStyle[m.stance] ?? stanceStyle["中性"],
                      )}
                    >
                      {m.stance}
                      {m.weight > 0 ? ` ×${m.weight}` : "（不計分）"}
                    </span>
                  </div>
                  {m.note && (
                    <p className="mt-0.5 font-mono text-[11px] leading-relaxed text-neutral-500">
                      {m.note}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

function TechnicalDetails({ items }: { items: BiasItem[] }) {
  const tech = items.filter((b) => b.dimension === "技術面");
  if (tech.length === 0) return null;
  const verdict = (b: BiasItem) =>
    b.direction === "long"
      ? { label: b.weight > 0 ? `偏多 ×${b.weight}` : "偏多", cls: "bg-emerald-500/15 text-emerald-400" }
      : b.direction === "short"
        ? { label: b.weight > 0 ? `偏空 ×${b.weight}` : "偏空", cls: "bg-red-500/15 text-red-400" }
        : { label: "中性", cls: "bg-neutral-700/60 text-neutral-400" };
  return (
    <Card>
      <CardContent className="p-4 pt-4">
        <div className="mb-1 flex items-baseline justify-between gap-2">
          <p className="text-sm font-medium text-neutral-300">技術指標明細</p>
          <span className="text-[11px] text-neutral-500">{tech.length} 項讀數</span>
        </div>
        <p className="mb-3 text-[11px] leading-relaxed text-neutral-500">
          每項指標的當前數據與結論。標「中性」且無權重的是純讀數 — 有算、有看，只是不構成方向依據。
        </p>
        <ul className="flex flex-col gap-2">
          {tech.map((b, i) => {
            const v = verdict(b);
            const quiet = b.weight === 0;
            return (
              <li
                key={i}
                className={cn(
                  "rounded-lg border border-neutral-800 bg-neutral-950/50 p-2.5",
                  quiet && "opacity-75",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-xs leading-relaxed text-neutral-200">{b.factor}</p>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium",
                      v.cls,
                    )}
                  >
                    {v.label}
                  </span>
                </div>
                <p className="mt-1 font-mono text-[11px] leading-relaxed text-neutral-500">
                  {b.evidence}
                </p>
                <p className="mt-0.5 text-[11px] text-neutral-500">{b.source}</p>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

/**
 * 學習狀態 — the lab, the stop-loss learning, the context record and the
 * dimension learning, each on one line, each linked to where its detail
 * lives. These used to be four separate boxes scattered down the card, and
 * three of them empty most of the time — which read as "nothing is linked"
 * even while the gates were running. One strip says what is connected,
 * what it is doing to THIS signal, and what is still accumulating.
 */
function LearningStrip({ signal }: { signal: TradeSignal }) {
  const gate = signal.lab_gate;
  const fe = signal.forward_evidence;
  const labLine = gate
    ? gate.health?.probation
      ? `已採用條件進入觀察期（採用後 ${gate.health.resolved} 筆期望值 ${gate.health.expectancyR}R），本次不作閘門`
      : gate.unevaluable
        ? "已採用條件無法檢查（K 棒不足）"
        : gate.met
          ? `已採用條件全數成立（${gate.labels.join("＋")}）→ 投票 +2`
          : gate.blocked
            ? `已採用條件未成立（${gate.checks.filter((c) => !c.met).map((c) => c.label).join("、")}）→ 擋下進場`
            : `已採用條件未成立（${gate.checks.filter((c) => !c.met).map((c) => c.label).join("、")}）`
    : "尚未採用任何條件 → 到實驗室驗證並採用，成立時投票、不成立時擋單";
  // 依行情分類 — the adopted combination's record in today's market type.
  const regimeLine = gate?.regime
    ? gate.regime.verdict === "no-edge"
      ? `｜${gate.regime.label}行情實測無優勢（${gate.regime.trades} 筆，${gate.regime.expectancyR}R），本行情不採用`
      : gate.regime.verdict === "edge"
        ? `｜${gate.regime.label}行情實測 ${gate.regime.trades} 筆 ${gate.regime.expectancyR}R`
        : `｜${gate.regime.label}行情樣本 ${gate.regime.trades} 筆，不足以分行情判斷`
    : "";
  const feLine = fe
    ? `前進證據：${fe.supporting.length} 條支持、${fe.opposing.length} 條反對（${fe.verifiedCount} 條已驗證）→ 計入信心度`
    : "前進證據：帳本累積中（每個條件各自紙上下單，滿 20 筆結算後生效）";
  const interventions = signal.interventions;
  const ivLine =
    interventions.length > 0
      ? `干涉 ${interventions.length} 項生效：${interventions.map((i) => (i.tag ? `${i.tag} ` : "") + i.effect).join("；")}`
      : "尚無干涉：近 30 筆內沒有原因達到觸發門檻（≥3 次且 severity ≥3）";
  const ctx = signal.context_record;
  const ctxLine = ctx && ctx.lines.length > 0 ? ctx.lines.slice(0, 3).join("｜") : "情境實績累積中（同情境滿 12 筆真實交易後生效）";
  const dl = signal.dimension_learning;
  const dimLine = dl && dl.scaled.length > 0 ? `${dl.scaled.join("、")} 無預測力，權重減半` : "六面向準確率累積中（同向滿 12 筆後自動調權）";

  const Row = ({ label, href, text, tone }: { label: string; href: string; text: string; tone?: "warn" | "bad" | "good" }) => (
    <li className="flex gap-2 text-[11px] leading-relaxed">
      <Link href={href} className="w-16 shrink-0 text-neutral-500 hover:text-neutral-300">
        {label} →
      </Link>
      <span className={tone === "bad" ? "text-red-300" : tone === "warn" ? "text-amber-300" : tone === "good" ? "text-emerald-300" : "text-neutral-300"}>
        {text}
      </span>
    </li>
  );

  return (
    <div className="rounded-xl border border-neutral-800 bg-neutral-900/40 p-3">
      <p className="mb-1.5 text-xs font-medium text-neutral-200">學習狀態 — 這筆訊號被什麼修正過</p>
      <ul className="flex flex-col gap-1">
        <Row label="實驗室" href="/lab" text={labLine + regimeLine} tone={gate?.blocked ? "warn" : gate?.met ? "good" : undefined} />
        <Row label="前進證據" href="/lab" text={feLine} />
        <Row label="止損學習" href="/review" text={ivLine} tone={interventions.length > 0 ? "warn" : undefined} />
        <Row label="情境實績" href="/review" text={ctx?.veto ? `否決：${ctx.reason}` : ctxLine} tone={ctx?.veto ? "bad" : undefined} />
        <Row label="面向學習" href="/review" text={dimLine} tone={dl && dl.scaled.length > 0 ? "warn" : undefined} />
      </ul>
    </div>
  );
}

function Section({
  title,
  children,
  defaultOpen = false,
  aside,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  /** Rendered top-right of the header, on the same line as the title. */
  aside?: React.ReactNode;
}) {
  return (
    <Card>
      <details open={defaultOpen}>
        <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 text-sm font-medium text-neutral-300">
          <span>{title}</span>
          {aside && <span className="ml-auto shrink-0">{aside}</span>}
        </summary>
        <div className="px-4 pb-4">{children}</div>
      </details>
    </Card>
  );
}

export function SignalCard({ signal }: { signal: TradeSignal }) {
  const isNoTrade = signal.grade === "no-trade";
  // Computed once and threaded into each target, so every per-target number
  // demonstrably starts from the same base rather than being derived twice.
  // Prefer the stored score: it is the one the entry gate actually used.
  // Recomputing would differ, because withdrawing a plan empties fields the
  // score reads. Older stored signals have none, so fall back to computing.
  const overallConfidence: Confidence = signal.confidence ?? planConfidence(signal);
  const tradeable = clearsEntryBar(overallConfidence.score);
  /**
   * Whether any price on this card was *chosen* rather than merely computed.
   *
   * A plan that enters has been through every screen. 參考價位 has been through
   * the same selection at a lower bar. Anything else is raw structure, and raw
   * structure must not be displayed as a price list — see the block below.
   */
  const showLevels =
    (tradeable && signal.trade_plan.stance === "enter") || signal.reference_plan != null;
  /**
   * The one set of levels this card is actually about.
   *
   * Null only when the plan entered and therefore已 has its own block above.
   * Everything else on the card must agree with this — a second entry price
   * further down the same card is not extra information, it is a contradiction
   * the reader has to resolve at the moment they are least able to.
   */
  const inForce = signal.reference_plan
    ? {
        entry: signal.reference_plan.entry,
        stopLoss: signal.reference_plan.stop_loss,
        takeProfit: signal.reference_plan.take_profit,
        entryReason: `${signal.reference_plan.entry_reason}\n選法：${signal.reference_plan.basis}`,
        stopReason: signal.reference_plan.stop_reason,
        targetReason: signal.reference_plan.target_reason,
      }
    : null;
  const noPrice = hasNoPrice(signal);
  const entryLabel = noPrice
    ? "無資料"
    : signal.entry_zone.low === signal.entry_zone.high
      ? formatPrice(signal.entry_zone.low)
      : `${formatPrice(signal.entry_zone.low)} – ${formatPrice(signal.entry_zone.high)}`;

  return (
    <div className="flex flex-col gap-3">
      {/* Headline: symbol, direction, grade. */}
      <Card>
        <CardContent className="p-4 pt-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-xl font-bold text-neutral-100">{signal.symbol}</h2>
              <p className="mt-0.5 text-xs text-neutral-500">
                {formatTime(signal.generated_at)} ·{" "}
                {/* A tie means the weighted factors cancelled out. `direction`
                    still carries a value because the geometry needs one, but
                    presenting it as a call would be inventing a view. */}
                <span
                  className={
                    signal.direction_tie
                      ? "text-neutral-400"
                      : signal.direction === "long"
                        ? "text-emerald-400"
                        : "text-red-400"
                  }
                >
                  {signal.direction_tie
                    ? "中性（多空因子相抵，無方向）"
                    : signal.direction === "long"
                      ? "做多"
                      : "做空"}
                </span>
              </p>
            </div>
            <GradeBadge grade={signal.grade} />
          </div>

          {/* 結論先講 — the verdict at the top, in the size a verdict
              deserves. It used to live only in the plan card further down,
              so the answer to "what do I do" arrived after a screenful of
              scores and chips. Same fields, read once. */}
          <VerdictStrip signal={signal} />

          <div className="mt-3 flex items-center justify-between text-xs text-neutral-500">
            <span>
              方向分 <span className="font-mono text-neutral-300">{signal.bias_score}</span>
              <span className="mx-1.5 text-neutral-500">+</span>
              結構分 <span className="font-mono text-neutral-300">{signal.entry_structure_score}</span>
            </span>
            <span>
              總分 <span className="font-mono text-base text-neutral-100">{signal.total_score}</span>
            </span>
          </div>
        </CardContent>
      </Card>

      <MarketClosed signal={signal} />

      <ForcedDowngrade signal={signal} />

      {/* The answer: one entry, one stop, one target. */}
      <TradePlanCard plan={signal.trade_plan} backtest={signal.plan_backtest} evidence={levelEvidence(signal)} />

      {/* 執行單 — the plan as the orders a broker ticket takes, with the
          steps that follow. Only under a plan that enters. */}
      <OrderTicket signal={signal} />

      {/* 這筆該下多少 — only under a plan that actually enters. Sizing a
          non-recommendation would invite trading it. */}
      {signal.trade_plan.stance === "enter" &&
        signal.trade_plan.entry !== null &&
        signal.trade_plan.stop_loss !== null && (
          <PositionSizing
            symbol={signal.symbol}
            direction={signal.direction}
            entry={signal.trade_plan.entry}
            stopLoss={signal.trade_plan.stop_loss}
          />
        )}

      {/* 進場前七關 — 背景／方向／位置／觸發／失效／出場／檢討, each
          answered from this signal's own fields. The reader sees in one
          row which step the plan clears and which it does not, and opens
          the row for the evidence. */}
      <EntryChecklistStrip signal={signal} />

      {/* 量化與訂單流 — the instrument in numbers and who was pushing on
          the bars, beside the checklist they feed. */}
      <QuantFlowCard signal={signal} />

      {/* 大戶動向・財報・盤面 — who holds and who is moving, the earnings
          calendar, and US market internals. */}
      <MarketDepthCard signal={signal} />

      {/* 成交量分布 — POC, value area, shape, tails, naked POCs. */}
      <VolumeProfileCard signal={signal} />

      {/* 學習狀態 — one strip: lab, stop-loss learning, context, dimensions.
          Detail for each lives on /lab and /review; the gate's own checklist
          and the applied interventions are kept below, collapsed. */}
      <LearningStrip signal={signal} />

      {/* 論點在最前面：行情性質決定打法，打法決定價位怎麼挑。讀者要能跟著
          「因為 A 且 B，所以 C，除非 D」走一遍，而不是只看到分數。 */}
      <ThesisCard signal={signal} />

      {/* 深入分析 — everything below is the working behind the verdict:
          the trader's view, the news, the full levels, regime, patterns,
          technical readings, the six dimensions, the AI narrative, the
          structures, every factor. It stays, collapsed: the card above
          already answered what to do and why, and a reader who wants the
          working opens it. */}
      <Section title="深入分析（交易員視角、新聞、完整價位、結構、六面向、全部因子）">
      <div className="flex flex-col gap-3">
      {signal.lab_gate && <LabGateCard gate={signal.lab_gate} />}
      {signal.interventions.length > 0 && <Interventions items={signal.interventions} />}

      {/* 頂級交易員視角在新聞之上：新聞是輸入，先有自己的看法才有判斷新聞的標準。 */}
      <TraderViewCard signal={signal} />

      {signal.news_digest && <NewsDigestCard digest={signal.news_digest} />}

      <Section
        title={tradeable ? "完整價位與分批出場" : "參考價位（未達可交易門檻）"}
        aside={
          <span className="flex items-center gap-1.5">
            <DirectionChip signal={signal} />
            <ConfidenceBadge c={overallConfidence} />
          </span>
        }
      >
        {!tradeable && !isNoTrade && (
          <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2">
            <p className="text-xs text-amber-400">
              方向{" "}
              {signal.direction_tie ? "中性" : signal.direction === "long" ? "做多" : "做空"}
              ，信心度 {overallConfidence.score}，未達可交易門檻 {CONFIDENT_ENTRY_MIN}。
              以下價位是分析算出的真實結構，可以拿來掛單觀察，但這不是建議進場。
            </p>
            <ul className="mt-1.5 space-y-0.5 text-[11px] leading-relaxed text-amber-500/70">
              {overallConfidence.factors.map((f, i) => (
                <li key={i}>· {f}</li>
              ))}
            </ul>
          </div>
        )}
        {isNoTrade && (
          <p className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {noPrice
              ? "無法取得價格資料，此訊號不成立。"
              : "評等為 no-trade，以下價位僅供參考，不構成有效交易訊號。"}
          </p>
        )}
        <AsOfNotice signal={signal} />
        <ReferencePlan signal={signal} />
        {/* 沒過門檻就是無交易，不給價位。
            The levels used to be printed here regardless — the mid of the entry
            zone, the nearest protecting structure, the nearest obstacles —
            under a heading that said 未達可交易門檻. Nothing had chosen among
            them: no hit-rate screen, no risk-reward floor, no backtest. A row
            of prices reads as a recommendation no matter what the heading says,
            and the one part of the card with no selection behind it was the
            part being traded from. So when neither the plan nor 參考價位
            cleared the floor (backtest ≥55% and ≥1:1.5), this says so and shows
            nothing. */}
        {/* 一張卡上只能有一個進場價。
            The screenshot that forced this showed 進場 4,370.73 in the
            selected-plan block and 進場區 4,436.15 – 4,459.85 in the rows
            below it — two different entries for one trade, four lines apart.
            The rows were rendering `entry_zone`, which is the raw ±0.15×ATR
            band around the scan price and was never what the search chose. The
            rows now follow whatever is actually in force: the plan's levels
            when it enters, the reference plan's when that is what survived. */}
        {!showLevels ? (
          <div className="rounded-lg border border-neutral-800 bg-neutral-950/50 px-3 py-3">
            <p className="text-xs font-medium text-neutral-300">無交易</p>
            <p className="mt-1 text-[11px] leading-relaxed text-neutral-500">
              {/* Two floors, named in order — the pair of messages on one card
                  used to quote 70% and 55% without saying they belong to
                  different tiers, which read as the site contradicting itself. */}
              這個方向上分析找到的每一組價位都被<span className="text-neutral-400">統計附加審查否決</span>：
              實測期望值 &lt;0（在本商品歷史上量出來會虧錢）或勝率 &lt;40%（不含打平，低到無法跟單）才會否決
              —— 這是附加審查僅有的職權，不是資格門檻（回測含分批止盈、保本移停、結構移停與反向
              CHoCH 出場，量的是實際會執行的交易）。風報比另需 ≥1:1.5。
              期望值 ≥ +{TRADE_MIN_EXPECTANCY_R}R 且勝率 ≥55% 的組合會另掛「強」標籤。
              {(signal.data_gaps ?? []).find((g) => g.startsWith("本次不提供參考價位")) ??
                "因此不提供任何價位。"}
              分析本身仍在下方 —— 方向、結構、六面向都算完了，只是沒有一組價位值得掛單。
            </p>
          </div>
        ) : (
        <div className="rounded-lg border border-neutral-800 bg-neutral-950/50 px-3">
            <PriceRow
              label="進場"
              value={inForce ? formatPrice(inForce.entry) : entryLabel}
              detail={inForce ? inForce.entryReason : signal.entry_zone.reason}
              tone="entry"
            />
            <PriceRow
              label="停損"
              value={
                inForce
                  ? formatPrice(inForce.stopLoss)
                  : noPrice
                    ? "無資料"
                    : formatPrice(signal.stop_loss.price)
              }
              detail={
                inForce
                  ? inForce.stopReason
                  : `${signal.stop_loss.reason}\n結構：${signal.stop_loss.structure}\n失效條件：${signal.stop_loss.invalidation}`
              }
              tone="sl"
            />
            {inForce ? (
              <PriceRow
                label="停利"
                value={formatPrice(inForce.takeProfit)}
                detail={inForce.targetReason}
                tone="tp"
                confidence={takeProfitConfidence(signal, 0, overallConfidence)}
              />
            ) : signal.take_profits.length === 0 ? (
              <PriceRow
                label="停利"
                value="無"
                detail="path_obstacles 中找不到方向正確的結構，因此不提供停利價位。"
                tone="tp"
              />
            ) : (
              signal.take_profits.map((tp, i) => (
                <PriceRow
                  key={i}
                  label={`停利 TP${i + 1} · ${tp.allocation_pct}%`}
                  value={formatPrice(tp.price)}
                  detail={`${tp.reason}\n結構：${tp.structure}`}
                  tone="tp"
                  confidence={takeProfitConfidence(signal, i, overallConfidence)}
                />
              ))
          )}
        </div>
        )}
      </Section>

      {/* Regime first: what kind of market this is decides how much every
          signal below is worth. */}
      <MarketRegime items={signal.bias_items ?? []} />

      <ChartPatterns patterns={signal.chart_patterns ?? []} />

      <TechnicalDetails items={signal.bias_items ?? []} />

      {/* Six dimensions — the main "why", so it stays open. */}
      <Card>
        <CardContent className="p-4 pt-4">
          <p className="mb-3 text-sm font-medium text-neutral-300">六面向分數</p>
          <DimensionBars direction={signal.direction} biasItems={signal.bias_items} />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 pt-4">
          <p className="mb-2 text-sm font-medium text-neutral-300">AI 綜合敘述</p>
          <p className="text-sm leading-relaxed text-neutral-300">{signal.narrative}</p>
        </CardContent>
      </Card>

      <Section title={`進場結構（${signal.entry_structures.length}）`}>
        {signal.entry_structures.length === 0 ? (
          <p className="text-xs text-neutral-500">無資料</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {signal.entry_structures.map((s, i) => (
              <li key={i} className="flex items-center justify-between gap-2 text-xs">
                <span className="text-neutral-400">
                  <span className="text-neutral-500">{s.timeframe}</span> {s.type}
                  <span className={s.role === "support" ? "ml-1.5 text-emerald-500" : "ml-1.5 text-red-500"}>
                    {s.role === "support" ? "支撐" : "壓力"}
                  </span>
                  <span className="ml-1.5 text-amber-500">{"★".repeat(s.strength)}</span>
                  {s.profile_tag && <span className="ml-1.5 text-violet-300">≈ {s.profile_tag}</span>}
                  {s.reliability && s.reliability.rate !== null && (
                    <span className={`ml-1.5 ${s.reliability.rate >= 60 ? "text-emerald-400/80" : s.reliability.rate < 50 ? "text-red-400/80" : "text-neutral-500"}`}>
                      守住 {s.reliability.rate}%（{s.reliability.held}/{s.reliability.held + s.reliability.broke}）
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-neutral-300">
                  {formatPrice(s.price)}
                  <span className="ml-1.5 text-neutral-500">{s.distance_pct}%</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={`路徑障礙（${signal.path_obstacles.length}）`}>
        {signal.path_obstacles.length === 0 ? (
          <p className="text-xs text-neutral-500">無資料</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {signal.path_obstacles.map((o, i) => {
              const tpIndex = signal.take_profits.findIndex((tp) => tp.price === o.price);
              return (
                <li key={i} className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-neutral-400">
                    <span className="text-neutral-500">{o.timeframe}</span> {o.type}
                    <span className="ml-1.5 text-amber-500">{"★".repeat(o.strength)}</span>
                    {tpIndex >= 0 && (
                      <span className="ml-1.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-emerald-400">
                        TP{tpIndex + 1}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-neutral-300">{formatPrice(o.price)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title={`全部因子（${signal.bias_items.length}）`}>
        {signal.bias_items.length === 0 ? (
          <p className="text-xs text-neutral-500">無資料</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {signal.bias_items.map((b, i) => (
              <li key={i} className="text-xs leading-relaxed">
                <span
                  className={cn(
                    "mr-1.5 font-medium",
                    b.direction === "long" && "text-emerald-400",
                    b.direction === "short" && "text-red-400",
                    b.direction === "neutral" && "text-neutral-500",
                  )}
                >
                  {b.dimension}
                  {b.weight > 0 && ` ×${b.weight}`}
                </span>
                <span className="text-neutral-300">{b.factor}</span>
                <span className="block text-neutral-500">
                  {b.evidence} · {b.source}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      </div>
      </Section>

      {/* Moved to the bottom and collapsed — it was burying the actual signal. */}
      {signal.data_gaps.length > 0 && <DataGaps gaps={signal.data_gaps} />}
    </div>
  );
}
