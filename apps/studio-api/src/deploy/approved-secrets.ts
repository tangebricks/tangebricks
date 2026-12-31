// Issue #218: the secrets Studio makes for an approved preview deploy, moved from index.ts.
import { computeBlueprintCodeHash, computeBlueprintGraphHash } from "@tangebricks/blueprint";
import { environmentChangedMeanwhile } from "../unrecorded-deployment.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { recordStudioAuditLog } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { storeGeneratedSecrets } from "../generated-secrets.ts";
import { vaultKeyOf } from "../root-keys.ts";
import type { DeployContext } from "./context.ts";
import { buildEnvironmentPlanContext } from "./plan-context.ts";
import { asShown } from "./shown-plan.ts";
import type { DeployEnvName } from "../../../../packages/deploy/src/target.ts";

/**
 * Story 1.19: after the deploy's approval gate, the platform-made secrets of a preview deploy are generated (32 random
 * bytes, sealed in the vault; an existing row is reused), bound to their brick in the blueprint, and the plan is built
 * again on the bound refs. Returns names and refs only; the audit row holds the same.
 */
export async function generateApprovedDeploySecrets(
  p: {
    env: StudioApiEnv;
    project: string;
    orgId: string;
    envName: DeployEnvName;
    request: Request;
    role: string;
    caller: StudioCaller;
    secrets: ReadonlyArray<{ name: string; requiredByBrick: string }>;
    customMigs: Parameters<typeof buildEnvironmentPlanContext>[0]["customMigrationsInput"];
    /** Story 6.1: the major upgrades the deploy acknowledged; the plan built again after the bind keeps them. */
    acknowledgeUpgrades?: readonly string[];
    /** What the approval (or the session's request) covered: the bind may move the revision by one, and nothing else. */
    approved: { revision: number; state: ProjectStatePayload["state"]; accountId: string; migrations: string };
  },
  deployContext: DeployContext,
): Promise<
  | { ok: true; ctx: Extract<Awaited<ReturnType<typeof buildEnvironmentPlanContext>>, { ok: true }> }
  | { ok: false; status: 409 | 422 | 500; error: { code: string; message: string; remediation?: string } }
> {
  if (p.envName !== "preview") {
    return {
      ok: false,
      status: 422,
      error: {
        code: "MISSING_REQUIRED_SECRETS",
        message: `Production never generates secrets: ${p.secrets.map((s) => s.name).join(", ")}`,
        remediation: "Bind a value in Studio (Connections/secrets) or promote from preview.",
      },
    };
  }
  const approvedRefs = p.approved.state.secretRefs ?? [];
  const made = await storeAndBindSecrets(p, approvedRefs, deployContext);
  if (!made.ok) return made;
  const { toBind } = made;
  const ctx = await buildEnvironmentPlanContext(
    {
      env: p.env,
      project: p.project,
      orgId: p.orgId,
      envName: p.envName,
      customMigrationsInput: p.customMigs,
      persistCustomMigrations: false,
      ...(p.acknowledgeUpgrades ? { acknowledgeUpgrades: p.acknowledgeUpgrades } : {}),
    },
    deployContext,
  );
  if (!ctx.ok) return { ok: false, status: 422, error: ctx.error };
  if (ctx.envRecord.target.accountId !== p.approved.accountId) return { ...environmentChangedMeanwhile(p.envName), status: 409 };
  // Only the bind may have changed the blueprint: any other op that landed after the approval is not deployed under it. The
  // blueprint must be the approved one with exactly these binds applied (one revision for the bind batch, none when nothing
  // needed binding), and hash as that (the assembled code carries the refs, so the build hash itself moves with the bind).
  const bindKey = (r: { targetKind: string; targetId: string; secretName: string }) => `${r.targetKind}|${r.targetId}|${r.secretName}`;
  const rebound = new Set(toBind.map((s) => bindKey({ targetKind: "brick", targetId: s.brick, secretName: s.name })));
  const expected = {
    ...p.approved.state,
    secretRefs: [
      ...approvedRefs.filter((r) => !rebound.has(bindKey(r))),
      ...toBind.map((s) => ({ ref: s.ref, targetKind: "brick" as const, targetId: s.brick, secretName: s.name })),
    ],
  };
  if (
    ctx.current.revision !== p.approved.revision + (toBind.length > 0 ? 1 : 0) ||
    computeBlueprintCodeHash(ctx.current.state) !== computeBlueprintCodeHash(expected) ||
    computeBlueprintGraphHash(ctx.current.state) !== computeBlueprintGraphHash(expected)
  ) {
    return {
      ok: false,
      status: 409,
      error: {
        code: "APPROVAL_STALE",
        message: `The blueprint changed after this deploy was approved (approved revision ${p.approved.revision}, now ${ctx.current.revision}); nothing was deployed. The generated secrets are stored and bound and will be reused.`,
        remediation: "Plan again and request a new approval for the current revision, then retry the deploy.",
      },
    };
  }
  if (ctx.plan.blockers.length > 0) {
    const b = ctx.plan.blockers[0]!;
    return { ok: false, status: 422, error: { code: b.code, message: b.message, remediation: b.remediation } };
  }
  const checked = await asShown({ shown: { buildHash: ctx.buildHash, migrations: p.approved.migrations } }, ctx);
  return checked.ok ? { ok: true, ctx: checked } : checked;
}

type SecretRefs = NonNullable<ProjectStatePayload["state"]["secretRefs"]>;

/**
 * Seals each secret in the vault (an existing row is reused), binds it to its brick in the blueprint and writes the audit row.
 * `refs`: what the blueprint binds now. `leave`: a secret the blueprint is not changed for. Nothing here has a value.
 */
export async function storeAndBindSecrets(
  p: {
    env: StudioApiEnv;
    project: string;
    orgId: string;
    envName: DeployEnvName;
    request: Request;
    role: string;
    caller: StudioCaller;
    secrets: ReadonlyArray<{ name: string; requiredByBrick: string }>;
  },
  refs: SecretRefs,
  { appOptions }: DeployContext,
  leave: (secret: { name: string; brick: string }) => boolean = () => false,
) {
  const db = p.env.STUDIO_DB;
  await appOptions.deploy?.beforeGeneratedSecretBind?.({ project: p.project, envName: p.envName });
  const stored = await storeGeneratedSecrets({
    db,
    vaultKey: vaultKeyOf(p.env),
    orgId: p.orgId,
    project: p.project,
    actorId: p.caller.author.id,
    secrets: p.secrets,
  });
  // A ref the blueprint already binds to the same brick and name (a re-imported blueprint carries the ref of the secret
  // generated in its old project, with no vault row here) needs no bind: the blueprint must not move for it.
  const toBind = stored.filter(
    (s) => !leave(s) && !refs.some((r) => r.targetKind === "brick" && r.targetId === s.brick && r.secretName === s.name && r.ref === s.ref),
  );
  const doStatus =
    toBind.length === 0
      ? 200
      : (
          await getBlueprintStub(p.env, p.project).fetch("http://blueprint-do/ops", {
            method: "POST",
            headers: { "content-type": "application/json", "x-studio-caller-role": p.role },
            body: JSON.stringify({
              project: p.project,
              orgId: p.orgId,
              callerRole: p.role,
              author: p.caller.author,
              summary: `Studio: bind generated secret${toBind.length > 1 ? "s" : ""} ${toBind.map((s) => s.name).join(", ")} (approved preview deploy)`,
              ops: toBind.map((s, i) => ({
                opId: `bind-generated-${s.ref}-${Date.now()}-${i}`,
                type: "bind_secret_ref",
                targetKind: "brick",
                targetId: s.brick,
                secretName: s.name,
                ref: s.ref,
              })),
            }),
          })
        ).status;
  await recordStudioAuditLog(db, {
    request: p.request,
    orgId: p.orgId,
    projectId: p.project,
    actorType: p.caller.author.type,
    actorId: p.caller.author.id,
    action: "secret.generate",
    status: doStatus === 200 ? "succeeded" : "failed",
    targetRef: `${p.project}:${p.envName}`,
    details: { envName: p.envName, secrets: stored.map((s) => ({ name: s.name, ref: s.ref, brick: s.brick, created: s.created })) },
  });
  if (doStatus === 200) return { ok: true as const, stored, toBind };
  return {
    ok: false as const,
    status: 500 as const,
    error: {
      code: "GENERATED_SECRET_BIND_FAILED",
      message: `The generated secret${stored.length > 1 ? "s" : ""} ${stored.map((s) => s.name).join(", ")} could not be bound (HTTP ${doStatus}); nothing was deployed. Retry the deploy.`,
    },
  };
}
