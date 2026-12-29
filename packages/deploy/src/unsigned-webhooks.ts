// Story 14.2 (#151): the webhook gateway accepts unsigned webhooks while PX_WEBHOOK_ALLOW_UNSIGNED is "dev". A deploy in
// public mode serves /api without the access key, so with that flag anyone on the internet could post a webhook. The flag
// is refused on every public deploy, whatever its environment, and on production always; local dev and keyed deploys keep
// it. Pure: no file system, no network.
import { resolvePublicMode } from "./public-mode.ts";

export const UNSIGNED_WEBHOOKS_FLAG = "PX_WEBHOOK_ALLOW_UNSIGNED";

export type UnsignedWebhooksCode = "DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION" | "DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY";
export interface UnsignedWebhooksBlocker {
  code: UnsignedWebhooksCode;
  message: string;
  remediation: string;
}

type Named = Readonly<Record<string, unknown>>;

/** Every place a deploy's input can carry the flag. */
export interface UnsignedWebhooksInput {
  identity?: string;
  blueprintIdentity?: string;
  bundle?: { identity?: string };
  vars?: Named;
  envVars?: Named;
  bindings?: unknown;
  env?: unknown;
  secrets?: Named;
  uploadSecrets?: Named;
  workerBindings?: ReadonlyArray<Named>;
  [UNSIGNED_WEBHOOKS_FLAG]?: unknown;
}

const holdsFlag = (values: unknown): boolean => typeof values === "object" && values !== null && (values as Named)[UNSIGNED_WEBHOOKS_FLAG] === "dev";

/**
 * Why a deploy is refused for the flag, or null. An unknown identity counts as public. `boundSecretNames` are secrets whose
 * values cannot be read here (sealed, or already on the Worker): one named like the flag is refused by its name.
 */
export function unsignedWebhooksBlocker(
  envName: string | undefined,
  input: UnsignedWebhooksInput,
  boundSecretNames: Iterable<string> = [],
): UnsignedWebhooksBlocker | null {
  const byName = [...boundSecretNames].includes(UNSIGNED_WEBHOOKS_FLAG);
  const byValue =
    [input, input.vars, input.envVars, input.bindings, input.env, input.secrets, input.uploadSecrets].some(holdsFlag) ||
    (input.workerBindings ?? []).some((b) => b.name === UNSIGNED_WEBHOOKS_FLAG && (b.text === "dev" || b.json === "dev"));
  if (!byName && !byValue) return null;

  const found = byValue ? `${UNSIGNED_WEBHOOKS_FLAG}="dev"` : `a secret named ${UNSIGNED_WEBHOOKS_FLAG}, whose value cannot be checked`;
  if (envName === "production")
    return {
      code: "DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION",
      message: `Production deployments cannot allow unsigned webhooks (${found}). Unsigned ingress is only permitted in development environments.`,
      remediation: `Remove ${UNSIGNED_WEBHOOKS_FLAG} before deploying to production.`,
    };
  const identity = input.blueprintIdentity ?? input.identity ?? input.bundle?.identity;
  if (identity !== undefined && !resolvePublicMode(identity, undefined, false)) return null;
  return {
    code: "DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY",
    message: `A public deployment cannot allow unsigned webhooks (${found}): it serves /api without the access key, so anyone could post one.`,
    remediation: `Remove ${UNSIGNED_WEBHOOKS_FLAG} from this deployment. Use it only for local development or a deployment behind the access key.`,
  };
}

/** Thrown before a deploy writes anything. Studio answers it as JSON with its status. */
export class UnsignedWebhooksRefusedError extends Error {
  readonly code: UnsignedWebhooksCode;
  readonly status = 422;
  constructor(blocker: UnsignedWebhooksBlocker) {
    super(`${blocker.message} ${blocker.remediation}`);
    this.name = "UnsignedWebhooksRefusedError";
    this.code = blocker.code;
  }
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: this.status });
  }
}

interface SecretStore {
  deleteScriptSecret?(accountId: string, token: string, scriptName: string, secretName: string): Promise<void>;
}

/**
 * Cloudflare keeps a Worker's secrets across uploads, so one named like the flag, bound while the Worker was keyed (or by
 * hand), would go public with the next build. It is deleted before a public upload. Returns whether it was: the Worker's
 * newest version is then the deletion's, so the caller uploads even an unchanged build.
 */
export async function dropHeldUnsignedWebhooksFlag(
  store: SecretStore,
  where: { accountId: string; token: string; scriptName: string; envName: string },
  input: UnsignedWebhooksInput,
  heldSecrets: readonly string[],
): Promise<boolean> {
  const blocker = unsignedWebhooksBlocker(where.envName, input, heldSecrets);
  if (!blocker) return false;
  if (!store.deleteScriptSecret) throw new UnsignedWebhooksRefusedError(blocker);
  await store.deleteScriptSecret(where.accountId, where.token, where.scriptName, UNSIGNED_WEBHOOKS_FLAG);
  return true;
}

/** The same rule where the deploy is carried out, on the values it would upload (a plan may never have been asked for). */
export function assertNoPublicUnsignedWebhooks(envName: string | undefined, input: UnsignedWebhooksInput): void {
  const blocker = unsignedWebhooksBlocker(envName, input);
  if (blocker) throw new UnsignedWebhooksRefusedError(blocker);
}
