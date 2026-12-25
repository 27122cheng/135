import { publicStore } from "@/lib/db/public-store";
import { getSignalStore } from "@/lib/db";
import { readLatest } from "@/lib/latest-signals";
import { allInstruments } from "@/lib/server-symbols";
import { toBoardRow } from "@/lib/board-row";
import { json } from "@/lib/json-response";
import { COMMODITIES, type SignalRow } from "@/types/signal";

export type { BoardAddOn, BoardReference, BoardRow } from "@/lib/board-row";

export const dynamic = "force-dynamic";

/**
 * 交易總覽 — every symbol's current plan, in one request.
 *
 * Reads the stored signals rather than building them. That is the whole point:
 * a full pipeline per symbol is what made switching instruments a long wait,
 * and the scheduled refresh has already paid that cost for all nine. This is a
 * single query over the results.
 *
 * The payload is deliberately narrow — direction, grade, the three prices and
 * whether add-ons exist. A signal row carries bias items, structures,
 * obstacles, the narrative and the gap list; shipping all of that to a page
 * that shows a list would make the "instant" board slower than the thing it
 * replaced.
 */

/**
 * 瀏覽器模式 — rows from signals the browser holds, when there is no database.
 *
 * The row shape and the regime summary are the server's (lib/board-row.ts),
 * so a board built from localStorage reads exactly like one built from the
 * store. Symbols the roster does not know (a browser-only custom symbol)
 * get a row named after themselves.
 */
export async function POST(request: Request) {
  let body: { signals?: unknown };
  try {
    body = (await request.json()) as { signals?: unknown };
  } catch {
    return json({ error: "請求格式錯誤" }, { status: 400 });
  }
  const signals = (Array.isArray(body.signals) ? body.signals : []).filter(
    (s): s is SignalRow => !!s && typeof s === "object" && typeof (s as { symbol?: unknown }).symbol === "string",
  );
  const bySymbol = new Map(
    signals.map((s) => [
      s.symbol.toUpperCase(),
      { ...s, id: s.id ?? s.symbol, created_at: s.created_at ?? s.generated_at } as SignalRow,
    ]),
  );
  const roster = await allInstruments().catch(() => [...COMMODITIES]);
  const known = new Set(roster.map((m) => m.symbol));
  const extras = [...bySymbol.keys()]
    .filter((sym) => !known.has(sym))
    .map((sym) => ({ symbol: sym, label: sym, category: "forex" as const }) as (typeof COMMODITIES)[number]);
  const rows = [...roster, ...extras].map((meta) => toBoardRow(meta, bySymbol.get(meta.symbol)));
  return json({
    source: "browser",
    note: null,
    build: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    db: null,
    health: null,
    tradeCount: rows.filter((r) => r.stance === "enter").length,
    scannedCount: rows.filter((r) => r.generatedAt !== null).length,
    oldestAt: rows.reduce<string | null>(
      (oldest, r) => (r.generatedAt && (!oldest || r.generatedAt < oldest) ? r.generatedAt : oldest),
      null,
    ),
    rows,
  });
}

export async function GET(request: Request) {
  const wanted = new URL(request.url).searchParams.get("symbol")?.toUpperCase();
  const store = getSignalStore();
  if (!store) {
    return json(
      {
        error: "未設定資料庫",
        next: "總覽讀的是掃描寫進資料庫的結果。到 /setup 建立資料表。",
        rows: [],
      },
      { status: 501 },
    );
  }

  try {
    const { rows: latest, source, note } = await readLatest(store);
    const bySymbol = new Map(latest.map((r) => [r.symbol, r]));

    // `?symbol=` returns the full stored signal, which is what the detail page
    // renders. Same row, same endpoint — the board and the analysis page
    // cannot show different numbers because there is only one number.
    if (wanted) {
      const row = bySymbol.get(wanted);
      return json({ signal: row ?? null }, { status: row ? 200 : 404 });
    }
    // Driven by the instrument roster, not by what the query returned, so a
    // symbol that has never been scanned appears as an empty row instead of
    // vanishing — "no data yet" and "no trade" are different answers. The
    // roster is built-ins plus the server-registered customs: 新增標的沒有
    // 加入總覽 was exactly this line reading COMMODITIES alone.
    const rows = (await allInstruments()).map((meta) => toBoardRow(meta, bySymbol.get(meta.symbol)));

    // Metadata before `rows`, deliberately: the refresh workflow logs the
    // first few hundred bytes of this response every sweep, and the fields
    // that diagnose a stale board — which table answered, which build, which
    // database host — must survive that truncation. `rows` is the bulk.
    return json({
      source,
      note,
      // Which build answered. Three times now a fix has been reported as "still
      // the same" and there was no way to tell from the outside whether the
      // deployment had picked it up — the browser shows a page, not a commit.
      // Vercel sets this at build time; locally it is simply absent.
      build: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
      // Which database answered. When this hostname differs between two
      // deployments (or between a workflow log and a phone screenshot), every
      // "successful write that never shows up" is explained at once: the
      // platform is minting a database branch per deployment.
      db: publicStore(),
      // 系統健康 — when the two clocks last ticked. A board with no sign of
      // its scheduler is indistinguishable from one that stopped yesterday.
      health: await (async () => {
        const monitorRows = await Promise.all(
          rows.map((r) => store.getMonitorState(r.symbol).catch(() => null)),
        );
        const lastMonitorAt = monitorRows.reduce<string | null>(
          (m, row) => (row?.updatedAt && (!m || row.updatedAt > m) ? row.updatedAt : m),
          null,
        );
        const lastScanAt = rows.reduce<string | null>(
          (m, r) => (r.generatedAt && (!m || r.generatedAt > m) ? r.generatedAt : m),
          null,
        );
        return { lastScanAt, lastMonitorAt };
      })(),
      tradeCount: rows.filter((r) => r.stance === "enter").length,
      scannedCount: rows.filter((r) => r.generatedAt !== null).length,
      oldestAt: rows.reduce<string | null>(
        (oldest, r) =>
          r.generatedAt && (!oldest || r.generatedAt < oldest) ? r.generatedAt : oldest,
        null,
      ),
      rows,
    });
  } catch (err) {
    return json(
      {
        error: err instanceof Error ? err.message : String(err),
        next: "latest_signal 資料表可能還沒建立。到 /setup 按「建立資料表」。",
        rows: [],
      },
      { status: 500 },
    );
  }
}
