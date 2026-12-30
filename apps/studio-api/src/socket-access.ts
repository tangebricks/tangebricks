// Who may hold a project's live socket, and closing the sockets of a person or an MCP token that lost it.
//
// The project's Durable Object asks `mayHoldSocket` right before it accepts a socket. The routes below end an access in
// D1 first and close the sockets after, so a socket that is being opened meanwhile is either refused by that check or
// found by the close (the object counts closes and checks again when one ran during the check).
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";

/** An id as studio-api writes it (Better Auth user ids, `mcp_<uuid>` token ids, seeded test ids); socket tags use it. */
export const SOCKET_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export const socketUserTag = (userId: string) => `user:${userId}`;
export const socketTokenTag = (tokenId: string) => `token:${tokenId}`;

export interface SocketHolder {
  userId: string | null;
  tokenId: string | null;
}

/** Whether the person, or the token acting for them, can still read the project now. */
export async function mayHoldSocket(db: D1Like, project: string, { userId, tokenId }: SocketHolder): Promise<boolean> {
  const row =
    tokenId !== null
      ? // Every token scope may read its project, so the scopes themselves are not looked at.
        await db
          .prepare(
            `SELECT 1 AS n FROM studio_mcp_tokens t
             JOIN projects p ON p.project_id = t.project_id AND p.org_id = t.org_id
             JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = t.user_id
             WHERE t.id = ? AND t.project_id = ? AND t.revoked_at IS NULL LIMIT 1`,
          )
          .bind(tokenId, project)
          .first()
      : await db
          .prepare(
            `SELECT 1 AS n FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id
             WHERE p.project_id = ? AND m.user_id = ? LIMIT 1`,
          )
          .bind(project, userId)
          .first();
  return row !== null;
}

const CLOSE_ATTEMPTS = 3;

/**
 * Closes the open sockets of a person and of MCP tokens, or all of them, in each of `projects`. Call it after the access has ended in D1.
 * A project that does not answer is tried again; one that still fails is logged and counted, never thrown.
 */
export async function closeProjectSockets(
  env: StudioApiEnv,
  projects: readonly string[],
  holders: { userId?: string; tokenIds?: readonly string[] } | { all: true },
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
