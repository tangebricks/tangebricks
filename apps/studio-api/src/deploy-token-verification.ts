// Issue #218: the check of a customer's Cloudflare token that the token routes and the sandbox promotion share.
import { REQUIRED_CLOUDFLARE_PERMISSIONS, signInReport, verifyCloudflareToken } from "../../../packages/deploy/src/target.ts";
import type { CloudflareApiClient } from "../../../packages/deploy/src/target.ts";
import type { HttpCloudflareApiClient } from "../../../packages/deploy/src/http-control-plane.ts";
import { CloudflareApiError } from "../../../packages/deploy/src/provisioner/cloudflare.ts";
import { RequestGuardError } from "../../../packages/deploy/src/provisioner/cloudflare.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { CloudflareSignInError } from "./security/cloudflare-sign-in.ts";
import { looksLikeSignInStandIn } from "./security/cloudflare-stand-in.ts";
import { asFakeControlPlane, getStudioVerificationClient } from "./deploy-client.ts";
import type { StudioDeployOptions } from "./deploy-client.ts";

/**
 * Verifies a deploy token for a route. The real client asks Cloudflare and needs the account id from the request (400
 * ACCOUNT_ID_REQUIRED without one); Cloudflare being unreachable is 502, never a pass.
 */
export async function verifyDeployTokenForRoute(
  env: StudioApiEnv,
  token: string,
  accountId: string | undefined,
  deployOptions: StudioDeployOptions | undefined,
): Promise<{ ok: true; report: Awaited<ReturnType<typeof verifyCloudflareToken>> } | { ok: false; response: Response }> {
  let client: CloudflareApiClient;
  try {
    client = getStudioVerificationClient(env, deployOptions);
  } catch (error) {
    return {
      ok: false,
      response: Response.json(
        { error: { code: "DEPLOY_CLIENT_MISCONFIGURED", message: error instanceof Error ? error.message : String(error) } },
        { status: 500 },
      ),
    };
  }
  const account = accountId?.trim();
  if (!asFakeControlPlane(client) && !account) {
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "ACCOUNT_ID_REQUIRED",
            message: "accountId (your 32-character Cloudflare account id) is required: the token is verified against that account.",
          },
        },
        { status: 400 },
      ),
    };
  }
  // Story 16.6: Studio's own text for a sign-in is no token to paste: with it, one organization could use another's account.
  if (looksLikeSignInStandIn(token)) {
    const error = { code: "INVALID_CLOUDFLARE_TOKEN", message: "This is not a Cloudflare API token" };
    return { ok: false, response: Response.json({ error }, { status: 422 }) };
  }
  try {
    return { ok: true, report: await verifyCloudflareToken(token, account || undefined, { client }) };
  } catch (error) {
    return { ok: false, response: notVerified(error) };
  }
}

/** Why Cloudflare's word on a token could not be had: a request that was not sent, or no usable answer. */
function notVerified(error: unknown): Response {
  if (error instanceof RequestGuardError) return Response.json({ error: { code: error.code, message: error.message } }, { status: 403 });
  return Response.json(
    {
      error: {
        code: "CLOUDFLARE_UNREACHABLE",
        message: `Could not verify the token with Cloudflare: ${error instanceof Error ? error.message : String(error)}`,
      },
    },
    { status: 502 },
  );
}

/**
 * Story 16.6: the same check for a Cloudflare sign-in (its stand-in). Cloudflare's token check knows API tokens only, so
 * this one goes by the rights Cloudflare granted, and by a harmless read with each: the person's own role in the account may
 * allow less than they granted.
 */
export async function verifySignInForRoute(
  env: StudioApiEnv,
  standIn: string,
  account: { id: string; name: string; rights: readonly string[] },
  deployOptions: StudioDeployOptions | undefined,
): Promise<{ ok: true; report: Awaited<ReturnType<typeof verifyCloudflareToken>> } | { ok: false; response: Response }> {
  try {
    const client = getStudioVerificationClient(env, deployOptions);
    const refused = new Set<string>();
    if (!asFakeControlPlane(client)) {
      const rest = (client as HttpCloudflareApiClient).restClient(account.id, standIn);
      const reads: Record<(typeof REQUIRED_CLOUDFLARE_PERMISSIONS)[number], () => Promise<unknown>> = {
        "Account Settings: Read": () => rest.getAccount(),
        "Workers Scripts: Edit": () => rest.listScripts(),
        "D1: Edit": () => rest.listDatabases(),
        "Queues: Edit": () => rest.listQueues(),
      };
      for (const right of REQUIRED_CLOUDFLARE_PERMISSIONS) {
        if (!account.rights.includes(right)) continue;
        try {
          await reads[right]();
        } catch (error) {
          const notAllowed = error instanceof CloudflareApiError ? [400, 401, 403, 404].includes(error.status) : false;
          if (!notAllowed && !(error instanceof CloudflareSignInError && error.accountRefused)) throw error;
          refused.add(right);
        }
      }
    }
    return {
      ok: true,
      report: signInReport(
        account,
        REQUIRED_CLOUDFLARE_PERMISSIONS.filter((right) => !account.rights.includes(right) || refused.has(right)),
      ),
    };
  } catch (error) {
    return { ok: false, response: notVerified(error) };
  }
}
