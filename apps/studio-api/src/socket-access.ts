// Who may hold a project's live socket, and closing the sockets of a person, a sign-in or an MCP token that lost it.
//
// The project's Durable Object asks `mayHoldSocket` right before it accepts a socket. The routes below end an access in
// D1 first and close the sockets after, so a socket that is being opened meanwhile is either refused by that check or
// found by the close (the object counts closes and checks again when one ran during the check).
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { orgSuspendedSql, personSuspendedSql, tokenSuspendedSql } from "./suspension-sql.ts";

/** An id as studio-api writes it (Better Auth user ids, `mcp_<uuid>` token ids, seeded test ids); socket tags use it. */
export const SOCKET_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export const socketUserTag = (userId: string) => `user:${userId}`;
export const socketTokenTag = (tokenId: string) => `token:${tokenId}`;
export const socketSessionTag = (sessionId: string) => `session:${sessionId}`;

/** The close code of a socket whose holder may no longer have it. */
export const ACCESS_ENDED_CLOSE_CODE = 4403;

export interface SocketHolder {
  userId: string | null;
  tokenId: string | null;
  /** The sign-in it was opened with, when a person opened it. */
  sessionId?: string | null;
}

/** Whether the person with this sign-in, or the token acting for them, can still read the project now; `until`: how long (ms). */
export async function mayHoldSocket(
  db: D1Like,
  project: string,
  { userId, tokenId, sessionId = null }: SocketHolder,
): Promise<{ ok: boolean; until?: number }> {
  if (tokenId === null && sessionId !== null) {
    const row = await db
      .prepare(
        `SELECT s."expiresAt" AS expires FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id
         JOIN "session" s ON s."userId" = m.user_id
         WHERE p.project_id = ? AND m.user_id = ? AND s."id" = ? AND NOT ${personSuspendedSql("m.user_id")} AND NOT ${orgSuspendedSql("p.org_id")} LIMIT 1`,
      )
      .bind(project, userId, sessionId)
      .first<{ expires: string }>();
    const until = Date.parse(String(row?.expires));
    return until > Date.now() ? { ok: true, until } : { ok: false };
  }
  const row =
    tokenId !== null
      ? // Every token scope may read its project, so the scopes themselves are not looked at.
        await db
          .prepare(
            `SELECT 1 AS n FROM studio_mcp_tokens t
             JOIN projects p ON p.project_id = t.project_id AND p.org_id = t.org_id
             JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = t.user_id
             WHERE t.id = ? AND t.project_id = ? AND t.revoked_at IS NULL
               AND NOT ${personSuspendedSql("t.user_id")} AND NOT ${orgSuspendedSql("p.org_id")} AND NOT ${tokenSuspendedSql("t.id")} LIMIT 1`,
          )
          .bind(tokenId, project)
          .first()
      : await db
          .prepare(
            `SELECT 1 AS n FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id
             WHERE p.project_id = ? AND m.user_id = ? AND NOT ${personSuspendedSql("m.user_id")} AND NOT ${orgSuspendedSql("p.org_id")} LIMIT 1`,
          )
          .bind(project, userId)
          .first();
  return { ok: row !== null };
}

/**
 * The open sockets an event may be sent to. A socket whose sign-in has expired is closed instead: when the sign-in was
 * renewed meanwhile, Studio connects again and catches up.
 */
export function openSockets(ctx: { getWebSockets(tag?: string): WebSocket[] }, tag?: string): WebSocket[] {
  const now = Date.now();
  return ctx.getWebSockets(tag).filter((ws) => {
    const { until } = (ws.deserializeAttachment() ?? {}) as { until?: number };
    if (until === undefined || now < until) return true;
    try {
      ws.close(ACCESS_ENDED_CLOSE_CODE, "sign-in expired");
    } catch {
      // Already closed.
    }
    return false;
  });
}

/**
 * Middleware on the sign-in routes: when a request ended sign-ins of the person who made it (signing out, ending the
 * others), their open project sockets are closed. `userIdOf` says whose request it is, or null.
 */
export function closeSocketsOfEndedSessions(userIdOf: (env: StudioApiEnv, request: Request) => Promise<string | null>) {
  return async (c: { env: StudioApiEnv; req: { raw: Request; method: string } }, next: () => Promise<void>): Promise<void> => {
    const userId = c.req.method === "GET" ? null : await userIdOf(c.env, c.req.raw).catch(() => null);
    if (userId === null) return next();
    const db = c.env.STUDIO_DB;
    // Null when they can't be read. That never stops the request; it only means that all of this person's sockets are
    // closed, their agents' too. Studio opens its own again by itself.
    const sessions = async () => {
      const rows = await db
        .prepare('SELECT "id" FROM "session" WHERE "userId" = ?')
        .bind(userId)
        .all<{ id: string }>()
        .catch(() => null);
      return rows ? (rows.results ?? []).map((s) => s.id) : null;
    };
    const before = await sessions();
    await next();
    try {
      const after = await sessions();
      const left = new Set(after ?? []);
      const sessionIds = before?.filter((id) => !left.has(id));
      if (sessionIds?.length === 0) return;
      const projects = await db
        .prepare("SELECT p.project_id FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id WHERE m.user_id = ?")
        .bind(userId)
        .all<{ project_id: string }>();
      await closeProjectSockets(
        c.env,
        (projects.results ?? []).map((row) => row.project_id),
        sessionIds ? { sessionIds } : { userId },
      );
    } catch (error) {
      console.error("sockets of an ended sign-in not closed:", error instanceof Error ? error.message : error);
    }
  };
}

const CLOSE_ATTEMPTS = 3;

/**
 * Closes the open sockets of a person, of MCP tokens and of sign-ins, or all of them, in each of `projects`. Call it after the access has ended in D1.
 * A project that does not answer is tried again; one that still fails is logged and counted, never thrown.
 */
export async function closeProjectSockets(
  env: StudioApiEnv,
  projects: readonly string[],
  holders: { userId?: string; tokenIds?: readonly string[]; sessionIds?: readonly string[] } | { all: true },
): Promise<{ closed: number; failedProjects: number }> {
  const namespace = env.BLUEPRINT_DO;
  if (!namespace) return { closed: 0, failedProjects: 0 };
  const closeIn = async (project: string): Promise<number> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const res = await namespace.get(namespace.idFromName(project)).fetch(`http://blueprint-do/close-sockets?project=${encodeURIComponent(project)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(holders),
        });
        if (!res.ok) throw new Error(`status ${res.status}`);
        return Number(((await res.json()) as { closedCount?: unknown }).closedCount ?? 0);
      } catch (error) {
        if (attempt >= CLOSE_ATTEMPTS) throw error;
      }
    }
  };
  let closed = 0;
  let failedProjects = 0;
  for (const result of await Promise.allSettled(projects.map(closeIn))) {
    if (result.status === "fulfilled") closed += result.value;
    else {
      failedProjects += 1;
      console.error("project sockets not closed:", result.reason instanceof Error ? result.reason.message : result.reason);
    }
  }
  return { closed, failedProjects };
}
