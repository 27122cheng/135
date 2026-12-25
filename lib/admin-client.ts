/**
 * 管理密碼（瀏覽器端）— the CRON_SECRET the owner typed once on the 金鑰 page,
 * kept in this browser only and attached to every write. Same storage model
 * as the user's own API keys: never sent anywhere but this site's API.
 */

const KEY = "admin-secret-v1";

export function loadAdminSecret(): string {
  try {
    return typeof window !== "undefined" ? window.localStorage.getItem(KEY) ?? "" : "";
  } catch {
    return "";
  }
}

export function saveAdminSecret(value: string): void {
  try {
    if (value.trim()) window.localStorage.setItem(KEY, value.trim());
    else window.localStorage.removeItem(KEY);
  } catch {
    // storage blocked: the secret simply is not remembered
  }
}

/** Headers for a write: the given ones plus the admin bearer when one is saved. */
export function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const s = loadAdminSecret();
  return s ? { ...extra, authorization: `Bearer ${s}` } : { ...extra };
}
