// Story 14.41: a sign-in needs the organization's own OAuth client; this saves one as an owner would.
import { saveOAuthClient } from "../src/oauth-clients.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import type { StudioApiEnv } from "../src/index.ts";

export const TEST_CLIENT = { clientId: "client-of-the-tests", clientSecret: "client-secret-of-the-tests" };

export async function giveOAuthClient(env: StudioApiEnv, orgId: string, app = "slack", client = TEST_CLIENT): Promise<void> {
  await ensureStudioD1Schema(env.STUDIO_DB);
  const saved = await saveOAuthClient(env, { orgId, app, ...client, userId: "test-owner", nowIso: new Date().toISOString() });
  if (!saved) throw new Error(`no organization ${orgId} to save a client for`);
}
