// Story 14.15: Studio's MCP endpoint answers as the protocol says, runs only what has an id, and logs every write.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { before } from "./before-statement.ts";
import { appWithPlaceholderExecutors as studioApp } from "./placeholder-executors.ts";
import { TEST_ENV, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());
afterEach(() => vi.restoreAllMocks());

type Project = Awaited<ReturnType<typeof startProject>>;
const real = { STUDIO_DB: TEST_ENV.STUDIO_DB, BLUEPRINT_DO: TEST_ENV.BLUEPRINT_DO };
afterEach(() => void Object.assign(TEST_ENV, real));

const agentOf = async (p: Project, scopes = ["read", "edit"]) =>
  (await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { clientName: "agent", projectId: p.project, scopes })).token as string;
const send = async (token: string, message: unknown) => {
  const res = await studioApp.fetch(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(message),
    }),
    TEST_ENV,
  );
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // no body, or not JSON
  }
  return { status: res.status, text, body };
};
const define = (p: Project, name: string) => ({
  jsonrpc: "2.0",
  method: "tools/call",
  params: {
    name: "define_entity",
    arguments: { project: p.project, entities: [{ name, workspaceScoped: true, fields: [{ name: "title", type: "text", required: false }] }] },
  },
});
const revision = async (p: Project) => (await p.ok(`/api/projects/${p.project}/environments`)).currentRevision as number;
const logged = async (p: Project) =>
  (
    await studioDb
      .prepare("SELECT action, status, details_json FROM studio_audit_logs WHERE project_id = ? AND action LIKE 'mcp.%' ORDER BY rowid")
      .bind(p.project)
      .all<{ action: string; status: string; details_json: string }>()
  ).results!.map((r) => ({ action: r.action, status: r.status, details: JSON.parse(r.details_json) }));

describe("a message without an id", () => {
  it("that calls a tool is refused and nothing runs", async () => {
    const p = await startProject("mcp-no-id");
    const agent = await agentOf(p);
    const was = await revision(p);
    for (const extra of [{}, { id: null }, { id: {} }]) {
      const answer = await send(agent, { ...define(p, "tasks"), ...extra });
      expect(answer.status, answer.text).toBe(400);
      expect(answer.body.error.code).toBe(-32600);
      expect(answer.body).not.toHaveProperty("id");
    }
    expect(await revision(p)).toBe(was);
    expect(await logged(p)).toEqual([]);
    expect((await send(agent, { ...define(p, "tasks"), id: 0 })).body.id).toBe(0);
    expect(await revision(p)).toBe(was + 1);
  });

  it("that is a notification or an answer is accepted without one; a list or a bare word is refused", async () => {
    const p = await startProject("mcp-notes");
    const agent = await agentOf(p);
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 4, result: {} },
    ]) {
      const answer = await send(agent, message);
      expect([answer.status, answer.text]).toEqual([202, ""]);
    }
    for (const message of [[{ ...define(p, "tasks"), id: 1 }], "ping", 5]) expect((await send(agent, message)).status).toBe(400);
  });
});

it("a refusal has an integer code, and Studio's own code beside it", async () => {
  const p = await startProject("mcp-codes");
  const reader = await agentOf(p, ["read"]);
  const other = await startProject("mcp-codes-other");
  const answers = [
    await send(reader, { ...define(p, "tasks"), id: 1 }),
    await send(reader, { ...define(other, "tasks"), id: 2 }),
    await send(reader, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_history", arguments: { project: other.project } } }),
  ];
  for (const { status, body } of answers) {
    expect(status).toBe(403);
    expect(Number.isInteger(body.error.code)).toBe(true);
    expect(body.error.data.code).toMatch(/^[A-Z_]+$/);
    expect(body.error.data.message).toBe(body.error.message);
  }
});

it("a write whose tool throws is in the log, without the error's words", async () => {
  const p = await startProject("mcp-throws");
  const agent = await agentOf(p);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const stub = { fetch: () => Promise.reject(new Error("private-detail-of-the-failure")) };
  TEST_ENV.BLUEPRINT_DO = new Proxy(real.BLUEPRINT_DO, { get: (t, k) => (k === "get" || k === "getByName" ? () => stub : (t as any)[k].bind(t)) });
  const answer = await send(agent, { ...define(p, "tasks"), id: 1 });
  expect(answer.status).toBe(500);
  expect(answer.body).toMatchObject({ id: 1, error: { code: -32603, data: { code: "TOOL_FAILED" } } });
  expect(answer.body.error.data).not.toHaveProperty("notRecorded");
  expect(answer.text).not.toContain("private-detail");
  const [row, ...more] = await logged(p);
  expect(more).toEqual([]);
  expect(row).toMatchObject({ action: "mcp.define_entity", status: "failed", details: { isError: true, code: "TOOL_FAILED" } });
  expect(JSON.stringify(row)).not.toContain("private-detail");
});

it("a write that throws or is refused says when it could not be logged", async () => {
  const p = await startProject("mcp-throws-unlogged");
  const [agent, reader] = [await agentOf(p), await agentOf(p, ["read"])];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  TEST_ENV.STUDIO_DB = before(/INSERT INTO studio_audit_logs/, () => Promise.reject(new Error("the log is full"))).STUDIO_DB;
  const refused = await send(reader, { ...define(p, "tasks"), id: 1 });
  TEST_ENV.STUDIO_DB = before(/INSERT INTO studio_audit_logs/, () => Promise.reject(new Error("the log is full"))).STUDIO_DB;
  const stub = { fetch: () => Promise.reject(new Error("private-detail-of-the-failure")) };
  TEST_ENV.BLUEPRINT_DO = new Proxy(real.BLUEPRINT_DO, { get: (t, k) => (k === "get" || k === "getByName" ? () => stub : (t as any)[k].bind(t)) });
  const threw = await send(agent, { ...define(p, "tasks"), id: 2 });
  expect([refused.status, threw.status]).toEqual([403, 500]);
  for (const { body } of [refused, threw]) expect(body.error.data.notRecorded).toBe(true);
});

it("a write that could not be logged says so after its own answer", async () => {
  const p = await startProject("mcp-unlogged");
  const agent = await agentOf(p);
  const was = await revision(p);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  TEST_ENV.STUDIO_DB = before(/INSERT INTO studio_audit_logs/, () => Promise.reject(new Error("the log is full"))).STUDIO_DB;
  const answer = await send(agent, { ...define(p, "tasks"), id: 1 });
  Object.assign(TEST_ENV, real);
  expect(answer.status, answer.text).toBe(200);
  expect(answer.body.result.isError).toBeUndefined();
  expect(answer.body.result.content).toHaveLength(2);
  expect(() => JSON.parse(answer.body.result.content[0].text)).not.toThrow();
  expect(answer.body.result.content[1].text).toMatch(/could not write it to its activity log/);
  expect(await revision(p)).toBe(was + 1);
  const next = await send(agent, { ...define(p, "others"), id: 2 });
  expect(next.body.result.content).toHaveLength(1);
});
