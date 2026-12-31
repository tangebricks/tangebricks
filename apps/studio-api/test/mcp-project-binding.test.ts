// Story 4.15: an agent connected with a project-bound Studio MCP token never has to guess its project. For a token
// caller, initialize names the project, tools/list advertises `project` as optional, and a refusal for another project
// names the token's own project only. A signed-in person (a session caller) sees `project` required, as before, and a
// read call without it is still refused.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { toolDescriptions } from "@tangebricks/mcp-server";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { signInTestHuman } from "./human-session.ts";
import { ensureTestProjectToken } from "./project-token.ts";

const studioEnv = env as unknown as StudioApiEnv;
const BOUND = "bound-4-15";
const OTHER = "other-4-15";

let rpcId = 1;
async function rpc(headers: Record<string, string>, method: string, params: Record<string, unknown> = {}) {
  const res = await app.request(
    "/api/mcp",
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    },
    studioEnv,
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

type ListedTool = { name: string; inputSchema: { required?: string[]; properties?: Record<string, { description?: string }> } };
const withProject = (tools: ListedTool[]) => tools.filter((t) => t.inputSchema.properties && "project" in t.inputSchema.properties);

describe("a token caller is told its project (story 4.15)", () => {
  it("initialize carries instructions naming the bound project", async () => {
    const { headers } = await ensureTestProjectToken(studioEnv, BOUND);
    const reply = await rpc(headers, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(reply.status).toBe(200);
    expect(typeof reply.body.result.instructions).toBe("string");
    expect(reply.body.result.instructions).toContain(`"${BOUND}"`);
    expect(reply.body.result.serverInfo).toBeDefined();
  });

  it("tools/list advertises project as optional, defaulting to this connection's project", async () => {
    const { headers } = await ensureTestProjectToken(studioEnv, BOUND);
    const tools = (await rpc(headers, "tools/list")).body.result.tools as ListedTool[];
    const projectTools = withProject(tools);
    expect(projectTools.length).toBeGreaterThan(10);
    for (const tool of projectTools) {
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain("project");
      expect(tool.inputSchema.properties!.project!.description, tool.name).toMatch(/defaults to this connection's project/);
    }
    expect(tools.find((t) => t.name === "apply_ops")!.inputSchema.required).toEqual(["ops"]);
  });

  it("a call without project runs on the bound project", async () => {
    const { headers } = await ensureTestProjectToken(studioEnv, BOUND);
    const reply = await rpc(headers, "tools/call", { name: "get_blueprint_summary", arguments: {} });
    expect(reply.status).toBe(200);
    expect(reply.body.result.isError).not.toBe(true);
    expect(reply.text).toContain(BOUND);
  });

  it("another project is refused naming the token's own project and nothing about the one asked for", async () => {
    const { headers } = await ensureTestProjectToken(studioEnv, BOUND);
    await ensureTestProjectToken(studioEnv, OTHER); // OTHER exists in the same org
    for (const asked of [OTHER, "never-made-4-15"]) {
      const reply = await rpc(headers, "tools/call", { name: "get_blueprint_summary", arguments: { project: asked } });
      expect(reply.status, asked).toBe(403);
      expect(reply.body.error.data.code).toBe("FORBIDDEN_PROJECT");
      expect(reply.body.error.message).toContain(`"${BOUND}"`);
      expect(reply.text).not.toContain(asked);
    }
    // An existing and an unknown project in the same org get the same answer, so the refusal says nothing about existence.
    const existing = await rpc(headers, "tools/call", { name: "get_blueprint_summary", arguments: { project: OTHER } });
    const unknown = await rpc(headers, "tools/call", { name: "get_blueprint_summary", arguments: { project: "never-made-4-15" } });
    expect(existing.body.error).toEqual(unknown.body.error);
  });
});

describe("a session caller keeps project required (story 4.15)", () => {
  it("initialize names no project and tools/list keeps project required", async () => {
    await ensureTestProjectToken(studioEnv, BOUND);
    const { headers } = await signInTestHuman(studioEnv, "binding-list", "owner", BOUND);
    const init = await rpc(headers, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(init.status).toBe(200);
    expect(init.text).not.toContain(BOUND);
    expect(init.body.result.instructions ?? "").not.toMatch(/bound to the project/);
    const tools = (await rpc(headers, "tools/list")).body.result.tools as ListedTool[];
    expect(tools).toEqual(JSON.parse(JSON.stringify(toolDescriptions()))); // the tools' own schemas, unchanged
    expect(tools.find((t) => t.name === "apply_ops")!.inputSchema.required).toEqual(["project", "ops"]);
    for (const tool of withProject(tools)) {
      expect(tool.inputSchema.properties!.project!.description ?? "", tool.name).not.toMatch(/defaults to this connection's project/);
    }
  });

  it("a read call without project is refused", async () => {
    const { headers } = await signInTestHuman(studioEnv, "binding-read", "owner", BOUND);
    for (const name of ["get_blueprint_summary", "validate_blueprint", "list_runs"]) {
      const reply = await rpc(headers, "tools/call", { name, arguments: {} });
      expect(reply.status, name).toBe(200);
      expect(reply.body.result.isError, name).toBe(true);
      expect(reply.body.result.content[0].text, name).toMatch(/Invalid arguments: .*project/);
    }
  });
});
