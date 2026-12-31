// Story 14.15: a deploy, promotion, rollback or move names its Cloudflare account to owners and admins only, whether it works or
// not. Everybody else who may deploy, and an agent, gets the same answer with a neutral name.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getStudioFakeControlPlane, resetStudioDeployTestState } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { before } from "./before-statement.ts";
import { joinOrgDirectly } from "./org-member.ts";
import { appWithPlaceholderExecutors as app } from "./placeholder-executors.ts";
import { TEST_ENV, startProject, studioDb } from "./promotion-harness.ts";

const NAME = "cloud-owner@example.com's Account";
const RECORD = /UPDATE project_environments\s+SET deployed_rev/;
const STATE_ONLY = /UPDATE project_environments\s+SET deployed_state_json/;
const DROPS = [{ name: "9900_drop.sql", sql: "DROP TABLE IF EXISTS unused_things;" }];
const CONFIRMED = { confirmDestructive: true, confirmedMigrationNames: ["9900_drop.sql"] };
type Who = "owner" | "builder" | "agent";
type World = Awaited<ReturnType<typeof world>>;

async function world() {
  const p = await startProject("named");
  const send = async (path: string, token: string, body?: unknown, env: StudioApiEnv = TEST_ENV) => {
    const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const init = { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    const res = await app.fetch(new Request(`https://example.test${path}`, init), env);
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
  };
  const password = "MemberPassword123!";
  const builder = await send("/api/auth/signup", "", { email: `b-${p.project}@example.com`, password, displayName: "B" });
  await joinOrgDirectly(studioDb, p.orgId, builder.body.user.id, "builder");
  const scopes = ["read", "edit", "deploy", "connect"];
  const agent = (await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { projectId: p.project, scopes, clientName: "Agent" })).token as string;
  const owner = (await send("/api/auth/login", "", { email: `${p.project}@example.com`, password: "OwnerPassword123!" })).body.token as string;
  const tokens: Record<Who, string> = { owner, builder: builder.body.token, agent };
  for (const table of ["project_environments", "deploy_tokens"])
    await studioDb.prepare(`UPDATE ${table} SET account_name = ? WHERE org_id = ?`).bind(NAME, p.orgId).run();
  const { account_id: accountId } = (await studioDb
    .prepare("SELECT account_id FROM project_environments WHERE project_id = ?")
    .bind(p.project)
    .first<{ account_id: string }>())!;
  const path = `/api/projects/${p.project}`;
  /** The request as this caller, after the owner's approval if it is an agent's. */
  const as = async (who: Who, what: string, body: object = {}, env?: StudioApiEnv) => {
    const url = `${path}/${what}`;
    if (who !== "agent") return send(url, tokens[who], body, env);
    const asked = await send(url, agent, body);
    const approvalId = asked.body.error?.approvalId as string;
    expect(approvalId, asked.text).toBeTruthy();
    expect(asked.text).not.toContain("cloud-owner");
    expect((await send(`${path}/approvals/${approvalId}/approve`, owner, {})).status).toBe(200);
    return send(url, agent, { ...body, approvalId }, env);
  };
  const first = await as("owner", "environments/preview/deploy");
  expect(first.status, first.text).toBe(200);
  return { p, as, accountId, first: first.body.deployId as string, get: (what: string, who: Who) => send(`${path}/${what}`, tokens[who]) };
}

const at = (match: RegExp, then: () => Promise<unknown>, skip = 0, after = false): StudioApiEnv => ({
  ...TEST_ENV,
  STUDIO_DB: before(match, then, skip, after).STUDIO_DB,
});
const broken = async () => {
  throw new Error("D1_ERROR: made up");
};
const sandbox = (w: World) => w.p.ok(`/api/projects/${w.p.project}/sandbox/deploy`, {});
const move = "sandbox/promote-to-byoc";

/** Each request whose answer names the account, and the code it ends with (undefined: it works). */
const requests: Array<[what: string, code: string | undefined, run: (w: World, who: Who) => ReturnType<World["as"]>]> = [
  ["a deploy", undefined, (w, who) => w.as(who, "environments/preview/deploy")],
  ["a promotion", undefined, (w, who) => w.as(who, "environments/production/promote")],
  ["a rollback", undefined, (w, who) => w.as(who, "environments/preview/rollback", { targetDeploymentId: w.first })],
  [
    "a move of Preview and Production",
    undefined,
    async (w, who) => {
      await sandbox(w);
      return w.as(who, move, { deployProduction: true });
    },
  ],
  ["a deploy that can't be recorded", "DEPLOYMENT_SAVE_FAILED", (w, who) => w.as(who, "environments/preview/deploy", {}, at(RECORD, broken))],
  [
    "a rollback that can't be recorded",
    "DEPLOYMENT_SAVE_FAILED",
    (w, who) => w.as(who, "environments/preview/rollback", { targetDeploymentId: w.first }, at(RECORD, broken)),
  ],
  [
    "a move that stops at Production",
    "MOVE_STOPPED_AT_PRODUCTION",
    async (w, who) => {
      await sandbox(w);
      return w.as(who, move, { deployProduction: true }, at(RECORD, broken, 1));
    },
  ],
  [
    "a rollback whose data can't be restored",
    "DATA_RESTORE_FAILED",
    async (w, who) => {
      expect((await w.as("owner", "environments/preview/deploy", { migrations: DROPS, ...CONFIRMED })).status).toBe(200);
      vi.spyOn(getStudioFakeControlPlane(w.accountId, TEST_ENV), "restoreD1").mockRejectedValue(new Error("time travel unavailable"));
      const body = { targetDeploymentId: w.first, restoreData: true, confirmDataLoss: "preview" };
      return w.as(who, "environments/preview/rollback", body, at(STATE_ONLY, broken));
    },
  ],
];

describe("the name of the Cloudflare account in the answer to", { timeout: 60_000 }, () => {
  beforeEach(() => resetStudioDeployTestState());
  afterEach(() => vi.restoreAllMocks());

  it.each(requests)("%s", async (_what, code, run) => {
    for (const who of ["owner", "builder", "agent"] as const) {
      const w = await world();
      const res = await run(w, who);
      expect(res.body.error?.code, res.text.slice(0, 600)).toBe(code);
      expect(res.text).toContain(w.accountId);
      const neutral = `Account ${w.accountId.slice(0, 6)}`;
      expect(res.text.includes("cloud-owner"), `${who}: ${res.text.slice(0, 1500)}`).toBe(who === "owner");
      expect(res.text.includes(neutral), who).toBe(who !== "owner");
      vi.restoreAllMocks();
    }
  });
});

it("a move with a token that lacks a right names the account the same way", { timeout: 60_000 }, async () => {
  const w = await world();
  await sandbox(w);
  for (const who of ["owner", "builder"] as const) {
    const res = await w.as(who, move, { token: "cf_missing_d1_token_0123456789", accountId: w.accountId });
    expect(res.status, res.text).toBe(422);
    expect(res.body.verification.accountId).toBeTruthy();
    // The name that the fake Cloudflare gives.
    expect(res.text.includes("Acme"), res.text).toBe(who === "owner");
  }
});

describe("what is read afterwards", () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
    await w.as("builder", "environments/preview/deploy", {}, at(RECORD, broken));
  });

  it.each(["environments/preview/deployments", "environments", "audit-log"])("%s names no account to a builder or an agent", async (what) => {
    for (const who of ["builder", "agent"] as const) {
      const res = await w.get(what, who);
      expect(res.status, res.text).toBe(200);
      expect(res.text).not.toContain("cloud-owner");
    }
  });
});
