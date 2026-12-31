// Story 16.9: the code in the activity log that stands for a network address. It is made with Studio's own secret and only
// tells an operator who reads the database whether two entries came from the same address. No answer of Studio holds it.
import type { MiddlewareHandler } from "hono";
import { sha256Hex } from "@tangebricks/assembler";

type Env = { BETTER_AUTH_SECRET?: string };

/** Nothing is known: the entry was made without a request, or Studio has no secret. Also the default of the column. */
export const NO_ADDRESS_CODE = "sha256:local";

/** Entries are recorded in many places that have the request and not the settings, so each request brings its own. */
const settingsOf = new WeakMap<Request, Env>();

export const auditAddressCodes: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  settingsOf.set(c.req.raw, c.env);
  await next();
};

/** Other text and another purpose than `addressDigest` in suspensions.ts: the same address has another code there. */
export async function auditAddressCode(request?: Request | null): Promise<string> {
  const secret = request ? settingsOf.get(request)?.BETTER_AUTH_SECRET : undefined;
  if (!request || !secret) return NO_ADDRESS_CODE;
  const address = request.headers.get("cf-connecting-ip")?.trim() || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "127.0.0.1";
  return `keyed:${(await sha256Hex(JSON.stringify(["audit-network-address", secret, address]))).slice(0, 16)}`;
}
