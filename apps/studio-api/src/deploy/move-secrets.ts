// Story 14.15, part 13: a move from the sandbox makes and checks an app's secrets as a deploy and a promotion do.
//
// Both plans are made before anybody is asked, so a missing secret stops the move while nothing is written. The secrets
// Studio makes are stored and bound to the draft before the first upload. That moves the draft's revision; the move ships the
// sandbox's build at the revision it was made from, planned again with the stored secrets. A retry finds them and makes none.
import { recordStudioAuditLog } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { generatedSecretRef } from "../generated-secrets.ts";
import { secretsFromPreview } from "../secret-scope.ts";
import type { DeployTokenMetadata } from "../security/token-vault.ts";
import type { DeployEnvName } from "../../../../packages/deploy/src/target.ts";
import { storeAndBindSecrets } from "./approved-secrets.ts";
import type { DeployContext } from "./context.ts";
import { planBlocked } from "./plan-blocked.ts";
import { buildEnvironmentPlanContext } from "./plan-context.ts";
import type { PromotedBuild } from "./promoted-revision.ts";

interface Mover {
  env: StudioApiEnv;
  project: string;
  orgId: string;
  request: Request;
  role: string;
  caller: StudioCaller;
  promoted: PromotedBuild;
}
type Context = Awaited<ReturnType<typeof buildEnvironmentPlanContext>>;
type Ready = Extract<Context, { ok: true }>;
type Generated = Readonly<Record<string, string>>;

/** Names only, for the approval's summary and what it is bound to. A list that would be empty is left out. */
interface MoveSecrets {
  /** What Studio makes for the preview. */
  generateSecrets?: string[];
  generate?: string[];
  /** What Production gets from the preview, as in a promotion: the secrets kept for it, those made now included. */
  secretsFromPreview?: string[];
}

const planFor = (
  { env, project, orgId, promoted }: Mover,
  envName: DeployEnvName,
  deployContext: DeployContext,
  more: { generated?: Generated; destination?: DeployTokenMetadata | null; destinationToken?: string | undefined } = {},
) =>
  buildEnvironmentPlanContext(
    { env, project, orgId, envName, promoted, allowPreviewScopedSecrets: true, persistCustomMigrations: false, ...more },
    deployContext,
  );

const toMake = (ctx: Ready) => ctx.plan.secrets.filter((s) => s.status === "will_generate");

/** What stops a move as it stops a deploy: a missing secret, and on Production the stub identity, which trusts a request header. */
const STOPS_A_MOVE = ["MISSING_REQUIRED_SECRETS", "PRODUCTION_IDENTITY_STUB_FORBIDDEN"];

/** A deploy's answer when one of those is there. The plan's other blockers do not stop a move. */
async function refuseBlocked(p: Mover, envName: DeployEnvName, ctx: Ready): Promise<Response | null> {
  const blocked = planBlocked({ ...ctx.plan, blockers: ctx.plan.blockers.filter((b) => STOPS_A_MOVE.includes(b.code)) }, envName);
  if (!blocked) return null;
  await recordStudioAuditLog(p.env.STUDIO_DB, {
    orgId: p.orgId,
    projectId: p.project,
    actorType: p.caller.author.type,
    actorId: p.caller.author.id,
    action: "sandbox.promote_to_byoc",
    status: "validation_failed",
    details: blocked.audit,
    request: p.request,
  });
  return Response.json(blocked.answer, { status: 422 });
}

/** The move's plans, for the account it names, or the answer of a deploy that can't start. Nothing is written yet. */
export async function planMove(
  p: Mover,
  withProduction: boolean,
  to: { destination: DeployTokenMetadata | null; destinationToken: string | undefined },
  deployContext: DeployContext,
): Promise<{ planOf: (envName: DeployEnvName) => Promise<Context>; secrets: MoveSecrets } | Response> {
  const plans = new Map<DeployEnvName, Ready>();
  let names: string[] = [];
  for (const envName of withProduction ? (["preview", "production"] as const) : (["preview"] as const)) {
    // Production comes after the preview, so what is made for the preview is there by then.
    const ctx = await planFor(p, envName, deployContext, { ...to, generated: Object.fromEntries(names.map((n) => [n, generatedSecretRef(n)])) });
    if (!ctx.ok) return Response.json({ error: ctx.error }, { status: ctx.status });
    const refused = await refuseBlocked(p, envName, ctx);
    if (refused) return refused;
    plans.set(envName, ctx);
    if (envName === "preview") names = toMake(ctx).map((s) => s.name).sort(); // prettier-ignore
  }
  const production = plans.get("production");
  const fromPreview = production ? [...new Set([...names, ...(secretsFromPreview(production.plan).secretsFromPreview ?? [])])].sort() : [];
  return {
    planOf: async (envName) => plans.get(envName)!,
    secrets: {
      ...(names.length > 0 ? { generateSecrets: names, generate: names.map((n) => `generate ${n}`) } : {}),
      ...(fromPreview.length > 0 ? { secretsFromPreview: fromPreview } : {}),
    },
  };
}

/** An agent's move does no more than what was approved. */
const notApproved = (p: Mover, names: string[], approved: readonly string[] = []) => {
  const more = p.caller.kind === "mcp_token" ? names.filter((n) => !approved.includes(n)) : [];
  if (more.length === 0) return null;
  return { code: "CONFLICT", message: `The move needs more secrets than was approved: ${more.join(", ")}. Ask for a new approval.` };
};

/** Right before the preview: its secrets are made, and the plan has them. */
export async function readyToMove(p: Mover, approved: MoveSecrets, deployContext: DeployContext): Promise<{ ctx: Ready; generated: Generated } | Response> {
  const first = await planFor(p, "preview", deployContext);
  if (!first.ok) return Response.json({ error: first.error }, { status: first.status });
  const refused = await refuseBlocked(p, "preview", first);
  if (refused) return refused;
  const secrets = toMake(first);
  if (secrets.length === 0) return { ctx: first, generated: {} };
  const changed = notApproved(p, secrets.map((s) => s.name), approved.generateSecrets); // prettier-ignore
  if (changed) return Response.json({ ok: false, error: changed }, { status: 409 });

  const res = await getBlueprintStub(p.env, p.project).fetch(`http://blueprint-do/state?project=${encodeURIComponent(p.project)}`, { method: "GET" });
  const draft = ((await res.json()) as ProjectStatePayload).state;
  const refs = draft.secretRefs ?? [];
  // The draft may have moved on since the sandbox: a brick it no longer has, or a secret somebody bound, stays as it is.
  const leave = (s: { name: string; brick: string }) =>
    !(draft.bricks ?? []).some((b) => (typeof b === "string" ? b : b.id) === s.brick) ||
    refs.some((r) => r.targetKind === "brick" && r.targetId === s.brick && r.secretName === s.name);
  const made = await storeAndBindSecrets({ ...p, envName: "preview", secrets }, refs, deployContext, leave);
  if (!made.ok) return Response.json({ ok: false, error: made.error }, { status: made.status });

  const generated = Object.fromEntries(made.stored.map((s) => [s.name, s.ref]));
  const ctx = await planFor(p, "preview", deployContext, { generated });
  if (!ctx.ok) return Response.json({ error: ctx.error }, { status: ctx.status });
  const blocked = await refuseBlocked(p, "preview", ctx);
  return blocked ?? missingNow(ctx, generated) ?? { ctx, generated };
}

/** A secret counted as made has to be in the vault, or the app would be uploaded without it. */
function missingNow(ctx: Ready, generated: Generated): Response | null {
  const gone = Object.keys(generated).filter((name) => !ctx.configuredSecretValues[name]);
  if (gone.length === 0) return null;
  const error = {
    code: "MISSING_REQUIRED_SECRETS",
    message: `Missing required secrets: ${gone.join(", ")}`,
    remediation: "Save a value for them, then move again.",
  };
  return Response.json({ ok: false, error }, { status: 422 });
}

/** Right before Production: its plan, with the preview's secrets as in a promotion. */
export async function readyForProduction(p: Mover, approved: MoveSecrets, generated: Generated, deployContext: DeployContext) {
  const ctx = await planFor(p, "production", deployContext, { generated });
  if (!ctx.ok) return ctx;
  const refused = (await refuseBlocked(p, "production", ctx)) ?? missingNow(ctx, generated);
  if (refused) return { ok: false as const, error: refused };
  const changed = notApproved(p, secretsFromPreview(ctx.plan).secretsFromPreview ?? [], approved.secretsFromPreview);
  return changed ? { ok: false as const, error: changed } : ctx;
}
