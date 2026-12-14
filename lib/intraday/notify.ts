import type { LabTradeRow } from "@/lib/db";
import type { IntradaySignal } from "./engine";
import { intradayRowR, type IntradayStats } from "./ledger";

/**
 * 日內推播 — only once the paper ledger has proven the edge (≥20 resolved,
 * positive expectancy). Entry and exit, nothing in between: the entry is
 * already confirmed (the M15 closed back on the trade's side), so there is
 * no separate recommendation-then-fill step to announce.
 */

const fmt = (n: number | null) => (n === null ? "—" : Math.abs(n) < 10 ? n.toFixed(4) : n.toFixed(2));

export function intradayNotifyEnabled(stats: IntradayStats | null, env = process.env.INTRADAY_NOTIFY): boolean {
  if ((env ?? "").trim().toLowerCase() === "off") return false;
  return stats?.proven === true;
}

export function formatIntradayEntry(signal: IntradaySignal & { label?: string }, stats: IntradayStats, appUrl?: string): string {
  const long = signal.direction === "long";
  return [
    `${long ? "🟢" : "🔴"} <b>${signal.label ?? signal.symbol} 日內${long ? "做多" : "做空"}</b>（M15）`,
    "",
    `進場　<b>${fmt(signal.entry)}</b>　回踩 ${fmt(signal.zone)} 後收回，已確認`,
    `停損　${fmt(signal.stop)}`,
    `停利　${fmt(signal.target)}${signal.riskReward !== null ? `　風報比 1:${signal.riskReward}` : ""}`,
    "",
    `📌 ${signal.background}`,
    `📊 紙上實績：${stats.resolved} 筆，勝率 ${stats.winRate ?? "—"}%（${stats.winRateLow ?? "—"}–${stats.winRateHigh ?? "—"}），期望值 ${stats.expectancyR}R`,
    `🛠 +2R 保本｜新 swing 移停｜反向結構翻轉出場`,
    appUrl ? `${appUrl}/intraday` : null,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

export function formatIntradayExit(trade: LabTradeRow, label?: string): string {
  const r = intradayRowR(trade);
  const win = r !== null && r > 0;
  return `${win ? "✅" : "❌"} <b>${label ?? trade.symbol} 日內出場</b>　${fmt(trade.exitPrice)}（進場 ${fmt(trade.entry)}，${r === null ? "—" : `${r > 0 ? "+" : ""}${r}R`}，持有 ${trade.barsHeld ?? "—"} 根 M15）`;
}
