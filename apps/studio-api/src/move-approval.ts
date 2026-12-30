// What an approval of an agent's move from the sandbox to a Cloudflare account covers in the databases: every migration of
// the preview's plan and, if asked for, production's, by name and SQL. A person's request is not held to it.
import { sha256Hex } from "@tangebricks/assembler";
import { keepApprovalSpent } from "./approval-gate.ts";
import { summarizePlanMigrations } from "./approvals.ts";
import type { ApprovalMigrationSummary } from "./approvals.ts";
import type { StudioCaller } from "./auth.ts";
import type { DeployTokenMetadata, ProjectEnvironmentTargetRecord } from "./security/token-vault.ts";

type MoveEnv = "preview" | "production";
interface MovePlan {
  d1: { pendingMigrations: string[]; pendingMigrationSql?: Record<string, string>; destructiveWarnings: ReadonlyArray<{ migrationName: string }> };
}
type BuiltPlan = { ok: true; plan: MovePlan } | { ok: false; error: unknown; status: number };

export interface MoveApproval {
  /** Per environment, a hash of its migrations; bound in the approval's fingerprint. Empty for a person. */
  digests: Partial<Record<MoveEnv, string>>;
  /** The Cloudflare account the move goes to, once it is known: for a person's request too. */
  accountId?: string;
  summary: { migrations?: ApprovalMigrationSummary[]; destructiveWarnings?: number; confirmDestructive?: boolean };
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

async function migrationsOf(plan: MovePlan): Promise<{ list: ApprovalMigrationSummary[]; digest: string }> {
  const list = await summarizePlanMigrations({
    pendingMigrations: plan.d1.pendingMigrations,
    ...(plan.d1.pendingMigrationSql ? { pendingMigrationSql: plan.d1.pendingMigrationSql } : {}),
    destructiveNames: plan.d1.destructiveWarnings.map((w) => w.migrationName),
  });
  return { list, digest: await sha256Hex(JSON.stringify(list)) };
}

/** Before anyone is asked: the plans' migrations, or a refusal when a destructive one was not confirmed by name. */
export async function moveApprovalOf(
  caller: StudioCaller,
  body:
    { deployProduction?: boolean | undefined; confirmDestructive?: boolean | undefined; confirmedMigrationNames?: readonly string[] | undefined } | undefined,
  planFor: (envName: MoveEnv) => Promise<BuiltPlan>,
): Promise<MoveApproval | Response> {
  if (caller.kind !== "mcp_token") return { digests: {}, summary: {} };
  const digests: MoveApproval["digests"] = {};
  const migrations = new Map<string, ApprovalMigrationSummary>();
  for (const envName of body?.deployProduction ? (["preview", "production"] as const) : (["preview"] as const)) {
    const built = await planFor(envName);
    if (!built.ok) return Response.json({ error: built.error }, { status: built.status });
    const { list, digest } = await migrationsOf(built.plan);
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
  return { digests, summary: { migrations: all, destructiveWarnings: destructive.length, confirmDestructive: body?.confirmDestructive === true } };
}

/**
 * Right before an environment is deployed: a conflict when it is connected to another account than the one the move goes
 * to, or when its migrations are no longer those that were approved.
 */
export async function refuseChangedMove(
  request: Request,
  approval: MoveApproval,
  envName: MoveEnv,
  { plan, envRecord }: { plan: MovePlan; envRecord: ProjectEnvironmentTargetRecord },
): Promise<Response | null> {
  if (approval.accountId && approval.accountId !== envRecord.target.accountId) {
    if (envName === "production") keepApprovalSpent(request);
    const message = `${envName} was connected to another Cloudflare account while this move ran, so it was not deployed. Look at the project's account, then move again.`;
    return Response.json({ ok: false, error: { code: "CONFLICT", message } }, { status: 409 });
  }
  const approved = approval.digests[envName];
  if (approved === undefined || approved === (await migrationsOf(plan)).digest) return null;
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
 * A move that stopped before production, after the preview was deployed: the answer says where the preview is and why
 * production is not. The sandbox stays, and an approval that allowed the move stays used.
 */
export function stoppedAtProduction(
  request: Request,
  preview: { deployId: string; environment: ProjectEnvironmentTargetRecord; deployment: { url: string } },
  reason: unknown,
): Response {
  keepApprovalSpent(request);
  const { accountId } = preview.environment.target;
  const { code, message } = (reason ?? {}) as { code?: string; message?: string };
  const error = {
    code: "MOVE_STOPPED_AT_PRODUCTION",
    message: `Preview was deployed to the Cloudflare account ${preview.environment.accountName} (${accountId}): ${preview.deployment.url}. Production was not deployed: ${message ?? code ?? "its plan could not be made."} The sandbox was kept.`,
    reason: code ?? null,
    previewDeployId: preview.deployId,
    accountId,
    workerUrl: preview.deployment.url,
  };
  return Response.json({ ok: false, error }, { status: 409 });
}
