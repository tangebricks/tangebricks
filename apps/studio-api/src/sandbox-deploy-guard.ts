import type { ProvisionerStepStartListener } from "../../../packages/deploy/src/target.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { defaultSandboxIdFor, purgeProjectState } from "./project-purge.ts";
import { forgetSandboxDeploy, insertWithinLimits, sandboxConditions, sandboxRef, studioLimits } from "./usage-limits.ts";
import type { LimitRefusal } from "./usage-limits.ts";
import { orgStoppedSql, personSuspendedSql } from "./suspension-sql.ts";

// Story 11.18 (security review round, finding M1): a sandbox deploy and a project delete must not overlap.
//
//  1. claimSandboxDeploy records the deploy as running (sandbox_deploys, status 'running') in the same statement that
//     checks that no other deploy of the project is running and that the project is still the caller org's. The
//     handler claims before it reads any secret, so from that moment a project delete (project-purge.ts
//     deleteProject, which refuses while a deploy is running) is refused. The reporter's deploy start later writes the
//     same row (an upsert). A deploy that answers before it starts (a refusal, a failed build) gives its claim back:
//     releaseUnstartedSandboxDeployClaim (middleware on the route) deletes the unstarted row when the handler returns.
//  2. guardSandboxUpload checks, before the first write and again right before the Worker is uploaded, that the project is still the deploying org's. A
//     deploy that outlived the running window (SANDBOX_DEPLOY_RUNNING_MS) may meet a delete (and the slug may even be
//     another org's by then); then nothing is uploaded and what the deploy made is destroyed.

/**
 * A running sandbox deploy younger than this refuses another one and a project delete (story 8.11's rule; 8.10 measured
 * ~2.4 s for a first deploy).
 */
export const SANDBOX_DEPLOY_RUNNING_MS = 120_000;

const claims = new WeakMap<Request, { deployId: string; started: boolean }>();

/** `sandboxId` and `dispatchNamespace`, with usage limits: the sandbox the claim is for, which the deploy then takes. */
export type SandboxDeployClaim =
  | { ok: true; sandboxId?: string; dispatchNamespace?: string }
  | { ok: false; status: 404 | 409; error: { code: string; message: string; deployId?: string } }
  | ({ ok: false } & LimitRefusal);

/**
 * Records `deployId` as the project's running sandbox deploy, unless another one started less than
 * SANDBOX_DEPLOY_RUNNING_MS ago (409 SANDBOX_DEPLOY_RUNNING) or the project is no longer `orgId`'s (404). One statement:
 * a delete and this claim cannot both succeed.
 */
export async function claimSandboxDeploy(
  env: StudioApiEnv,
  request: Request,
  claim: {
    project: string;
    orgId: string;
    userId: string;
    deployId: string;
    /** What the caller chose, if anything. */
    asked: { sandboxId?: string | undefined; dispatchNamespace?: string | undefined } | undefined;
    nowMs: number;
  },
): Promise<SandboxDeployClaim> {
  const db = env.STUDIO_DB;
  const since = new Date(claim.nowMs - SANDBOX_DEPLOY_RUNNING_MS).toISOString();
  const now = new Date(claim.nowMs).toISOString();
  // Story 16.7: with usage limits, whether this makes a new sandbox matters, so the claim names the one the deploy will take.
  const limited = studioLimits(env) !== null;
  const { sandboxId: askedId, dispatchNamespace: askedNamespace } = claim.asked ?? {};
  const current = limited
    ? await db
        .prepare(
          `SELECT sandbox_id, dispatch_namespace FROM studio_sandboxes
           WHERE project_id = ?1 AND status = 'active' AND sandbox_id = COALESCE(?2, sandbox_id) ORDER BY created_at DESC, expires_at DESC LIMIT 1`,
        )
        .bind(claim.project, askedId ?? null)
        .first<{ sandbox_id: string; dispatch_namespace: string }>()
    : null;
  const sandboxId = askedId ?? current?.sandbox_id ?? defaultSandboxIdFor(claim.project);
  const dispatchNamespace = askedNamespace ?? current?.dispatch_namespace ?? "px-sandboxes";
  const { running, kept, placed, placedByPerson, taken } = sandboxConditions(claim.project, sandboxId, dispatchNamespace, claim.userId, claim.nowMs);
  const claimed = { sql: "EXISTS (SELECT 1 FROM sandbox_deploys WHERE deploy_id = ?)", binds: [claim.deployId] };
  const claimedNot = (state: typeof kept) => ({ sql: `${claimed.sql} AND NOT ${state.sql}`, binds: [claim.deployId, ...state.binds] });
  const runningOr = (state: typeof kept) => ({ sql: `(${running.sql} OR ${state.sql})`, binds: [...running.binds, ...state.binds] });
  // Two projects deploying one id at once would make two sandboxes and keep a row for one. Checked here only with limits.
  const free = limited ? { sql: ` AND NOT ${taken.sql}`, binds: taken.binds } : { sql: "", binds: [] };
  const { refusal } = await insertWithinLimits(db, env, {
    taker: { person: claim.userId, org: claim.orgId },
    names: ["sandboxDeploysPerPersonPerDay", "sandboxDeploysPerOrganizationPerDay", "sandboxesPerPerson", "sandboxesPerOrganization", "newSandboxesPerDay"],
    unless: { sandboxesPerPerson: runningOr(placedByPerson), sandboxesPerOrganization: runningOr(placed), newSandboxesPerDay: kept },
    insert: {
      sql: `INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at)
       SELECT ?1, ?2, ?3, 'preview', 'running', ?4
       WHERE EXISTS (SELECT 1 FROM projects WHERE project_id = ?2 AND org_id = ?5)
         AND NOT EXISTS (
           SELECT 1 FROM sandbox_deploys
           WHERE project_id = ?2 AND status = 'running' AND deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\' AND started_at > ?6
         )${free.sql}`,
      binds: [claim.deployId, claim.project, sandboxId, now, claim.orgId, since, ...free.binds],
    },
    uses: [
      { kind: "sandbox_deploy", ref: claim.deployId, made: claimed },
      { kind: "new_sandbox", ref: claim.deployId, made: claimedNot(kept) },
      { kind: "sandbox", ref: sandboxRef(claim.project, sandboxId), made: claimedNot(running) },
    ],
    nowMs: claim.nowMs,
  });
  const mine = await db.prepare("SELECT 1 AS hit FROM sandbox_deploys WHERE deploy_id = ? LIMIT 1").bind(claim.deployId).first<{ hit: number }>();
  if (mine) {
    claims.set(request, { deployId: claim.deployId, started: false });
    return { ok: true, ...(limited ? { sandboxId, dispatchNamespace } : {}) };
  }
  const other = await db
    .prepare(
      `SELECT deploy_id FROM sandbox_deploys
       WHERE project_id = ? AND status = 'running' AND deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\' AND started_at > ?
       ORDER BY started_at DESC LIMIT 1`,
    )
    .bind(claim.project, since)
    .first<{ deploy_id: string }>();
  if (other) {
    return {
      ok: false,
      status: 409,
      error: { code: "SANDBOX_DEPLOY_RUNNING", message: "A sandbox deploy of this project is already running.", deployId: other.deploy_id },
    };
  }
  if (
    limited &&
    (await db
      .prepare(`SELECT 1 AS hit WHERE ${taken.sql}`)
      .bind(...taken.binds)
      .first())
  ) {
    return {
      ok: false,
      status: 409,
      error: { code: "SANDBOX_ID_IN_USE", message: `Sandbox "${sandboxId}" belongs to another project; choose a different sandbox id` },
    };
  }
  if (refusal) return { ok: false, ...refusal };
  return { ok: false, status: 404, error: { code: "PROJECT_NOT_FOUND", message: `Project "${claim.project}" not found` } };
}

/** The claimed deploy has started: its row is now the deploy's own record, kept whatever the answer. */
export function sandboxDeployStarted(request: Request): void {
  const claim = claims.get(request);
  if (claim) claim.started = true;
}

/** Middleware on the sandbox deploy route: a claim the deploy never started is given back when the handler returns. */
export async function releaseUnstartedSandboxDeployClaim(c: { env: StudioApiEnv; req: { raw: Request } }, next: () => Promise<void>): Promise<void> {
  try {
    await next();
  } finally {
    const claim = claims.get(c.req.raw);
    claims.delete(c.req.raw);
    const failed = (error: unknown) => console.error("a sandbox deploy claim was not settled:", error instanceof Error ? error.message : error);
    const db = c.env.STUDIO_DB;
    if (claim && !claim.started) {
      const unclaim = db.prepare("DELETE FROM sandbox_deploys WHERE deploy_id = ? AND status = 'running'").bind(claim.deployId);
      await (studioLimits(c.env) ? db.batch([unclaim, forgetSandboxDeploy(db, claim.deployId)]) : unclaim.run()).catch(failed);
    }
  }
}

class ProjectDeletedDuringDeployError extends Error {
  readonly code = "PROJECT_NOT_FOUND";
  constructor(project: string) {
    super(`Project "${project}" was deleted while its sandbox deployed; nothing was uploaded and the sandbox was removed`);
    this.name = "ProjectDeletedDuringDeployError";
  }

  /** The answer app.onError sends for it. */
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: 404 });
  }
}

class SuspendedDuringDeployError extends Error {
  readonly code = "DEPLOY_SUSPENDED";
  constructor() {
    super("The person or the organization was suspended while the sandbox deployed; nothing was uploaded");
    this.name = "SuspendedDuringDeployError";
  }

  /** The answer app.onError sends for it. */
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: 403 });
  }
}

/**
 * Wraps the sandbox apply's step-start listener: before its first step, which is before its first write whatever it changes, and
 * right before the Worker upload step (`worker_bundle`) or a secret set without one (`worker_secrets`), the project
 * must still be the deploying org's. If it is gone, or the slug now belongs to another org (deleted and created again
 * meanwhile), the apply stops (ProjectDeletedDuringDeployError, 404) before anything is uploaded. What this deploy made
 * is destroyed: its sandbox, unless the slug's new owner already holds that sandbox. Only a slug with no project at all
 * is purged again; a new owner's state is never touched.
 */
export function guardSandboxUpload(
  input: {
    env: StudioApiEnv;
    project: string;
    orgId: string;
    /** The person who deploys, or whom the agent acts for. */
    userId: string;
    target: { dispatchNamespace: string; sandboxId: string };
    platform: { destroySandbox(dispatchNamespace: string, sandboxId: string): unknown };
  },
  listener: ProvisionerStepStartListener,
): ProvisionerStepStartListener {
  let first = true;
  return async (step) => {
    const check = first || step.stepName === "worker_bundle" || step.stepName === "worker_secrets";
    first = false;
    if (check) {
      const db = input.env.STUDIO_DB;
      const row = await db
        .prepare(`SELECT org_id, (${orgStoppedSql("projects.org_id")} OR ${personSuspendedSql("?")}) AS suspended FROM projects WHERE project_id = ? LIMIT 1`)
        .bind(input.userId, input.project)
        .first<{ org_id: string; suspended: number }>();
      // Story 16.7: suspended while it deployed. Nothing is uploaded; what was there stays.
      if (row?.org_id === input.orgId && Number(row.suspended) === 1) throw new SuspendedDuringDeployError();
      if (!row || row.org_id !== input.orgId) {
        const heldByOther = await db
          .prepare("SELECT 1 AS hit FROM studio_sandboxes WHERE sandbox_id = ? AND org_id IS NOT ? LIMIT 1")
          .bind(input.target.sandboxId, input.orgId)
          .first<{ hit: number }>();
        if (!heldByOther) await input.platform.destroySandbox(input.target.dispatchNamespace, input.target.sandboxId);
        if (!row) {
          await purgeProjectState(input.env, input.project, { sandboxPlatformFor: () => input.platform }).catch((error: unknown) => {
            console.error(`purge after a deploy of deleted project ${input.project} failed:`, error instanceof Error ? error.message : error);
          });
        }
        throw new ProjectDeletedDuringDeployError(input.project);
      }
    }
    return listener(step);
  };
}
