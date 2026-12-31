import type { D1Like } from "@tangebricks/sdk";
import type { SandboxPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";

// When a sandbox ends (story 14.15, part 7). Each deploy to it that finishes moves its end to 7 days from then, and nothing
// else does. The date is written twice: in the sandbox's Durable Object, which stops answering then and deletes everything a
// day later, and in Studio's row (studio_sandboxes.expires_at), which the page, the API, the clean-up job and the usage
// limits read.

/**
 * Moves the end in the Durable Object. It goes before Studio's row is written: a deploy that stops between the two leaves a
 * sandbox that lives longer than its page says, never shorter.
 */
export async function moveSandboxEnd(platform: SandboxPlatform, sandboxId: string, expiresAt: string): Promise<void> {
  try {
    await platform.setSandboxEnd(sandboxId, expiresAt);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "SANDBOX_NOT_FOUND") throw error;
    throw new SandboxGoneError(sandboxId);
  }
}

/** The sandbox was deleted while a deploy to it ran (its last day was over). The deploy failed; the next one makes a new sandbox. */
class SandboxGoneError extends Error {
  readonly code = "SANDBOX_NOT_FOUND";
  constructor(sandboxId: string) {
    super(`Sandbox "${sandboxId}" ended while this deploy ran. Deploy again to start a new one.`);
    this.name = "SandboxGoneError";
  }

  /** The answer app.onError sends for it. */
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: 404 });
  }
}

/** What Studio's row says of a sandbox, for its Durable Object: the end it shows (null: it shows none), and whether a deploy runs. */
export async function shownSandbox(env: unknown, sandbox: { projectId: string; sandboxId: string }): Promise<{ end: string | null; deploying: boolean }> {
  const db = (env as { STUDIO_DB?: D1Like } | undefined)?.STUDIO_DB;
  if (!db) return { end: null, deploying: false };
  try {
    const row = await db
      .prepare(
        `SELECT (SELECT expires_at FROM studio_sandboxes WHERE sandbox_id = ?1 AND project_id = ?2 AND status = 'active') AS expires_at, ${deployRuns("?2", "?3")} AS deploying`,
      )
      .bind(sandbox.sandboxId, sandbox.projectId, deployAliveSince())
      .first<{ expires_at: string | null; deploying: number }>();
    const end = row?.expires_at ?? null;
    return { end: end !== null && Number.isFinite(Date.parse(end)) ? end : null, deploying: Boolean(row?.deploying) };
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return { end: null, deploying: false };
    throw error;
  }
}

/** A sandbox deploy that has run for longer than this has died. */
export const DEPLOY_ALIVE_MS = 10 * 60_000;
const deployAliveSince = () => new Date(Date.now() - DEPLOY_ALIVE_MS).toISOString();
/** SQL: a sandbox deploy of the project runs. */
const deployRuns = (project: string, since: string) =>
  `EXISTS (SELECT 1 FROM sandbox_deploys WHERE project_id = ${project} AND status = 'running' AND deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\' AND started_at > ${since})`;

/** Whether the clean-up job may still delete the sandbox it listed: not when a deploy moved its end meanwhile, or is about to. */
export async function stillEndsAt(db: D1Like, sandbox: { sandbox_id: string; project_id: string; expires_at: string }): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS hit FROM studio_sandboxes WHERE sandbox_id = ?1 AND status = 'active' AND expires_at = ?2 AND NOT ${deployRuns("?3", "?4")}`)
    .bind(sandbox.sandbox_id, sandbox.expires_at, sandbox.project_id, deployAliveSince())
    .first();
  return row !== null;
}

/**
 * Story 14.56: runs `remove`, which deletes a sandbox whose build went to the person's own account, only while the sandbox is
 * still the one that moved (its build and its end, which every deploy moves) and no deploy to the project's sandbox runs. False:
 * it is not, and nothing ran. The check and the hold are one statement, and the hold is a running sandbox deploy, so until
 * `remove` ends a new deploy is refused (sandbox-deploy-guard.ts). It is not one for the whole move: that would count as one of the day's
 * deploys, and a claim lapses before a slow move ends.
 */
export async function withSandboxHeld(
  db: D1Like,
  moved: { sandboxId: string; project: string; buildHash: string; expiresAt: string },
  remove: () => Promise<void>,
): Promise<boolean> {
  const holdId = `sbxdep_hold_${crypto.randomUUID()}`;
  await db
    .prepare(
      `INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at)
       SELECT ?1, ?2, ?3, 'preview', 'running', ?4
       WHERE EXISTS (SELECT 1 FROM studio_sandboxes WHERE sandbox_id = ?3 AND project_id = ?2 AND build_hash = ?5 AND expires_at = ?6)
         AND NOT ${deployRuns("?2", "?7")}`,
    )
    .bind(holdId, moved.project, moved.sandboxId, new Date().toISOString(), moved.buildHash, moved.expiresAt, deployAliveSince())
    .run();
  try {
    if (!(await db.prepare("SELECT 1 AS hit FROM sandbox_deploys WHERE deploy_id = ?").bind(holdId).first())) return false;
    await remove();
  } finally {
    await db
      .prepare("DELETE FROM sandbox_deploys WHERE deploy_id = ?")
      .bind(holdId)
      .run()
      .catch((cause: unknown) => console.error("a moved sandbox's hold was not given back:", cause instanceof Error ? cause.message : cause));
  }
  return true;
}

/** Whether another sandbox of the project moved to the account after this one was last deployed. */
export async function olderThanLastMove(db: D1Like, project: string, sandbox: { sandboxId: string; createdAt: string }): Promise<boolean> {
  const row = await db
    .prepare(
      `WITH last AS (SELECT COALESCE(
         (SELECT MAX(started_at) FROM sandbox_deploys WHERE project_id = ?1 AND sandbox_id = ?2 AND status = 'succeeded'), ?3) AS deployed)
       SELECT 1 AS hit FROM last WHERE
         EXISTS (SELECT 1 FROM studio_sandboxes WHERE project_id = ?1 AND sandbox_id <> ?2 AND status = 'promoted' AND destroyed_at >= last.deployed)
         -- The moved sandbox may have been deployed again since, and its row then says nothing of the move. The log does.
         OR EXISTS (SELECT 1 FROM studio_audit_logs WHERE project_id = ?1 AND target_ref <> ?2 AND action = 'sandbox.promote_to_byoc'
                    AND status = 'succeeded' AND created_at >= last.deployed)`,
    )
    .bind(project, sandbox.sandboxId, sandbox.createdAt)
    .first();
  return row !== null;
}
