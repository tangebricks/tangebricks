import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import type { Graph } from "@tangebricks/runtime";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { createDeployBricks } from "../src/worker/catalog-bricks.ts";
import { APP_WORKSPACE, GRAPH_MIGRATIONS, GRAPH_TABLE, runStoredGraph } from "../src/worker/graph-run.ts";
import type { StepLike } from "../src/worker/graph-run.ts";

// Story 14.52: every workflow a template ships does its work. Each template is assembled, its migrations are applied to a
// real local D1, and each of its workflows runs with the executors a deployed app has. A run succeeds and leaves the rows
// named below, or it stops at the connection its own step names, which only the app's owner can make.
const WORKSPACE = "ws-a";
const MEMBER = "user-a";

interface TemplateWorkflow extends Graph {
  id: string;
}
interface Template {
  entities: unknown;
  workflows: TemplateWorkflow[];
}

/** What each workflow's trigger brings, and what the run leaves behind. A new template workflow fails until it is here. */
type Expected = { payload: unknown; writes: { table: string; row: Record<string, unknown> } } | { payload: unknown; stopsAt: string; reason: RegExp };
const usageEntry: Expected = {
  payload: { title: "Summarised a call", status: "active" },
  writes: { table: "ent_sample_usage_entries", row: { workspace_id: WORKSPACE, title: "Summarised a call", status: "active" } },
};
const EXPECTED: Record<string, Expected> = {
  "ai-credits-saas/usage_entry_flow": usageEntry,
  "reference-ai-saas/usage_entry_flow": usageEntry,
  "b2b-workspace-app/rbac_audit_workflow": {
    payload: { title: "Website relaunch", lead_user_id: MEMBER, status: "active" },
    writes: { table: "notif_notifications", row: { workspace_id: WORKSPACE, user_id: MEMBER, title: "Website relaunch", body: "projects" } },
  },
  "marketplace/order_payout_workflow": {
    payload: { title: "Wool knit scarf", price_cents: 4500 },
    writes: { table: "ent_seller_payouts", row: { workspace_id: WORKSPACE, title: "Wool knit scarf", amount_cents: 4500 } },
  },
  "stripe-discord-ops/stripe_payment_to_discord": {
    payload: { id: "evt_1" },
    stopsAt: "n_discord_notify",
    reason: /INTEGRATION_CONNECTION_MISSING.*sec_discord_bot/,
  },
  "stripe-discord-ops/workspace_google_calendar_sync": { payload: {}, stopsAt: "n_google_calendar", reason: /WORKSPACE_CONNECTION_NOT_FOUND.*"google"/ },
};

const presets = fileURLToPath(new URL("../../../presets/", import.meta.url));
const templates = readdirSync(presets)
  .filter((file) => file.endsWith(".blueprint.json"))
  .map((file) => [file.replace(".blueprint.json", ""), JSON.parse(readFileSync(presets + file, "utf8")) as Template] as const);
const workflows = templates.flatMap(([id, template]) => template.workflows.map((workflow) => [`${id}/${workflow.id}`, id, workflow] as const));

const engine: StepLike = {
  do: (async (_name: string, a: unknown, b?: unknown) => ((typeof a === "function" ? a : b) as () => Promise<unknown>)()) as StepLike["do"],
};

let mf: Miniflare;
const apps = new Map<string, { db: D1Like; entities: unknown }>();

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch: () => new Response('ok') }",
      compatibilityDate: "2026-10-01",
      d1Databases: templates.map(([id]) => id),
    } as never),
  );
  for (const [id, template] of templates) {
    const assembled = assemble(template, catalog);
    if (!assembled.ok) throw new Error(`${id}: ${assembled.errors.join("; ")}`);
    const db = (await mf.getD1Database(id)) as unknown as D1Like;
    for (const path of Object.keys(assembled.files)
      .filter((p) => p.startsWith("migrations/"))
      .sort())
      await applyMigration(db, assembled.files[path]!);
    for (const m of GRAPH_MIGRATIONS) await applyMigration(db, m.sql);
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?1, ?1, ?2)").bind(WORKSPACE, MEMBER).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(WORKSPACE, MEMBER).run();
    apps.set(id, { db, entities: JSON.parse(assembled.files["src/entities.json"]!) });
  }
}, 180_000);
afterAll(async () => {
  await mf?.dispose();
});

describe("the workflows of the templates", () => {
  test("each one is in the table above", () => {
    expect(templates.length).toBeGreaterThan(0);
    expect(workflows.map(([name]) => name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  test.each(workflows)("%s does its work, or stops at the connection it names", async (name, templateId, workflow) => {
    const { db, entities } = apps.get(templateId)!;
    await db
      .prepare(`INSERT INTO ${GRAPH_TABLE} (workspace_id, id, graph, updated_at) VALUES (?1, ?2, ?3, 'test')`)
      .bind(APP_WORKSPACE, workflow.id, JSON.stringify({ nodes: workflow.nodes, edges: workflow.edges }))
      .run();
    const expected = EXPECTED[name] ?? { payload: { title: "Any", userId: MEMBER }, writes: null };
    const run = await runStoredGraph({
      step: engine,
      db,
      params: { graphId: workflow.id, workspaceId: WORKSPACE, payload: expected.payload, runId: crypto.randomUUID() },
      env: { DB: db },
      ...createDeployBricks({ entities }),
      nonRetryable: (message) => new Error(message),
    });
    if ("stopsAt" in expected) {
      expect(Object.keys(run.failed)).toEqual([expected.stopsAt]);
      expect(run.failed[expected.stopsAt]).toMatch(expected.reason);
      expect(workflow.nodes.find((n) => n.id === expected.stopsAt)?.data?.connectionRef).toBeTruthy();
      return;
    }
    expect(run.failed).toEqual({});
    expect(run.ok).toBe(true);
    expect(Object.keys(run.outputs).sort()).toEqual(workflow.nodes.map((n) => n.id).sort());
    if (!expected.writes) return;
    const { results } = await db.prepare(`SELECT * FROM ${expected.writes.table}`).bind().all<Record<string, unknown>>();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject(expected.writes.row);
  });

  test.each([{ lead_user_id: null }, {}])("b2b-workspace-app: a project without a lead notifies nobody, and nothing fails (%j)", async (lead) => {
    const { db, entities } = apps.get("b2b-workspace-app")!;
    const count = () => db.prepare("SELECT COUNT(*) AS n FROM notif_notifications").bind().first<{ n: number }>();
    const before = await count();
    const run = await runStoredGraph({
      step: engine,
      db,
      params: { graphId: "rbac_audit_workflow", workspaceId: WORKSPACE, payload: { title: "No lead yet", ...lead }, runId: crypto.randomUUID() },
      env: { DB: db },
      ...createDeployBricks({ entities }),
      nonRetryable: (message) => new Error(message),
    });
    expect(run.failed).toEqual({});
    expect(run.skipped.sort()).toEqual(["n_notice", "n_notify_team"]);
    expect(await count()).toEqual(before);
  });
});
