// Story 14.6 (issue #178): AI spend caps per plan in a real assembled app (test/support/blueprints.ts
// AI_SPEND_CAPS_BLUEPRINT: free 200, pro 500 micro-units a day), in workerd, with a fake AI binding. The assembler hands
// llm-gateway subscription-plans' planLookup and audit-trail's auditRecorder; no brick imports another.
//
//   - each workspace is held to its own plan's cap, also when it has never read its subscription;
//   - an outsider naming another workspace spends nothing of that workspace's cap;
//   - the near-cap alert is in the audit log of the workspace it is about, once, and in no other.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/ai-spend-caps/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/ai-spend-caps/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;

let runs = 0;
const AI = {
  async run() {
    runs += 1;
    return { response: "hello", usage: { prompt_tokens: 18, completion_tokens: 82 } };
  },
};

/** One call costs at most, and exactly, 100: 18 prompt tokens (2 bytes and 16 for framing) and 82 completion tokens. */
async function generate(user: string, ws: string, extra: Record<string, unknown> = {}) {
  const res = await call(app!, "POST", "/api/ai/generate", { user, ws, body: { prompt: "hi", maxTokens: 82, ...extra }, env: { ...env, AI } });
  return { status: res.status, json: JSON.parse(res.text || "{}") as Record<string, unknown> };
}

async function workspaceOf(user: string): Promise<string> {
  const created = await call(app!, "POST", "/api/workspaces", { user, body: { name: `${user}'s` } });
  expect(created.status).toBe(201);
  return (JSON.parse(created.text) as { workspace: { id: string } }).workspace.id;
}

const spent = async (ws: string) =>
  (await db.prepare("SELECT spent_micro FROM ai_daily_spend_counters WHERE scope = ?").bind(`ws:${ws}`).first<{ spent_micro: number }>())?.spent_micro ?? 0;

beforeEach(async () => {
  expect(app, "out/ai-spend-caps/src/index.ts was not assembled").toBeDefined();
  runs = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await resetAndMigrate(db, sql);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AI spend caps per plan in an assembled app", () => {
  test("20 parallel calls from each workspace stop at its own plan's cap", async () => {
    const free = await workspaceOf("alice");
    const pro = await workspaceOf("bob");
    await db.prepare("INSERT INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('pro', 'Pro', 1000, 'month')").run();
    await db
      .prepare("INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES (?, 'pro', 'active', '2999-01-01T00:00:00.000Z')")
      .bind(pro)
      .run();
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? generate("bob", pro) : generate("alice", free))));
    const passed = (odd: number) => results.filter((r, i) => i % 2 === odd && r.status === 200).length;
    expect([passed(0), passed(1)]).toEqual([2, 5]);
    expect(results.filter((r) => r.status === 429 && r.json.code === "SPEND_CAP_REACHED" && r.json.scope === "plan")).toHaveLength(33);
    expect(runs).toBe(7);
    expect([await spent(free), await spent(pro)]).toEqual([200, 500]);

    // The paid period ends: the workspace is held to the default tier's cap at once.
    await db.prepare("UPDATE sub_subscriptions SET current_period_end = '2020-01-01T00:00:00.000Z' WHERE workspace_id = ?").bind(pro).run();
    await db.prepare("UPDATE ai_daily_spend_counters SET spent_micro = 200 WHERE scope = ?").bind(`ws:${pro}`).run();
    expect((await generate("bob", pro)).status).toBe(429);
  });

  test("an outsider cannot spend another workspace's cap, by header or body", async () => {
    const wsA = await workspaceOf("alice");
    const wsB = await workspaceOf("bob");
    expect([403, 404]).toContain((await generate("alice", wsB)).status);
    expect(runs).toBe(0);
    expect((await generate("alice", wsA, { workspaceId: wsB, workspace_id: wsB })).status).toBe(200);
    expect([await spent(wsA), await spent(wsB)]).toEqual([100, 0]);
  });

  test("the alert is written once, to the audit log of the workspace it is about", async () => {
    const wsA = await workspaceOf("alice");
    await workspaceOf("bob");
    for (let i = 0; i < 4; i += 1) await generate("alice", wsA);
    const rows = await db.prepare("SELECT workspace_id, action FROM audit_events WHERE action LIKE 'llm-gateway.%' ORDER BY action").all();
    expect(rows.results).toEqual([
      { workspace_id: wsA, action: "llm-gateway.spend_cap_near" },
      { workspace_id: wsA, action: "llm-gateway.spend_cap_reached" },
    ]);
    // Story 14.17: the workspace reads and exports these rows, so nothing in them says what the calls cost the owner.
    const whole = await db.prepare("SELECT metadata_json, dedupe_key FROM audit_events WHERE action LIKE 'llm-gateway.%'").all<Record<string, string | null>>();
    for (const row of whole.results) {
      expect(row.dedupe_key).toBeNull();
      expect(Object.keys(JSON.parse(row.metadata_json!) as object).sort()).toEqual(["day", "resetAt", "scope"]);
    }
  });
});
