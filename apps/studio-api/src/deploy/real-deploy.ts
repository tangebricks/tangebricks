// Issue #218: the end of a real deploy or rollback (secrets, address, smoke check) and its failure, moved from index.ts.
import type { D1Like } from "@tangebricks/sdk";
import { recordStudioAuditLog } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { secretValueHashes } from "../deploy-secrets.ts";
import type { DeployContext } from "./context.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { StudioDeployRefusal } from "./refusal.ts";
import type { createStudioTokenResolver } from "../security/token-vault.ts";
import { deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import { UnsignedWebhooksRefusedError } from "../../../../packages/deploy/src/unsigned-webhooks.ts";
import type { CloudflareApiClient, DeployTarget, createByocProvisioner } from "../../../../packages/deploy/src/target.ts";
import { KEY_HEADER } from "../../../../packages/deploy/src/worker/gate.ts";
import { NO_WORKERS_DEV_SUBDOMAIN_MESSAGE, isHttpWriteCall } from "../../../../packages/deploy/src/http-control-plane.ts";
import type { HttpCloudflareApiClient } from "../../../../packages/deploy/src/http-control-plane.ts";
import {
  CloudflareApiError,
  CloudflareMalformedError,
  CloudflareNetworkError,
  RequestGuardError,
} from "../../../../packages/deploy/src/provisioner/cloudflare.ts";
import { createRedactor } from "../../../../packages/deploy/src/provisioner/redact.ts";
import { StudioDeployClientConfigError } from "../deploy-client.ts";
import type { prepareRealWorkerUpload } from "./real-upload.ts";

/** The same keyed smoke check the CLI provisioner runs: /healthz with the gate's access key, a few tries. */
async function smokeCheckRealWorker(
  url: string,
  accessKey: string,
  firstDeploy: boolean,
  deployContext: DeployContext,
): Promise<{ status: number; attempts: number }> {
  const { appOptions } = deployContext;
  const workerFetch = appOptions.deploy?.workerFetch ?? ((request: Request) => fetch(request));
  const sleep = appOptions.deploy?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // A new workers.dev address can take a while to answer: up to ~120 s for a first deploy, ~20 s for a redeploy, with
  // backoff (1 s, 2 s, 4 s, 8 s, then 10 s). The budget counts the waits themselves, so an injected sleep keeps it exact.
  const budgetMs = firstDeploy ? (appOptions.deploy?.smokeTimeoutMs?.firstDeploy ?? 120_000) : (appOptions.deploy?.smokeTimeoutMs?.redeploy ?? 20_000);
  // The budget bounds wall time as well: each attempt is cut off by AbortSignal.timeout, and what counts is the larger of
  // the time waited between attempts and the wall-clock time since the first one.
  const started = Date.now();
  let waited = 0;
  const spent = () => Math.max(waited, Date.now() - started);
  let last = "no answer";
  for (let attempt = 1; ; attempt += 1) {
    const attemptMs = Math.max(1_000, Math.min(10_000, budgetMs - spent()));
    try {
      const res = await workerFetch(
        new Request(`${url.replace(/\/+$/, "")}/healthz`, {
          headers: { [KEY_HEADER]: accessKey },
          redirect: "manual",
          signal: AbortSignal.timeout(attemptMs),
        }),
      );
      if (res.ok) return { status: res.status, attempts: attempt };
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    const wait = Math.min(1_000 * 2 ** (attempt - 1), 10_000, budgetMs - spent());
    if (wait <= 0) break;
    await sleep(wait);
    waited += wait;
  }
  waited = spent();
  throw new StudioDeployRefusal(
    "SMOKE_CHECK_FAILED",
    `The deployed Worker did not answer ${url}/healthz with its access key within ${Math.round(waited / 1000)} s: ${last}`,
    502,
  );
}

/**
 * After the real upload: put the secrets whose value changed (or that the Worker lacks), delete the ones no longer bound,
 * give the result its real address, and smoke-check the Worker when its code, secrets or tables changed.
 */
/** The access key secret every Studio Worker gets; the smoke check answers with it (see completeRealDeploy). */
const ACCESS_KEY_SECRET = "POC_ACCESS_KEY";

export async function completeRealDeploy(
  p: {
    env: StudioApiEnv;
    project: string;
    target: Extract<DeployTarget, { type: "byoc" }>;
    deployId: string;
    actorId: string;
    controlPlane: CloudflareApiClient;
    tokenResolver: ReturnType<typeof createStudioTokenResolver>;
    upload: Awaited<ReturnType<typeof prepareRealWorkerUpload>>;
    applied: Awaited<ReturnType<ReturnType<typeof createByocProvisioner>["apply"]>>;
    previous: PersistedDeployedState;
    /** A rollback never deletes a secret: what it did not put is left on the Worker and its hash carried forward. */
    mode?: "deploy" | "rollback";
  },
  deployContext: DeployContext,
) {
  const { target, controlPlane, upload, applied } = p;
  const mode = p.mode ?? "deploy";
  const token = await p.tokenResolver(target.tokenRef, { actor: p.actorId, deployId: p.deployId, action: "secrets" });
  const { scriptName } = deriveEnvironmentResourceNames(p.project, target);
  const hashes = await secretValueHashes(p.env.PX_TELEMETRY_SECRET!, p.project, target.envName, upload.secrets);
  const previousHashes = p.previous.secretHashes ?? {};
  const live = await controlPlane.getScript(target.accountId, token, scriptName);
  const liveSecrets = new Set(live?.secrets ?? []);
  const actions = [...applied.appliedActions];
  let secretsChanged = false;
  /** Secret puts and deletes: each is one write call that makes a Worker version. */
  let secretWrites = 0;
  const putVersionIds: Array<string | undefined> = [];
  // Story 4.8: the secrets the Worker did not hold yet rode on the upload, so every version of it holds them (a first
  // deploy never deploys a version without the access key, which Cloudflare could still route to after this reports
  // success). They are bound already and are not put again.
  const carried = new Set(applied.uploadedSecrets ?? []);
  for (const name of carried) {
    // The put path's rule: an update when the secret was bound before. A secret is carried because the Worker lacked it,
    // or (story 11.26) because Studio's earlier deploy bound another value: either way an earlier deploy's hash is what
    // says it was bound (`live` is read after the upload). A held secret with no earlier hash is never carried.
    const action = previousHashes[name] ? "update" : "create";
    actions.push({ kind: "secret", name, action, summary: `Bound secret ${name} on ${scriptName} with the upload` });
  }
  // Story 6.1: every secret put makes a new Worker version holding the secrets put before it, and the smoke check below
  // proves only that a version holding the access key answers. So the access key goes last, and is put again whenever
  // another secret changed: a keyed answer then comes from a version holding every secret of this deploy. (Before, the
  // key went first and a brick secret last: a first deploy could pass the smoke check while the version serving requests
  // still lacked BETTER_AUTH_SECRET, and a sign-up straight after the promotion answered 500.)
  const changed = Object.keys(upload.secrets).filter((name) => !carried.has(name) && !(previousHashes[name] === hashes[name] && liveSecrets.has(name)));
  const others = changed.filter((name) => name !== ACCESS_KEY_SECRET);
  const putOrder = [...others, ...(others.length > 0 || changed.includes(ACCESS_KEY_SECRET) ? [ACCESS_KEY_SECRET] : [])].filter(
    (name) => name in upload.secrets,
  );
  for (const name of putOrder) {
    const value = upload.secrets[name]!;
    const put = await controlPlane.putScriptSecret(target.accountId, token, scriptName, name, value);
    putVersionIds.push(put.versionId);
    secretsChanged = true;
    secretWrites += 1;
    actions.push({
      kind: "secret",
      name,
      action: previousHashes[name] || liveSecrets.has(name) ? "update" : "create",
      summary: `Bound secret ${name} on ${scriptName}`,
    });
  }
  for (const name of Object.keys(previousHashes)) {
    if (mode === "rollback") break; // only a deploy, which knows every secret the blueprint binds, removes one
    if (name in upload.secrets || !liveSecrets.has(name)) continue;
    if (!controlPlane.deleteScriptSecret) continue;
    await controlPlane.deleteScriptSecret(target.accountId, token, scriptName, name);
    secretsChanged = true;
    secretWrites += 1;
    actions.push({ kind: "secret", name, action: "delete", summary: `Removed secret ${name} from ${scriptName}` });
  }
  // The Worker's address always comes from the account's workers.dev name, never the provisioner's placeholder (its noop
  // path does not know the name, and a retry after a failed first deploy has no recorded address to fall back on).
  const subdomain = controlPlane.getWorkersSubdomain ? await controlPlane.getWorkersSubdomain(target.accountId, token) : null;
  if (controlPlane.getWorkersSubdomain && subdomain === null) throw new Error(NO_WORKERS_DEV_SUBDOMAIN_MESSAGE);
  const url = subdomain ? `https://${scriptName}.${subdomain}.workers.dev` : applied.url;
  // The versions Studio itself just made (its upload, then its secret puts) are recorded, so a later read can tell them from
  // an out-of-band change: every version newer than (and including) the one uploaded, or just the newest after a secret put.
  let studioVersionIds = p.previous.studioVersionIds ?? [];
  if ((applied.rebuiltWorker || secretsChanged) && controlPlane.listScriptVersionIds) {
    const ids = (await controlPlane.listScriptVersionIds(target.accountId, token, scriptName)) ?? [];
    const uploaded = applied.rebuiltWorker ? ids.indexOf(applied.versionId) : -1;
    // Secret puts: the ids their answers returned when every one returned one. Otherwise (no id in the answer, which is not
    // checked against the live API) the newest versions, one per write, as made by Studio just now.
    const returned = putVersionIds.length > 0 && putVersionIds.every((v) => typeof v === "string") ? (putVersionIds as string[]) : null;
    const secretMade = returned ?? ids.slice(0, secretsChanged ? Math.min(ids.length, secretWrites) : 0);
    const made = uploaded >= 0 ? [...ids.slice(0, uploaded + 1), ...(returned ?? [])] : secretMade;
    studioVersionIds = [...new Set([...made, ...studioVersionIds])].slice(0, 50);
  }
  let smoke: { status: number; attempts: number } | null = null;
  // The code that runs may not work on the tables a migration just changed.
  const migrated = applied.appliedActions.some((a) => a.kind === "d1_migration" && a.action !== "unchanged");
  if (applied.rebuiltWorker || secretsChanged || migrated) smoke = await smokeCheckRealWorker(url, upload.accessKey, !p.previous.workerUrl, deployContext);
  // A rollback keeps the hashes of the secrets it did not touch (they are still bound to the Worker).
  const keptHashes = mode === "rollback" ? Object.fromEntries(Object.entries(previousHashes).filter(([name]) => !(name in upload.secrets))) : {};
  return {
    secretHashes: { ...keptHashes, ...hashes },
    studioVersionIds,
    smoke,
    result: {
      ...applied,
      url,
      previewUrl: url,
      appliedActions: actions,
      changes: actions.length,
      noChanges: actions.length === 0 && applied.noChanges,
      action: applied.action === "noop" && secretsChanged ? ("update" as const) : applied.action,
      // each secret put or delete is one write call (a secret carried by the upload is part of the upload's)
      mutatingCallCount: applied.mutatingCallCount + secretWrites,
    },
  };
}

/**
 * A real deploy that failed: the audit log records what was done before the failure (the steps and every write call), and
 * the caller gets Cloudflare's own code and message as a structured error, never a bare 500.
 */
export async function failRealDeploy(
  error: unknown,
  p: {
    db: D1Like;
    orgId: string;
    project: string;
    envName: string;
    deployId: string;
    caller: StudioCaller;
    controlPlane: CloudflareApiClient | null;
    steps: Array<{ stepName: string; action: string; resourceName: string }>;
    hideValues?: string[];
    action?: string;
  },
): Promise<never> {
  const httpCalls = (p.controlPlane as Partial<HttpCloudflareApiClient> | null)?.httpCalls ?? [];
  const hide = createRedactor((p.hideValues ?? []).filter((v) => typeof v === "string"));
  const writeCalls = httpCalls.filter(isHttpWriteCall).map((c) => ({ method: c.method, path: c.path, status: c.status }));
  const partial = { deployId: p.deployId, steps: p.steps, writeCalls };
  const message = hide(error instanceof Error ? error.message : String(error));
  let refusal: StudioDeployRefusal;
  if (error instanceof StudioDeployRefusal) refusal = new StudioDeployRefusal(error.code, error.message, error.status, { ...error.detail, partial });
  else if (message.startsWith("NO_WORKERS_DEV_SUBDOMAIN")) refusal = new StudioDeployRefusal("NO_WORKERS_DEV_SUBDOMAIN", message, 422, { partial });
  else if (error instanceof CloudflareApiError)
    refusal = new StudioDeployRefusal("CLOUDFLARE_ERROR", message, 502, {
      // Story 4.8: an upload carries secret values, so Cloudflare's own text is redacted like the message.
      cloudflare: { status: error.status, codes: error.codes, details: error.details.map(hide) },
      partial,
    });
  else if (error instanceof CloudflareNetworkError) refusal = new StudioDeployRefusal("CLOUDFLARE_UNREACHABLE", message, 502, { partial });
  else if (error instanceof CloudflareMalformedError) refusal = new StudioDeployRefusal("CLOUDFLARE_ERROR", message, 502, { partial });
  else if (error instanceof RequestGuardError) refusal = new StudioDeployRefusal(error.code, message, 403, { partial });
  else if (error instanceof StudioDeployClientConfigError) refusal = new StudioDeployRefusal(error.code, message, 500, { partial });
  else if (error instanceof UnsignedWebhooksRefusedError)
    refusal = new StudioDeployRefusal(error.code, message, error.status, { partial }); // story 14.2
  // Anything else (an error from the client's own checks, a token that cannot be decrypted, a bundler failure) is still a
  // structured answer, never a bare 500; its message has every known secret hidden.
  else refusal = new StudioDeployRefusal("DEPLOY_FAILED", message, 502, { partial });
  await recordStudioAuditLog(p.db, {
    orgId: p.orgId,
    projectId: p.project,
    actorType: p.caller.author.type,
    actorId: p.caller.author.id,
    action: p.action ?? "environment.deploy",
    status: "failed",
    targetRef: `${p.project}:${p.envName}`,
    details: { code: refusal.code, message: refusal.message, ...partial },
  }).catch((cause: unknown) => {
    // The kind of the failure only: its text could hold what was being saved.
    console.error("a failed deploy could not be logged:", p.deployId, refusal.code, cause instanceof Error ? cause.name : typeof cause);
  });
  throw refusal;
}
