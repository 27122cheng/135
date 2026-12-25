import { describeStore } from "./index";
import { maskHost } from "@/lib/auth";

/** describeStore for public responses: the host masked, enough to tell branches apart. */
export function publicStore() {
  const d = describeStore();
  return d ? { ...d, host: maskHost(d.host) } : null;
}
