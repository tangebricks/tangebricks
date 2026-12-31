// What an approval of an agent's move from the sandbox to a Cloudflare account covers in the databases: every migration of
// the preview's plan and, if asked for, production's, by name and SQL. A person's request is not held to it.
import { sha256Hex } from "@tangebricks/assembler";
import type { D1Like } from "@tangebricks/sdk";
import { keepApprovalSpent } from "./approval-gate.ts";
import { summarizePlanMigrations } from "./approvals.ts";
import type { ApprovalMigrationSummary } from "./approvals.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "./auth.ts";
import type { StudioCaller } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { waitingDeletes } from "./deploy/waiting-deletes.ts";
import type { WithWaiting } from "./deploy/waiting-deletes.ts";
import { approvedTimedJobs, timedJobsOfAll, timedJobsRefusal } from "./deploy/timed-jobs.ts";
import type { TimedJob, TimedJobsPlan } from "./deploy/timed-jobs.ts";
import { recordedAfter } from "./recorded-after.ts";
import type { DeployTokenMetadata, ProjectEnvironmentTargetRecord } from "./security/token-vault.ts";

type MoveEnv = "preview" | "production";
interface MovePlan {
  timedJobs?: TimedJobsPlan;
  d1: { pendingMigrations: string[]; pendingMigrationSql?: Record<string, string>; destructiveWarnings: ReadonlyArray<{ migrationName: string }> };
}
type BuiltPlan = ({ ok: true; plan: MovePlan } & WithWaiting) | { ok: false; error: unknown; status: number };

export interface MoveApproval {
  /** Per environment, a hash of its migrations; bound in the approval's fingerprint. Empty for a person. */
  digests: Partial<Record<MoveEnv, string>>;
  /** The Cloudflare account the move goes to, once it is known: for a person's request too. */
  accountId?: string;
  summary: { migrations?: ApprovalMigrationSummary[]; destructiveWarnings?: number; confirmDestructive?: boolean; timedJobs?: TimedJob[] };
}

/** The account and token a move names: the stored token, or an inline one that is verified and not stored yet. */
export function moveDestination(
  orgId: string,
  inline: { accountId?: string | null; accountName?: string | null } | null | undefined,
  stored: DeployTokenMetadata | null | undefined,
): DeployTokenMetadata | null {
  if (!inline?.accountId) return stored ?? null;
  return {
    tokenRef: "tok_named_in_the_request",
    orgId,
    accountId: inline.accountId,
    accountName: inline.accountName ?? "",
    tokenLast4: "",
    scopes: [],
    status: "active",
    kekVersion: 0,
    createdBy: "",
    createdAt: "",
    lastVerifiedAt: null,
    revokedAt: null,
    lastCheck: null,
  };
}

/** The environment as it will be once it points at `destination`; what is deployed there stays what it was. */
export function plannedEnvironment(
  saved: ProjectEnvironmentTargetRecord | null,
  destination: DeployTokenMetadata | null | undefined,
  projectId: string,
  envName: MoveEnv,
): ProjectEnvironmentTargetRecord | null {
  if (!destination) return saved;
  const { orgId, accountId, accountName, tokenRef } = destination;
  const fresh = { projectId, orgId, envName, deployedRev: null, buildHash: null, codeHash: null, graphHash: null, status: "connected", updatedAt: "" };
  return { ...(saved ?? fresh), target: { type: "byoc", accountId, tokenRef, envName }, accountName };
}

async function migrationsOf(built: { plan: MovePlan } & WithWaiting): Promise<{ list: ApprovalMigrationSummary[]; digest: string }> {
  const { plan } = built;
  const list = await summarizePlanMigrations({
    pendingMigrations: plan.d1.pendingMigrations,
    ...(plan.d1.pendingMigrationSql ? { pendingMigrationSql: plan.d1.pendingMigrationSql } : {}),
    destructiveNames: [...plan.d1.destructiveWarnings.map((w) => w.migrationName), ...waitingDeletes(built)],
  });
  return { list, digest: await sha256Hex(JSON.stringify(list)) };
}

/** Before anyone is asked: the plans' migrations, or a refusal when a destructive one was not confirmed by name. */
export async function moveApprovalOf(
  caller: StudioCaller,
  body:
    | {
        deployProduction?: boolean | undefined;
        confirmDestructive?: boolean | undefined;
        confirmedMigrationNames?: readonly string[] | undefined;
        confirmTimedJobs?: readonly string[] | undefined;
      }
    | undefined,
  planFor: (envName: MoveEnv) => Promise<BuiltPlan>,
): Promise<MoveApproval | Response> {
  const environments = body?.deployProduction ? (["preview", "production"] as const) : (["preview"] as const);
  const plans: MovePlan[] = [];
  for (const envName of environments) {
    const built = await planFor(envName);
    if (!built.ok) return Response.json({ error: built.error }, { status: built.status });
    plans.push(built.plan);
  }
  // Story 14.54: a person is asked too, once for both environments.
  const asked = timedJobsOfAll(plans);
  const refused = timedJobsRefusal({ ...plans[0], ...asked }, body?.confirmTimedJobs);
  if (refused) return refused;
  const jobs = approvedTimedJobs(asked, body?.confirmTimedJobs);
  if (caller.kind !== "mcp_token") return { digests: {}, summary: {} };
  const digests: MoveApproval["digests"] = {};
  const migrations = new Map<string, ApprovalMigrationSummary>();
  for (const envName of environments) {
    const built = await planFor(envName);
    if (!built.ok) return Response.json({ error: built.error }, { status: built.status });
    const { list, digest } = await migrationsOf(built);
    digests[envName] = digest;
    // Whether a migration is destructive depends on what the environment holds, so one that is in either stays so.
    for (const m of list) {
      const key = `${m.name}:${m.sha256}`;
      migrations.set(key, { ...m, destructive: m.destructive || migrations.get(key)?.destructive === true });
    }
  }
  const all = [...migrations.values()];
  const destructive = [...new Set(all.filter((m) => m.destructive).map((m) => m.name))];
  const confirmed = new Set(body?.confirmDestructive === true ? body.confirmedMigrationNames : []);
  if (!destructive.every((name) => confirmed.has(name))) {
    return Response.json(
      {
        ok: false,
        error: {
          code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
          message:
            "This move runs destructive SQL migrations that permanently drop data. Set confirmDestructive: true and include their names in confirmedMigrationNames.",
          requiredMigrationNames: destructive,
        },
      },
      { status: 422 },
    );
  }
  return { digests, summary: { migrations: all, destructiveWarnings: destructive.length, confirmDestructive: body?.confirmDestructive === true, ...jobs } };
}

/**
 * Right before an environment is deployed: a conflict when it is connected to another account than the one the move goes
 * to, or when its migrations are no longer those that were approved.
 */
export async function refuseChangedMove(
  request: Request,
  approval: MoveApproval,
  envName: MoveEnv,
  built: { plan: MovePlan; envRecord: ProjectEnvironmentTargetRecord } & WithWaiting,
): Promise<Response | null> {
  if (approval.accountId && approval.accountId !== built.envRecord.target.accountId) {
    if (envName === "production") keepApprovalSpent(request);
    const message = `${envName} was connected to another Cloudflare account while this move ran, so it was not deployed. Look at the project's account, then move again.`;
    return Response.json({ ok: false, error: { code: "CONFLICT", message } }, { status: 409 });
  }
  const approved = approval.digests[envName];
  if (approved === undefined || approved === (await migrationsOf(built)).digest) return null;
  // Production comes after the preview was deployed: the approval has been used.
  if (envName === "production") keepApprovalSpent(request);
  return Response.json(
    {
      ok: false,
      error: { code: "CONFLICT", message: `The ${envName} migrations changed after this was approved. ${envName} was not deployed; ask for a new approval.` },
    },
    { status: 409 },
  );
}

/**
 * Right before Production: deploying the preview takes a while. Why whoever moves the sandbox may not go on, asked again: they or
 * the organization were suspended, they were signed out, or they lost the role. Null when they may.
 */
export async function refuseMoverNow(env: StudioApiEnv, request: Request, project: string, orgId: string): Promise<{ code: string; message: string } | null> {
  const resolved = await resolveStudioCaller(env, request);
  if (!resolved.ok) return resolved.error;
  const access = await authorizeProjectAccess(env.STUDIO_DB, resolved.caller, project, "mutate", undefined, "deploy");
  if (!access.ok) return access.error;
  return access.orgId === orgId ? null : { code: "FORBIDDEN_ORG", message: "The project belongs to another organization now." };
}

/** What an error, or an answer that is one, says: its code, message and details. Anything unexpected is only logged. */
async function reasonOf(reason: unknown): Promise<{ code?: string; message?: string }> {
  const { getResponse } = (reason ?? {}) as { getResponse?: () => Response };
  const answer = reason instanceof Response ? reason : typeof getResponse === "function" ? getResponse.call(reason) : null;
  const body = answer ? ((await answer.json().catch(() => null)) as { error?: object } | null) : null;
  if (body?.error) return body.error;
  if (!answer && !(reason instanceof Error)) return (reason ?? {}) as { code?: string; message?: string };
  console.error("a move stopped at production:", reason instanceof Error ? reason.message : answer?.status);
  return { message: "Studio had an unexpected error, so look at production's deployments first." };
}

/**
 * A move that stopped at production, after the preview was deployed: the answer and the log say where the preview is and
 * what became of production. The sandbox stays, and an approval that allowed the move stays used.
 */
export async function stoppedAtProduction(
  db: D1Like,
  request: Request,
  move: {
    caller: StudioCaller;
    sandboxId: string;
    preview: { deployId: string; environment: ProjectEnvironmentTargetRecord; deployment: { url: string } };
  },
  stop: unknown,
): Promise<Response> {
  keepApprovalSpent(request);
  const { deployId, environment, deployment } = move.preview;
  const { accountId } = environment.target;
  const production = await reasonOf(stop);
  const facts = { reason: production.code ?? null, previewDeployId: deployId, accountId, workerUrl: deployment.url };
  await recordedAfter(() =>
    recordStudioAuditLog(db, {
      orgId: environment.orgId,
      projectId: environment.projectId,
      actorType: move.caller.author.type,
      actorId: move.caller.author.id,
      action: "sandbox.promote_to_byoc",
      status: "failed",
      targetRef: move.sandboxId,
      details: { code: "MOVE_STOPPED_AT_PRODUCTION", ...facts, sandboxDestroyed: false },
      request,
    }),
  );
  const why = production.message ?? production.code ?? "Its plan could not be made.";
  const error = {
    code: "MOVE_STOPPED_AT_PRODUCTION",
    message: `Preview was deployed to the Cloudflare account ${environment.accountName} (${accountId}): ${deployment.url}. The sandbox was kept. Production did not finish: ${why}`,
    ...facts,
    production,
  };
  return Response.json({ ok: false, error }, { status: 409 });
}
