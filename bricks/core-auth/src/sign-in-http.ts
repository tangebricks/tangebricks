import type { Context } from "hono";
import type { AuthAppEnv } from "./middleware.ts";

/**
 * Story 3.3, login CSRF on sign-in links. The rule: a request the browser marks `Sec-Fetch-Site: cross-site` or
 * `same-site` is refused (403 CROSS_SITE_REFUSED); `same-origin`, `none` (the user opened the address themselves) and no
 * header at all (a client that is not a browser) pass.
 */
export function crossSiteRefusal(c: Context<AuthAppEnv>): Response | null {
  const site = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (site !== "cross-site" && site !== "same-site") return null;
  return c.json({ error: { code: "CROSS_SITE_REFUSED", message: "a sign-in is completed from the app's own page only" } }, 403);
}

/** Copies the session's cookies, each as its own Set-Cookie line (joined into one, a browser keeps only the first). */
export function copyAuthHeaders(from: Headers, c: Context<AuthAppEnv>): void {
  for (const cookie of from.getSetCookie()) c.header("set-cookie", cookie, { append: true });
  const setAuthToken = from.get("set-auth-token");
  if (setAuthToken) c.header("set-auth-token", setAuthToken);
}
