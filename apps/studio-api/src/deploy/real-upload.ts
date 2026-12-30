// Issue #218: what the real client uploads for one environment, moved from index.ts.
import { lockOfFiles, sha256Hex } from "@tangebricks/assembler";
import { projectSecrets } from "../project-signing.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { openVaultValue, SECRET_UNREADABLE } from "../root-keys.ts";
import { secretServes } from "../secret-scope.ts";
import { RESERVED_SECRET_NAMES } from "../reserved-secret-names.ts";
import { realUploadCompatibilityFlags } from "../generated-secrets.ts";
import { composeOrRefuse, kitsForDeploy } from "../deploy-kits.ts";
import type { ComposedUploadFields } from "../deploy-kits.ts";
import type { DeployContext } from "./context.ts";
import { StudioDeployRefusal } from "./refusal.ts";
import type { createStudioTokenResolver } from "../security/token-vault.ts";
import { deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import type { CloudflareApiClient, DeployEnvName, DeployTarget } from "../../../../packages/deploy/src/target.ts";
import { WORKFLOW_BINDING, WORKFLOW_CLASS } from "../../../../packages/deploy/src/worker/graph-run.ts";
import { AssetsRefusedError, assetsFromProjectFiles, assetsHashOf } from "../../../../packages/deploy/src/provisioner/assets.ts";
import { platformBindingsFromProjectFiles } from "../../../../packages/deploy/src/provisioner/platform-bindings.ts";
import type { AssetFile } from "../../../../packages/deploy/src/provisioner/assets.ts";

/**
 * What the real client uploads for one environment (story R53): the bundled Worker (gate, GraphRunner Workflow, signed
 * /__px routes around the assembled project), its non-secret bindings, the one GraphRunner Workflow its graphs run on, and
 * its secrets: the derived access key, the project's derived control-plane and webhook secrets (story 1.17; never the root),
 * and any brick secret from the vault. Refuses, before anything is written, when it cannot build a Worker that would work.
 */
export async function prepareRealWorkerUpload(
  params: {
    env: StudioApiEnv;
    project: string;
    orgId: string;
    envName: DeployEnvName;
    buildHash: string;
    target: DeployTarget;
    configuredSecretValues: Record<string, string>;
    /** Story 3.3: the Worker's own public origin (its workers.dev address), bound as PX_APP_BASE_URL for links in emails. */
    appOrigin?: string;
    kitHash?: string | undefined;
  },
  deployContext: DeployContext,
): Promise<
  ComposedUploadFields & {
    bundleCode: string;
    /** sha256 of the whole uploaded Worker (gate and runtime included): the code hash the account and drift compare. */
    bundleSha: string;
    accessKey: string;
    workflows: Array<{ name: string; className: string }>;
    workerBindings: Array<Record<string, unknown>>;
    /** ["nodejs_compat"] when the bundle imports `node:*` (the assembled wrangler.jsonc is not consulted); otherwise empty (story 1.19). */
    compatibilityFlags: string[];
    secrets: Record<string, string>;
    /** Story 3.1: the project's static assets (its assembled public/ files), uploaded with the Worker; their hash is in bundleSha. */
    assets: AssetFile[];
    /** Story 3.1: the identity project.json names; assets are uploaded only with a real one. */
    identity?: string;
  }
> {
  const { catalog, appOptions } = deployContext;
  const { env, project, envName } = params;
  const bundle = appOptions.deploy?.bundle;
  const kits = kitsForDeploy(env, appOptions.deploy); // story 11.2: compose from a kit, unless only a bundler is there
  if (!kits && !bundle) {
    throw new StudioDeployRefusal(
      "DEPLOY_BUNDLER_NOT_CONFIGURED",
      "This Studio has no Worker bundler, so it cannot build a deployable Worker. Run the deploy from a Studio started with a bundler (see docs/live-deploy.md).",
      501,
    );
  }
  const root = env.PX_TELEMETRY_SECRET;
  if (typeof root !== "string" || root.trim().length < 16) {
    throw new StudioDeployRefusal("NO_ROOT_SECRET", "PX_TELEMETRY_SECRET is not set: the deployed Worker's per-project secrets are derived from it.", 500);
  }
  const buildRow = await params.env.STUDIO_DB.prepare("SELECT files_json FROM builds WHERE build_hash = ? AND project_id = ? LIMIT 1")
    .bind(params.buildHash, project)
    .first<{ files_json: string }>();
  const files = buildRow ? (JSON.parse(buildRow.files_json) as Record<string, string>) : null;
  if (!files || typeof files["src/index.ts"] !== "string") {
    throw new StudioDeployRefusal("BUILD_NOT_ASSEMBLED", `The blueprint of "${project}" did not assemble into a project, so there is nothing to deploy.`, 422);
  }
  // Story 6.1: a stored build (a promotion, a rollback, a cached revision) is bundled again here. The bricks the bundler
  // resolves must be the versions the build's lock was assembled for, or the uploaded code would not be the build.
  const lock = lockOfFiles(files);
  if (!kits && lock?.bricks?.length) {
    const sources =
      appOptions.deploy?.bundleSources?.({ project, envName, files }) ??
      (appOptions.deploy?.bundleSources ? null : Object.fromEntries(Object.entries(catalog.bricks).map(([id, b]) => [id, b.manifest.version])));
    const mismatched = lock.bricks.filter((b) => sources?.[b.id] !== b.version);
    if (mismatched.length > 0) {
      throw new StudioDeployRefusal(
        "BUILD_SOURCE_MISMATCH",
        `The build ${params.buildHash} was assembled for ${mismatched.map((b) => `${b.id}@${b.version}`).join(", ")}, but the bundler would put ${mismatched
          .map((b) => `${b.id}@${sources?.[b.id] ?? "nothing"}`)
          .join(
            ", ",
          )} into the Worker; nothing was uploaded. Deploy a new revision assembled with the current catalog, or use a Studio whose bricks are the build's.`,
        422,
        { mismatched: mismatched.map((b) => ({ brick: b.id, locked: b.version, bundled: sources?.[b.id] ?? null })) },
      );
    }
  }
  const built = kits ? null : await bundle!({ project, envName, files });
  // Story 3.1: the assembled public/ files are the Worker's static assets. Checked (paths, sizes) before anything is written;
  // their hash joins the code hash, so a changed page redeploys and an unchanged one is a no-op.
  const assets = assetsFromProjectFiles(files);
  // Story 3.5: platform bindings the assembled project asks for (Workers AI), recorded in its lock (project.json). A
  // malformed one, or one named like the upload's other bindings or the project's secrets, refuses the deploy before
  // anything is written.
  let platformBindings: Array<Record<string, unknown>>;
  try {
    platformBindings = platformBindingsFromProjectFiles(files, [WORKFLOW_BINDING, ...Object.keys(params.configuredSecretValues)]);
  } catch (error) {
    throw new StudioDeployRefusal("BINDINGS_REFUSED", error instanceof Error ? error.message : String(error), 422);
  }
  // Fail closed: assets are served without the access key, so they ship only with a known, real identity (project.json).
  let identity: string | undefined;
  try {
    const parsed = (JSON.parse(files["project.json"] ?? "{}") as { identity?: unknown }).identity;
    identity = typeof parsed === "string" && parsed.length > 0 ? parsed : undefined;
  } catch {
    identity = undefined;
  }
  if (assets.length > 0 && (identity === undefined || identity === "stub"))
    throw new StudioDeployRefusal(
      "ASSETS_NEED_REAL_IDENTITY",
      "Static assets are served without the access key, so the project needs a real identity (core-auth or oidc-verify), not the stub.",
      422,
    );
  let assetsHash = "";
  try {
    assetsHash = await assetsHashOf(assets);
  } catch (error) {
    if (error instanceof AssetsRefusedError) throw new StudioDeployRefusal("ASSETS_REFUSED", error.message, 422);
    throw error;
  }
  const refuse = (code: string, message: string, details?: Record<string, unknown>) => new StudioDeployRefusal(code, message, 422, details);
  const kitArgs = {
    buildHash: params.buildHash,
    files,
    envName,
    ...(assetsHash ? { assetsHash } : {}),
    ...(params.kitHash ? { kitHash: params.kitHash } : {}),
  };
  const composed = kits ? await composeOrRefuse(kits, kitArgs, refuse) : null;
  const codeSha = composed?.codeSha ?? built!.sha256 ?? (await sha256Hex(built!.code));
  const { scriptName } = deriveEnvironmentResourceNames(project, params.target);
  const workflowName = `${scriptName}-graphs`;
  const signing = (await projectSecrets(env, project, params.orgId))!; // the root secret was checked above
  const secrets: Record<string, string> = {
    POC_ACCESS_KEY: await signing.accessKey(envName),
    PX_TELEMETRY_SECRET: signing.controlPlane,
    PX_TELEMETRY_WEBHOOK_SECRET: signing.webhook,
  };
  // Brick secrets: the vault's plaintext, decrypted here and sent only in the secret's own request body.
  for (const [name, value] of Object.entries(params.configuredSecretValues)) {
    if (!value.startsWith("sealed:")) continue;
    if (RESERVED_SECRET_NAMES.has(name)) continue; // story 14.45: a plan refuses it; a rollback to before that keeps Studio's own
    const row = await env.STUDIO_DB.prepare(
      "SELECT ciphertext_b64, iv_b64, env_scope FROM studio_secret_vault WHERE project_id = ? AND ref = ? AND status = 'valid' LIMIT 1",
    )
      .bind(project, value.slice("sealed:".length))
      .first<{ ciphertext_b64: string; iv_b64: string; env_scope: string }>();
    if (!row) {
      throw new StudioDeployRefusal(
        "SECRET_NOT_IN_VAULT",
        `The secret ${name} is bound to ${value.slice("sealed:".length)}, which has no valid row in this project's vault: store it again before deploying.`,
        422,
      );
    }
    if (!secretServes(row.env_scope, envName, { promoted: true })) {
      throw new StudioDeployRefusal("SECRET_NOT_IN_VAULT", `The secret ${name} was saved for ${row.env_scope} only while this deploy ran: plan again.`, 422);
    }
    secrets[name] = await openVaultValue(env, row.ciphertext_b64, row.iv_b64).catch(() => {
      throw new StudioDeployRefusal(
        SECRET_UNREADABLE,
        `The secret ${name} is saved, but Studio has no key that opens it. Nothing was uploaded and the value was not changed: the people who run this Studio can set the key it was saved with (docs/running-a-studio.md, "Keys").`,
        500,
      );
    });
  }
  return {
    ...composed?.fields,
    bundleCode: composed?.bundleCode ?? built!.code,
    bundleSha: composed?.bundleSha ?? (assetsHash ? await sha256Hex(`${codeSha}\nassets:${assetsHash}`) : codeSha),
    assets,
    ...(identity ? { identity } : {}),
    accessKey: secrets.POC_ACCESS_KEY!,
    workflows: [{ name: workflowName, className: composed?.fields.workflowClass ?? WORKFLOW_CLASS }],
    compatibilityFlags: composed?.compatibilityFlags ?? realUploadCompatibilityFlags(built!),
    workerBindings: [
      { type: "plain_text", name: "PX_ENVIRONMENT", text: envName },
      { type: "plain_text", name: "PX_PROJECT_ID", text: project },
      // Story 3.3: the app's own origin, so core-auth's email links point at it (never at a request's claimed origin).
      ...(params.appOrigin ? [{ type: "plain_text", name: "PX_APP_BASE_URL", text: params.appOrigin }] : []),
      { type: "workflow", name: WORKFLOW_BINDING, workflow_name: workflowName, class_name: WORKFLOW_CLASS },
      ...platformBindings,
    ],
    secrets,
  };
}

/**
 * Story 3.3: the workers.dev origin the Worker will answer at (`https://<script>.<subdomain>.workers.dev`), read before
 * the upload so it can be bound as PX_APP_BASE_URL; undefined when the account has no workers.dev name (the deploy then
 * stops later with NO_WORKERS_DEV_SUBDOMAIN, as before).
 */
export async function workersDevOriginFor(p: {
  controlPlane: CloudflareApiClient;
  target: DeployTarget;
  project: string;
  tokenResolver: ReturnType<typeof createStudioTokenResolver>;
  actorId: string;
  deployId: string;
}): Promise<string | undefined> {
  if (p.target.type !== "byoc" || !p.controlPlane.getWorkersSubdomain) return undefined;
  const token = await p.tokenResolver(p.target.tokenRef, { actor: p.actorId, deployId: p.deployId, action: "upload" });
  const subdomain = await p.controlPlane.getWorkersSubdomain(p.target.accountId, token);
  if (!subdomain) return undefined;
  const { scriptName } = deriveEnvironmentResourceNames(p.project, p.target);
  return `https://${scriptName}.${subdomain}.workers.dev`;
}
