import { check, report } from "./_harness";
import { adminGate, bearerMatches, cronGate, isAdmin, maskHost } from "@/lib/auth";

/** 管理權限 — writes need the secret; without one configured they are refused. */

const req = (auth?: string) => new Request("https://x/api", { headers: auth ? { authorization: auth } : {} });

async function main() {
  check("the exact bearer matches", bearerMatches("Bearer s3cret", "s3cret"));
  check("a wrong one does not", !bearerMatches("Bearer s3cre", "s3cret") && !bearerMatches("Bearer s3cret!", "s3cret"));
  check("an empty bearer never matches", !bearerMatches("Bearer ", "s3cret") && !bearerMatches(null, "s3cret"));
  check("another scheme does not", !bearerMatches("Basic s3cret", "s3cret"));

  delete process.env.CRON_SECRET;
  const unset = adminGate(req("Bearer anything"));
  check("with no secret configured, admin writes are refused", unset?.status === 403);
  check("and the refusal says what to set", ((await unset!.json()) as { code: string }).code === "admin-unset");
  check("scheduled sweeps still run without a secret", cronGate(req()) === null);
  check("nobody is admin without a configured secret", !isAdmin(req("Bearer ")));

  process.env.CRON_SECRET = "s3cret";
  check("with a secret, the right bearer is admin", adminGate(req("Bearer s3cret")) === null && isAdmin(req("Bearer s3cret")));
  check("the wrong bearer is 401", adminGate(req("Bearer nope"))?.status === 401);
  check("no bearer is 401", adminGate(req())?.status === 401);
  check("sweeps now need it too", cronGate(req())?.status === 401 && cronGate(req("Bearer s3cret")) === null);
  delete process.env.CRON_SECRET;

  check("a Neon host is masked to its prefix and domain", maskHost("ep-autumn-boat-aw5ckl5v.c-12.us-east-1.aws.neon.tech") === "ep-autu…neon.tech");
  check("a short host is not lengthened", maskHost("localhost") === "loca…");

  // Route level: the endpoints that were open in production now refuse.
  const post = (url: string, body: unknown, auth?: string) =>
    new Request(url, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
  const notify = await import("@/app/api/notify/config/route");
  check("alert settings cannot be changed without a secret", (await notify.POST(post("https://x/api/notify/config", { TELEGRAM_CHAT_ID: "1" }))).status === 403);
  const journal = await import("@/app/api/journal/route");
  check("the journal cannot be written without a secret", (await journal.POST(post("https://x/api/journal", { symbol: "XAUUSD" }))).status === 403);
  const adopt = await import("@/app/api/lab/adopt/route");
  check("lab conditions cannot be adopted without a secret", (await adopt.POST(post("https://x/api/lab/adopt", { symbol: "XAUUSD" }))).status === 403);
  check("or removed", (await adopt.DELETE(new Request("https://x/api/lab/adopt?symbol=XAUUSD&direction=long", { method: "DELETE" }))).status === 403);
  const test = await import("@/app/api/notify/test/route");
  check("the bot cannot be made to send without a secret", (await test.POST(post("https://x/api/notify/test", {}))).status === 403);
  process.env.CRON_SECRET = "s3cret";
  check("with the secret but a wrong bearer: 401", (await notify.POST(post("https://x/api/notify/config", {}, "Bearer wrong"))).status === 401);
  delete process.env.CRON_SECRET;

  report("auth");
}
void main();
