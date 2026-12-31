// Story 14.15: a project that goes to a second Cloudflare account and back. Both accounts are fakes with a database of their own.
import { beforeEach, expect, it } from "vitest";
import { getStudioFakeControlPlane, resetStudioDeployTestState } from "../src/index.ts";
import { sealDeployToken, upsertProjectDeployEnvironments } from "../src/security/token-vault.ts";
import { TEST_ENV, notes, startProject, studioDb } from "./promotion-harness.ts";

const SECOND = "0f0e0d0c0b0a09080706050403020100";
beforeEach(() => resetStudioDeployTestState());

it("each plan lists what the account lacks, and an agent's approved move to an account that has the app goes through", async () => {
  const p = await startProject("two-accounts");
  const first = (await p.plan("preview")).body.target.accountId as string;
  const pending = async () => (await p.plan("preview")).body.d1.pendingMigrations as string[];
  const all = await pending();
  expect(all.length).toBeGreaterThan(5);
  expect((await p.ship("preview")).status).toBe(200);
  expect(await pending()).toEqual([]);

  const plaintextToken = "cf_valid_token_of_the_second_account_01";
  const token = await sealDeployToken(
    studioDb,
    { orgId: p.orgId, accountId: SECOND, accountName: "Second", plaintextToken, scopes: [], createdBy: "u" },
    TEST_ENV,
  );
  const connect = { orgId: p.orgId, projectIds: [p.project], accountId: SECOND, accountName: "Second", tokenRef: token.tokenRef };
  await upsertProjectDeployEnvironments(studioDb, connect);
  expect(await pending()).toEqual(all);
  const shipped = await p.ship("preview");
  expect(shipped.status, JSON.stringify(shipped.body.error)).toBe(200);
  const there = getStudioFakeControlPlane(SECOND, TEST_ENV).inspectDatabase(SECOND, `px-${p.project}-preview-db`)!;
  expect(there.appliedMigrations.map((m) => m.name)).toEqual(all);
  expect(await pending()).toEqual([]);

  // Back to the first account, by an agent with the token in its request, and with one more entity.
  await p.edit({ type: "add_entity", entity: { ...notes("a"), name: "tasks" } });
  await p.ok(`/api/projects/${p.project}/sandbox/deploy`, {});
  const scopes = ["read", "edit", "deploy", "connect"];
  const agent = (await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { projectId: p.project, scopes, clientName: "Agent" })).token as string;
  const url = `/api/projects/${p.project}/sandbox/promote-to-byoc`;
  const body = { token: "cf_valid_token_of_the_first_account_002", accountId: first };
  const asked = await p.call(url, body, agent);
  const approvalId = asked.body.error?.approvalId as string;
  expect(approvalId, JSON.stringify(asked.body)).toBeTruthy();
  const { approvals } = await p.ok(`/api/projects/${p.project}/approvals`);
  const names = approvals[0].summary.migrations.map((m: { name: string }) => m.name);
  expect(names).toEqual([expect.stringContaining("entity__tasks.sql")]);
  await p.ok(`/api/projects/${p.project}/approvals/${approvalId}/approve`, {});
  const moved = await p.call(url, { ...body, approvalId }, agent);
  expect(moved.status, JSON.stringify(moved.body).slice(0, 600)).toBe(200);
});
