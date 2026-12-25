import { configuredSecret, isAdmin } from "@/lib/auth";
import { json } from "@/lib/json-response";

export const dynamic = "force-dynamic";

/** Whether a secret is configured and whether this request carries it — never the secret. */
export async function GET(request: Request) {
  return json({ configured: configuredSecret() !== null, valid: isAdmin(request) });
}
