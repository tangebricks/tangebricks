// Connection refs are per project: validate_blueprint and list_connections count only the project's own px_connections
// rows. A row with the same ref held by another project, or by the `default` project id, does not bind this project's
// node and is not listed for it.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { createDurableObjectBlueprintClient } from "@tangebricks/mcp-server";
import mcpMigrationSql from "../../../packages/mcp-server/migrations/0001_mcp_server.sql?raw";
import { app as studioApp, ensureStudioD1Schema, type StudioApiEnv } from "../src/index.ts";
import { ensureTestProjectToken } from "./project-token.ts";

const studioEnv = env as unknown as StudioApiEnv;
// px_connections lives in STUDIO_DB: Studio reads no other database (story 11.25).
const db = studioEnv.STUDIO_DB as D1Like;

let rpcId = 1;

async function callStudioMcp(name: string, args: { project: string } & Record<string, unknown>) {
  const { headers: authHeaders } = await ensureTestProjectToken(studioEnv, args.project, { clientName: "per-project-refs-test" });
  const res = await studioApp.request(
    "http://localhost/mcp",
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "application/json",
        "x-mcp-client-id": "agent:per-project-refs-test",
        "x-mcp-client-name": "per-project-refs-test",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
    },
    studioEnv,
  );
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { error?: unknown; result?: { content: Array<{ text: string }> } };
  expect(rpc.error).toBeUndefined();
  return JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function insertRow(projectId: string, ref: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO px_connections (ref, project_id, env_name, workspace_id, app, auth_type, label, scopes_json,
         ciphertext_b64, iv_b64, key_hint, status, updated_at)
       VALUES (?, ?, 'preview', 'default', 'stripe', 'apiKey', ?, '[]', 'AAAA', 'AAAA', 'hint', 'connected', ?)`,
    )
    .bind(ref, projectId, `label-${projectId}`, new Date().toISOString())
    .run();
}

const unboundRefs = (validation: Record<string, unknown>) =>
  ((validation.issues as Array<{ code: string; path: string }>) ?? []).filter((i) => i.code === "UNBOUND_CONNECTION");

describe("MCP connection lookups are per project", () => {
  beforeEach(async () => {
    await applyMigration(db, mcpMigrationSql);
    await ensureStudioD1Schema(db);
  });

  it("validate_blueprint and list_connections ignore another project's and the 'default' rows with the same ref", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const project = `per-ref-${suffix}`;
    const ref = `sec_shared_${suffix}`;
    await createDurableObjectBlueprintClient(studioEnv.BLUEPRINT_DO).seedProject!(
      project,
      createEmptyBlueprint(project, {
        workflows: [
          {
            id: "wf_1",
            name: "Connection Workflow",
            trigger: { kind: "manual" },
            nodes: [
              { id: "t_1", type: "trigger.manual", data: {} },
              { id: "n_2", type: "core.noop", data: { connectionRef: ref } },
            ],
            edges: [{ id: "e_1", source: "t_1", target: "n_2", sourceHandle: "out", targetHandle: "in" }],
          },
        ],
      }),
      1,
    );

    await insertRow("default", ref);
    await insertRow(`other-${suffix}`, ref);

    const before = await callStudioMcp("validate_blueprint", { project });
    expect(unboundRefs(before)).toHaveLength(1);
    // The node's ref is listed as missing: the other rows are neither shown nor counted.
    const listed = (await callStudioMcp("list_connections", { project })) as { connections: Array<{ ref: string; status: string; label: string }> };
    expect(listed.connections.filter((c) => c.ref === ref).map((c) => c.status)).toEqual(["missing"]);
    expect(JSON.stringify(listed)).not.toContain("label-default");
    expect(JSON.stringify(listed)).not.toContain(`label-other-${suffix}`);

    // The project's own row binds the node.
    await insertRow(project, ref);
    const after = await callStudioMcp("validate_blueprint", { project });
    expect(unboundRefs(after)).toHaveLength(0);
  });
});
