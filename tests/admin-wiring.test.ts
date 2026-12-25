import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { check, report } from "./_harness";
import { cooldownRemaining, SCAN_COOLDOWN_MS } from "@/lib/scan-cooldown";

/**
 * 連動檢查 — every browser call to an endpoint the server guards must carry
 * the admin password, or the page silently stops working the day CRON_SECRET
 * is set. This reads the pages' source, so a new page that forgets is caught.
 */

const GUARDED = ["/api/notify/config", "/api/notify/test", "/api/notify/chat-id", "/api/lab/adopt", "/api/lab/auto", "/api/lab/forward", "/api/journal", "/api/setup", "/api/signal/custom", "/api/ai-test"];
// GETs on these are public reads; only writes (and chat-id, a GET) need the header.
const ALWAYS = new Set(["/api/notify/chat-id", "/api/ai-test"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return p.includes(`${join("app", "api")}`) ? [] : files(p);
    return p.endsWith(".tsx") ? [p] : [];
  });
}

const missing: string[] = [];
let calls = 0;
for (const file of [...files("app"), ...files("components")]) {
  const src = readFileSync(file, "utf8");
  const re = /fetch\(\s*[`"']([^`"'?$]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const path = m[1];
    if (!GUARDED.includes(path)) continue;
    const call = src.slice(m.index, m.index + 400).split(/\)\s*;/)[0];
    const writes = /method:\s*"(POST|DELETE|PUT|PATCH)"/.test(call);
    if (!writes && !ALWAYS.has(path)) continue;
    calls++;
    if (!/adminHeaders\(|Bearer \$\{secret\}/.test(call)) missing.push(`${file}: ${path}`);
  }
}
check("the pages make guarded writes (the scan found them)", calls >= 15, calls);
check("every guarded write sends the admin password", missing.length === 0, missing);

// The scan cooldown.
const now = Date.parse("2026-12-25T12:00:00Z");
check("no stored scan → build now", cooldownRemaining(null, now) === null);
check("a scan two minutes old → wait three minutes", cooldownRemaining({ generated_at: "2026-12-25T11:58:00Z" }, now) === 180);
check("a scan older than the cooldown → build now", cooldownRemaining({ generated_at: new Date(now - SCAN_COOLDOWN_MS - 1000).toISOString() }, now) === null);
check("an unparseable time never blocks", cooldownRemaining({ generated_at: "garbage" }, now) === null);

// The scan route keeps the owner exempt and the stranger on the cooldown.
const scanSrc = readFileSync("app/api/scan/route.ts", "utf8");
check("the scan route checks the admin bearer before reusing", /if \(!isAdmin\(request\)\)[\s\S]{0,400}cooldownRemaining/.test(scanSrc));
const boardSrc = readFileSync("app/board/page.tsx", "utf8");
const homeSrc = readFileSync("app/page.tsx", "utf8");
check("the board's scans send the admin password", /\/api\/scan\?symbol=[\s\S]{0,120}adminHeaders\(/.test(boardSrc));
check("the home page's scans send it too", /\/api\/scan\?symbol=[\s\S]{0,120}adminHeaders\(/.test(homeSrc));

// Workflows say what is wrong on a secret mismatch instead of a bare red run.
for (const wf of ["monitor", "refresh", "lab"]) {
  const y = readFileSync(`.github/workflows/${wf}.yml`, "utf8");
  check(`${wf}.yml names a secret mismatch on 401`, y.includes('"401"') && y.includes("CRON_SECRET 不一致"));
}

report("admin-wiring");
