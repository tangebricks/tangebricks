// Story 14.17: the assembled max-compatible app, in workerd. ai_generation_logs.cost_micro is what an AI call cost the
// app's owner, so no export carries it, for a user or for the whole workspace; the export names the column and why.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

type Row = Record<string, unknown>;
interface PrivacyModule {
  exportTenant(db: D1Like, subject: { workspaceId: string; userId?: string }): Promise<Record<string, unknown>>;
}
const entryLoaders = import.meta.glob("../../../out/max-compatible/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const privacyLoaders = import.meta.glob("../../../out/max-compatible/src/privacy.generated.ts") as Record<string, () => Promise<PrivacyModule>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const privacy = await Object.values(privacyLoaders)[0]?.();
const sql = import.meta.glob("../../../out/max-compatible/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
const COST = 987654321;
const OMITTED = [
  // Story 14.10: what a connected app's tokens and codes are checked against.
  ...["session_id", "client_hash", "security_stamp", "code_challenge", "code_hash", "access_hash", "refresh_hash"].map((column) => ({
    table: "mcpo_grants",
    column,
    reason: expect.stringContaining("sign-in value"),
  })),
  { table: "ai_generation_logs", column: "cost_micro", reason: expect.stringContaining("not about you or your workspace") },
];
// Story 14.47: an export of the whole workspace lists its invites, without their token. One person's export has none.
const INVITES = { table: "mw_invites", column: "token", reason: expect.stringContaining("only for the person it was sent to") };

let ws = "";
beforeEach(async () => {
  await resetAndMigrate(db, sql);
  const created = await call(app!, "POST", "/api/workspaces", { user: "alice", body: { name: "A" } });
  expect(created.status).toBe(201);
  ws = (JSON.parse(created.text) as { workspace: { id: string } }).workspace.id;
  for (const [id, user] of [
    ["log-a", "alice"],
    ["log-b", "bob"],
  ])
    await db
      .prepare(
        "INSERT INTO ai_generation_logs (id, workspace_id, user_id, provider, model, prompt_tokens, cost_credits, cost_micro) VALUES (?, ?, ?, 'workers-ai', 'm', 12, 3, ?)",
      )
      .bind(id, ws, user, COST)
      .run();
});

function expectLogs(data: Record<string, unknown>, ids: string[], omitted: unknown[] = OMITTED): void {
  const rows = data.ai_generation_logs as Row[];
  expect(rows.map((r) => r.id).sort()).toEqual(ids);
  // Everything else about the call is still there.
  for (const row of rows) {
    expect(row).toMatchObject({ workspace_id: ws, model: "m", prompt_tokens: 12, cost_credits: 3 });
    expect(row).not.toHaveProperty("cost_micro");
  }
  expect(data.$omitted_columns).toEqual(omitted);
  expect(JSON.stringify(data)).not.toContain(String(COST));
}

describe("columns left out of a privacy export (story 14.17)", () => {
  test("a user's export, and reading it again later, has their AI calls without the owner's cost", async () => {
    const made = await call(app!, "POST", "/api/privacy/export", { user: "alice", ws, body: {} });
    expect(made.status, made.text.slice(0, 200)).toBe(201);
    const record = JSON.parse(made.text) as { id: string; export_data: Record<string, unknown> };
    expectLogs(record.export_data, ["log-a"]);
    const again = await call(app!, "GET", `/api/privacy/export/${record.id}`, { user: "alice", ws });
    expect(again.status).toBe(200);
    expectLogs((JSON.parse(again.text) as { export_data: Record<string, unknown> }).export_data, ["log-a"]);
  });

  test("a whole workspace's export has every AI call without it, and the stored rows keep it", async () => {
    expectLogs(await privacy!.exportTenant(db, { workspaceId: ws }), ["log-a", "log-b"], [...OMITTED, INVITES]);
    const stored = await db.prepare("SELECT cost_micro FROM ai_generation_logs").all<{ cost_micro: number }>();
    expect(stored.results.map((r) => r.cost_micro)).toEqual([COST, COST]);
  });

  test("an erasure still deletes the whole row", async () => {
    const erased = await call(app!, "POST", "/api/privacy/erasure", { user: "alice", ws, body: { userId: "bob", confirm: true } });
    expect(erased.status, erased.text.slice(0, 200)).toBeLessThan(300);
    expect((await db.prepare("SELECT id FROM ai_generation_logs").all<{ id: string }>()).results).toEqual([{ id: "log-a" }]);
  });
});
