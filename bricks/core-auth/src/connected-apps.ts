import type { Context, Hono } from "hono";
import { withD1Retry } from "@tangebricks/sdk";
import type { ConnectedAppsEnder, D1Like } from "@tangebricks/sdk";
import type { AuthAppEnv } from "./middleware.ts";

const REVOKES = { "/revoke-session": "one", "/revoke-sessions": "all", "/revoke-other-sessions": "others" } as const;

/** What a request to one of Better Auth's revoke endpoints ends, for the database wrapper that carries it out. */
export interface Revoking {
  what: "one" | "all" | "others";
  userId: string;
  /** The session it is asked in. */
  sessionId: string;
  connectedApps: ConnectedAppsEnder;
  /** Set when the one write failed: then nothing was ended. */
  failed: boolean;
}
const revokings = new WeakMap<Request, Revoking>();
export const revokingOf = (request: Request): Revoking | undefined => revokings.get(request);

/** Ends the sessions a revoke request names (`target` is the one session) and the apps connected in them, in one batch. */
export async function revokeWithApps(db: D1Like, r: Revoking, target: string | null): Promise<void> {
  const { userId, sessionId, connectedApps } = r;
  const except = r.what === "all" ? "" : sessionId;
  // Signing this session out is an ordinary sign-out, which leaves its connections alone.
  if (r.what === "one" && (target === null || target === sessionId)) return;
  try {
    await withD1Retry(() =>
      db.batch(
        r.what === "one"
          ? [db.prepare('DELETE FROM "session" WHERE "userId" = ? AND "id" = ?').bind(userId, target), ...connectedApps.sessionStatements(db, userId, target!)]
          : [db.prepare('DELETE FROM "session" WHERE "userId" = ? AND "id" <> ?').bind(userId, except), ...connectedApps.allButStatements(db, userId, except)],
      ),
    );
  } catch (error) {
    r.failed = true;
    throw error;
  }
}

/**
 * Story 14.10: Better Auth's own three revoke endpoints, which an app's client library calls, end the apps connected in the
 * sessions they end, as this brick's own session routes do. Registered only with the `connected-apps` capability.
 * Better Auth checks the request and then deletes; `checkedWrites` turns that delete into one batch with the connections.
 */
export function registerNativeRevocation(
  router: Hono<AuthAppEnv>,
  connectedApps: ConnectedAppsEnder,
  subpathOf: (path: string) => string | null,
  readSession: (c: Context<AuthAppEnv>) => Promise<{ user: { id: string }; session: { id: string } } | "failed" | null>,
): void {
  router.use("/auth/*", async (c, next) => {
    const sub = subpathOf(c.req.path)?.replace(/\/+$/, "") ?? "";
    const what = c.req.method === "POST" && Object.hasOwn(REVOKES, sub) ? REVOKES[sub as keyof typeof REVOKES] : null;
    if (!what) return next();
    const current = await readSession(c);
    // Not "no session": Better Auth might read it after all, and end the sessions without their connections.
    if (current === "failed") return c.json({ code: "SESSION_UNAVAILABLE", message: "try again later" }, 503);
    if (!current) return next();
    const revoking: Revoking = { what, userId: current.user.id, sessionId: current.session.id, connectedApps, failed: false };
    revokings.set(c.req.raw, revoking);
    await next();
    if (c.res.ok && what !== "one") {
      // Without another session there was nothing to delete, but apps connected in earlier sessions end all the same.
      await revokeWithApps(c.env.DB, revoking, null).catch(() => {});
    }
    if (!revoking.failed) return;
    console.error("core-auth: the apps connected in the sessions to revoke were not ended: REVOKE_FAILED");
    c.res = c.json(
      { code: "CONNECTED_APPS_NOT_ENDED", message: "The apps connected in these sessions did not end, and the sessions may not have: try again" },
      503,
    );
  });
}
