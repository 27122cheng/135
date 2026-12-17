import { getSignalStore } from "@/lib/db";
import { findInstrument, loadServerCustomSymbols } from "@/lib/server-symbols";
import { FUNDAMENTALS_CONFIG } from "@/config/fundamentals";
import { clearSettingsCache, readInternalSetting } from "@/lib/settings";
import { FACTOR_VALIDATION_KEY, parseValidation } from "@/lib/analysis/factor-validation";
import { runFactorValidation } from "@/lib/analysis/factor-run";
import { json } from "@/lib/json-response";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 因子歷史驗證 — GET the stored records; POST ?symbol=X&run=1 (cron) to refresh one. */
export async function GET() {
  const raw = await readInternalSetting(FACTOR_VALIDATION_KEY).catch(() => null);
  return json({ bySymbol: parseValidation(raw) });
}

export async function POST(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return json({ error: "Unauthorized" }, { status: 401 });
  }
  const store = getSignalStore();
  if (!store) return json({ error: "未設定資料庫" }, { status: 501 });
  const symbol = new URL(request.url).searchParams.get("symbol")?.toUpperCase() ?? "";
  const meta = symbol ? await findInstrument(symbol) : null;
  if (!meta) return json({ error: `未知商品 ${symbol}` }, { status: 404 });
  const builtIn = (FUNDAMENTALS_CONFIG as Record<string, (typeof FUNDAMENTALS_CONFIG)[keyof typeof FUNDAMENTALS_CONFIG]>)[meta.symbol];
  const config = builtIn ?? (await loadServerCustomSymbols()).find((c) => c.meta.symbol === meta.symbol)?.config;
  if (!config) return json({ error: `${symbol} 沒有基本面設定` }, { status: 404 });

  const gaps: string[] = [];
  const record = await runFactorValidation(meta, config, gaps);
  if (!record) return json({ symbol, updated: false, gaps }, { status: 200 });
  // Re-read just before writing: the workflow runs symbols one after another,
  // but a manual run could overlap, and the last writer must not drop others.
  const all = parseValidation(await readInternalSetting(FACTOR_VALIDATION_KEY).catch(() => null));
  all[meta.symbol] = record;
  await store.saveSetting(FACTOR_VALIDATION_KEY, JSON.stringify(all));
  clearSettingsCache();
  return json({ symbol, updated: true, rules: record.rules, gaps });
}
