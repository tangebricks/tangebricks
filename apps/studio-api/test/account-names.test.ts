// Story 14.15: the name of a Cloudflare account, which is often its owner's address, and a token's last characters are for the
// organization's owners and admins. Everybody else, and an agent, gets the same answers with a neutral name.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { requireApproval } from "../src/approvals.ts";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import {
  markDeployTokenVerificationStatus,
  recordOnboardingFunnelEvent,
  sealDeployToken,
  upsertProjectDeployEnvironments,
} from "../src/security/token-vault.ts";
import { joinOrgDirectly } from "./org-member.ts";

const studio: StudioApiEnv = { ...(env as unknown as StudioApiEnv), BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };
const db = studio.STUDIO_DB as D1Like;
const unique = crypto.randomUUID().slice(0, 8);
const project = `names-${unique}`;
const ACCOUNT = "ab12cd34".repeat(4);
const NAME = `cloud-${unique}@example.com's Account`;
const LAST4 = "Zq7X";
const NEUTRAL = "Account ab12cd";
const DEPLOY_SCOPES = ["Workers Scripts: Edit", "D1: Edit", "Queues: Edit", "Account Settings: Read"];
const callers: Record<string, string> = {};
let [orgId, tokenRef] = ["", ""];

async function call(method: string, path: string, who?: string, body?: unknown) {
  const headers = new Headers({ "content-type": "application/json", "cf-connecting-ip": `198.51.100.${Math.floor(Math.random() * 250) + 1}` });
  if (who) headers.set("authorization", `Bearer ${callers[who]}`);
  const res = await app.fetch(new Request(`https://example.test${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), studio);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

beforeAll(async () => {
  for (const role of ["owner", "admin", "builder", "viewer"]) {
    const made = await call("POST", "/api/auth/signup", undefined, {
      email: `${role}-${unique}@names.test`,
      password: "MemberPassword123!",
      displayName: role,
    });
    expect(made.status, made.text).toBe(201);
    callers[role] = made.body.token;
    if (role === "owner") {
      orgId = (await call("POST", "/api/orgs", "owner", { name: "Names", slug: `names-${unique}` })).body.id;
      expect((await call("POST", `/api/orgs/${orgId}/projects`, "owner", { project })).status).toBe(201);
    } else await joinOrgDirectly(db, orgId, made.body.user.id, role);
  }
  callers.agent = (
    await call("POST", `/api/orgs/${orgId}/mcp-tokens`, "owner", { projectId: project, scopes: ["read", "edit", "deploy"], clientName: "Agent" })
  ).body.token;
  const saved = await sealDeployToken(
    db,
    {
      orgId,
      accountId: ACCOUNT,
      accountName: NAME,
      plaintextToken: `cf_token_that_works_${LAST4}`,
      scopes: DEPLOY_SCOPES,
      createdBy: "somebody",
      lastVerifiedAt: new Date().toISOString(),
    },
    studio,
  );
  tokenRef = saved.tokenRef;
  await markDeployTokenVerificationStatus(db, tokenRef, "active", undefined, { ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] });
  await upsertProjectDeployEnvironments(db, { orgId, projectIds: [project], accountId: ACCOUNT, accountName: NAME, tokenRef });
  await recordOnboardingFunnelEvent(db, {
    orgId,
    actorId: "somebody",
    step: "verification_succeeded",
    metadata: { tokenRef, accountName: NAME, tokenLast4: LAST4 },
  });
  const agent = {
    kind: "mcp_token",
    tokenId: "mcp_1",
    userId: "somebody",
    clientName: "Agent",
    scopes: ["deploy"],
    orgId,
    author: { type: "agent", id: "mcp_1" },
  };
  const summary = { accountId: ACCOUNT, accountName: NAME, planAction: "create" };
  const binding = { orgId, projectId: project, action: "deploy" as const, env: "production", blueprintRev: 1, planFingerprint: "fp", summary };
  await requireApproval(db, agent as never, binding, undefined);
});

/** Every answer that names an account, and whether it also has the token's last characters. */
const reads = (): Array<[method: string, path: string, last4: boolean, body?: unknown]> => [
  ["GET", `/api/orgs/${orgId}/cloudflare-tokens`, true],
  ["GET", `/api/orgs/${orgId}/environments`, true],
  ["GET", `/api/orgs/${orgId}/cloudflare-tokens/funnel-events`, true],
  ["GET", `/api/orgs/${orgId}/onboarding-events`, true],
  ["GET", `/api/projects/${project}/environments`, true],
  ["GET", `/api/projects/${project}/approvals`, false],
  ["POST", `/api/projects/${project}/environments/preview/check-drift`, false, {}],
  ["POST", `/api/projects/${project}/environments/preview/plan`, false, {}],
  ["POST", `/api/orgs/${orgId}/cloudflare-tokens/${tokenRef}/recheck`, true, {}],
];

describe("the name of a Cloudflare account and a token's last characters", () => {
  it("are shown to owners and admins", async () => {
    for (const who of ["owner", "admin"])
      for (const [method, path, last4, body] of reads()) {
        const res = await call(method, path, who, body);
        expect(res.status, `${who} ${path} ${res.text.slice(0, 300)}`).toBe(200);
        expect(res.text, `${who} ${path}`).toContain(NAME);
        if (last4) expect(res.text, `${who} ${path}`).toContain(LAST4);
      }
  });

  it("are not shown to other members or to an agent, who can still tell two accounts apart", async () => {
    let answered = 0;
    for (const who of ["builder", "viewer", "agent"])
      for (const [method, path, , body] of reads()) {
        const res = await call(method, path, who, body);
        expect([200, 403], `${who} ${path}`).toContain(res.status);
        expect(res.text, `${who} ${path}`).not.toContain(`cloud-${unique}`);
        expect(res.text, `${who} ${path}`).not.toContain(LAST4);
        // What Cloudflare itself calls the account when it is asked again (the fake's name).
        expect(res.text, `${who} ${path}`).not.toContain("Acme");
        if (res.status !== 200) continue;
        answered += 1;
        if (!path.endsWith("-events")) expect(res.text, `${who} ${path}`).toContain(NEUTRAL);
      }
    // A viewer plans and re-checks nothing, and an agent is refused on the organization's own routes.
    expect(answered).toBe(9 + 7 + 4);
    const [token] = (await call("GET", `/api/orgs/${orgId}/cloudflare-tokens`, "viewer")).body.tokens;
    expect(token).toMatchObject({ tokenRef, accountId: ACCOUNT, accountName: NEUTRAL, tokenLast4: "", status: "active" });
  });
});
