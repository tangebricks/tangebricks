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
