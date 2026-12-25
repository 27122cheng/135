import { createHash, timingSafeEqual } from "node:crypto";
import { json } from "@/lib/json-response";

/**
 * 管理權限 — who may change what.
 *
 * Two kinds of endpoint, two rules:
 *
 *  - **adminGate** — anything that changes configuration or the record:
 *    alert credentials, AI keys, lab adoptions, the trade journal, the
 *    custom-symbol roster. These require `Authorization: Bearer <CRON_SECRET>`
 *    and are **refused outright while CRON_SECRET is unset**. Before this,
 *    "unset" meant "open": the production deployment had no secret, so anyone
 *    who found the URL could repoint the Telegram bot, adopt or delete the
 *    lab conditions that gate live entries, or write fake trades into the
 *    journal the learning reads.
 *  - **cronGate** — the scheduled, idempotent sweeps (refresh, monitor, lab
 *    runs, factor validation). Required when CRON_SECRET is set; allowed
 *    when it is not, so a deployment without a secret keeps scanning. They
 *    compute from market data and cannot be fed values by the caller.
 *
 * The comparison hashes both sides first so it is constant-time and
 * length-independent: a byte-by-byte `!==` leaks the secret's prefix to
 * anyone patient enough to time it.
 */

export function configuredSecret(): string | null {
  const s = process.env.CRON_SECRET?.trim();
  return s ? s : null;
}

export function bearerMatches(authorization: string | null, secret: string): boolean {
  const given = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/** True when the request carries the configured secret. False when none is configured. */
export function isAdmin(request: Request): boolean {
  const secret = configuredSecret();
  return secret !== null && bearerMatches(request.headers.get("authorization"), secret);
}

export const ADMIN_UNSET_MESSAGE =
  "為了安全，網站尚未設定 CRON_SECRET 時不接受任何設定或資料寫入。" +
  "請在 Vercel 環境變數加上 CRON_SECRET（任意長字串），Redeploy 後在「金鑰」頁的「管理密碼」填入同一個值。";

/** Null when allowed; otherwise the response to return. */
export function adminGate(request: Request): Response | null {
  const secret = configuredSecret();
  if (!secret) return json({ error: ADMIN_UNSET_MESSAGE, code: "admin-unset" }, { status: 403 });
  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    return json({ error: "管理密碼不正確或未提供（「金鑰」頁 → 管理密碼）", code: "admin-denied" }, { status: 401 });
  }
  return null;
}

/** Null when allowed; otherwise the response to return. Open while no secret is configured. */
export function cronGate(request: Request): Response | null {
  const secret = configuredSecret();
  if (!secret) return null;
  if (!bearerMatches(request.headers.get("authorization"), secret)) return json({ error: "Unauthorized" }, { status: 401 });
  return null;
}

/** "ep-autumn-boat-aw5ckl5v.c-12.us-east-1.aws.neon.tech" → "ep-autu…neon.tech" for public pages. */
export function maskHost(host: string): string {
  const labels = host.split(".");
  if (labels.length < 3) return host.length > 8 ? `${host.slice(0, 4)}…` : host;
  return `${labels[0].slice(0, 7)}…${labels.slice(-2).join(".")}`;
}
