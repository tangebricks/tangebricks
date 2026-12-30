// Story 14.15: through Studio's routes, a key bound to a step ends with it, and comes back with an undo or a revert.
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";

const TEST_ENV: StudioApiEnv = { ...(env as unknown as StudioApiEnv), BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };
type Json = Record<string, any>;
let w: { project: string; orgId: string; token: string };

async function call(path: string, body?: unknown, as: Partial<typeof w> = w): Promise<Json> {
  const headers = new Headers({ "content-type": "application/json" });
  if (as.token) headers.set("authorization", `Bearer ${as.token}`);
  if (as.orgId) headers.set("x-org-id", as.orgId);
  const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
  const res = await app.fetch(new Request(`https://example.test${path}`, init), TEST_ENV);
  const text = await res.text();
  expect(res.status, text).toBeLessThan(300);
  return JSON.parse(text) as Json;
}
const ops = (...list: Json[]) => call(`/api/projects/${w.project}/ops`, { ops: list.map((op) => ({ opId: crypto.randomUUID(), ...op })) });
const keys = async () => ((await call(`/api/projects/${w.project}`)).state.secretRefs as Json[]).map((s) => `${s.targetId}:${s.ref}`);
const revert = (targetRevision: number) => call(`/api/projects/${w.project}/revert`, { targetRevision });

const step = { id: "n_call", type: "core.http_request", label: "Call", data: { url: "https://example.com" } };
const add = { type: "add_node", workflowId: "wf_a", node: step };
const remove = { type: "remove_node", workflowId: "wf_a", nodeId: "n_call" };
const bind = { type: "bind_secret_ref", targetKind: "connection", targetId: "n_call", secretName: "AUTHORIZATION_BEARER", ref: "sec_key" };

beforeEach(async () => {
  await ensureStudioD1Schema(TEST_ENV.STUDIO_DB as D1Like);
  const name = `sk-${crypto.randomUUID().slice(0, 8)}`;
  const { token } = await call("/api/auth/signup", { email: `${name}@example.com`, password: "OwnerPassword123!", displayName: "Owner" }, {});
  const orgId = (await call("/api/orgs", { name: "Keys", slug: name }, { token })).id as string;
  w = { project: name, orgId, token };
  await call(`/api/orgs/${orgId}/projects`, { project: name });
  const nodes = [{ id: "n_start", type: "trigger.manual", data: {} }, step];
  const edges = [{ id: "e1", source: "n_start", target: "n_call" }];
  await ops({ type: "add_workflow", workflow: { id: "wf_a", name: "A", trigger: "manual", nodes, edges } }, bind);
});

it("a step added with the id of a removed one gets no key, and a revert gives the first one back with it", async () => {
  const { revision } = await call(`/api/projects/${w.project}`);
  expect(await keys()).toEqual(["n_call:sec_key"]);
  await ops(remove);
  expect(await keys()).toEqual([]);
  await ops({ ...add, node: { ...step, data: { url: "https://other.example" } } });
  expect(await keys()).toEqual([]);
  await revert(revision);
  expect(await keys()).toEqual(["n_call:sec_key"]);
  // Every revision still replays to what it was.
  const history = await call(`/api/projects/${w.project}/revisions`);
  expect(history.revisions[0].summary).toContain(`Revert to revision ${revision}`);
});

it("a key left by a removal from before this rule goes to no new step, but back to the step an undo puts back", async () => {
  await ops(remove);
  // As it was left then: bound, with no step.
  await ops(bind);
  expect(await keys()).toEqual(["n_call:sec_key"]);
  const { revision } = await call(`/api/projects/${w.project}`);
  await ops({ ...add, node: { ...step, type: "core.noop", data: {} } });
  expect(await keys()).toEqual([]);
  await revert(revision);
  expect(await keys()).toEqual(["n_call:sec_key"]);
  await ops(add);
  expect(await keys()).toEqual(["n_call:sec_key"]);
});

it("a key chosen before its step was added is the step's", async () => {
  await ops({ ...bind, targetId: "n_later", ref: "sec_later" });
  await ops({ ...add, node: { ...step, id: "n_later" } });
  expect(await keys()).toContain("n_later:sec_later");
});
