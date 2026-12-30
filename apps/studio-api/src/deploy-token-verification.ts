// Issue #218: the check of a customer's Cloudflare token that the token routes and the sandbox promotion share.
import { verifyCloudflareToken } from "../../../packages/deploy/src/target.ts";
import type { CloudflareApiClient } from "../../../packages/deploy/src/target.ts";
import { RequestGuardError } from "../../../packages/deploy/src/provisioner/cloudflare.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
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
  try {
    return { ok: true, report: await verifyCloudflareToken(token, account || undefined, { client }) };
  } catch (error) {
    if (error instanceof RequestGuardError) {
      return { ok: false, response: Response.json({ error: { code: "GUARD_REFUSED", message: error.message } }, { status: 403 }) };
    }
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "CLOUDFLARE_UNREACHABLE",
            message: `Could not verify the token with Cloudflare: ${error instanceof Error ? error.message : String(error)}`,
          },
        },
        { status: 502 },
      ),
    };
  }
}
