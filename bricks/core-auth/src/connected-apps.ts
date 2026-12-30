import type { Hono } from "hono";
import { withD1Retry } from "@tangebricks/sdk";
import type { ConnectedAppsEnder } from "@tangebricks/sdk";
import { resolveAuthSession } from "./auth.ts";
import type { AuthAppEnv } from "./middleware.ts";

const REVOKE_PATHS = new Set(["/revoke-session", "/revoke-sessions", "/revoke-other-sessions"]);

/**
 * Story 14.10: Better Auth's own three revoke endpoints, which an app's client library calls, end the apps connected in the
 * sessions they ended, as this brick's own session routes do. Registered only with the `connected-apps` capability.
 */
export function registerNativeRevocation(router: Hono<AuthAppEnv>, connectedApps: ConnectedAppsEnder, subpathOf: (path: string) => string | null): void {
  router.use("/auth/*", async (c, next) => {
    const sub = subpathOf(c.req.path)?.replace(/\/+$/, "");
    if (c.req.method !== "POST" || !sub || !REVOKE_PATHS.has(sub)) return next();
    const { session } = await resolveAuthSession(c.env, c.req.raw);
    if (!session) return next();
    const db = c.env.DB;
    const sessionIds = async () =>
      ((await db.prepare('SELECT "id" FROM "session" WHERE "userId" = ?').bind(session.userId).all<{ id: string }>()).results ?? []).map((row) => row.id);
    const before = sub === "/revoke-session" ? await sessionIds() : [];
    await next();
    if (!c.res.ok) return;
    try {
      await withD1Retry(async () => {
        let statements = connectedApps.allButStatements(db, session.userId, sub === "/revoke-sessions" ? "" : session.id);
        if (sub === "/revoke-session") {
          const left = new Set(await sessionIds());
          // Signing this session out is an ordinary sign-out, which leaves its connections alone.
          statements = before.filter((id) => !left.has(id) && id !== session.id).flatMap((id) => connectedApps.sessionStatements(db, session.userId, id));
        }
        if (statements.length > 0) await db.batch(statements);
      });
    } catch {
      console.error("core-auth: sessions were revoked, but the apps connected in them were not ended: REVOKE_FAILED");
      c.res = c.json({ code: "CONNECTED_APPS_NOT_ENDED", message: "The sessions ended, but the apps connected in them did not: end those yourself" }, 503);
    }
  });
}
