import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { splitStatements } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { upsertSealedConnection } from "@tangebricks/runtime";
import migrationSql from "../migrations/0010_px_connections_per_project.sql?raw";
import { ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

// Migration 0010: px_connections is rebuilt with the primary key (project_id, ref), so connection refs are per project.
// Every existing row must survive the rebuild unchanged, and the migration must also work when the table does not exist.

const db = (env as unknown as StudioApiEnv).STUDIO_DB as D1Like;

const OLD_SHAPE = `CREATE TABLE px_connections (ref TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'default', env_name TEXT NOT NULL DEFAULT 'preview',
  workspace_id TEXT NOT NULL DEFAULT 'default', app TEXT NOT NULL, auth_type TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  scopes_json TEXT NOT NULL DEFAULT '[]', ciphertext_b64 TEXT NOT NULL, iv_b64 TEXT NOT NULL, key_hint TEXT NOT NULL DEFAULT '••••',
  status TEXT NOT NULL DEFAULT 'connected', expires_at TEXT, refresh_lock_until TEXT, last_checked_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')))`;

async function applyMigration0010(): Promise<void> {
  for (const statement of splitStatements(migrationSql)) await db.prepare(statement).run();
}

type Row = Record<string, unknown>;
const allRows = async (): Promise<Row[]> => (await db.prepare("SELECT * FROM px_connections ORDER BY project_id, ref").all<Row>()).results ?? [];
const primaryKey = async (): Promise<string[]> => {
  const cols = (await db.prepare("PRAGMA table_info(px_connections)").all<{ name: string; pk: number }>()).results ?? [];
  return cols
    .filter((c) => c.pk > 0)
    .sort((x, y) => x.pk - y.pk)
    .map((c) => c.name);
};

describe("migration 0010: connection refs are per project", () => {
  beforeEach(async () => {
    await db.prepare("DROP TABLE IF EXISTS px_connections").run();
    await db.prepare("DROP TABLE IF EXISTS px_connections_0010").run();
  });

  test("rebuilds an existing table with the key (project_id, ref) and keeps every row", async () => {
    await db.prepare(OLD_SHAPE).run();
    const seeded = [
      [
        "sec_better_auth_secret",
        "proj-a",
        "production",
        "ws_1",
        "core-auth",
        "api-key",
        "Auth",
        "[]",
        "c1",
        "i1",
        "••••a1",
        "connected",
        null,
        null,
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      ],
      [
        "sec_slack_oauth",
        "proj-b",
        "preview",
        "default",
        "slack",
        "oauth2",
        "Slack",
        '["chat:write"]',
        "c2",
        "i2",
        "••••b2",
        "expired",
        "1765000000000",
        "1765000005000",
        null,
        "2026-12-02T00:00:00.000Z",
      ],
      [
        "sec_github",
        "default",
        "preview",
        "default",
        "github",
        "apiKey",
        "",
        "[]",
        "c3",
        "i3",
        "••••",
        "revoked",
        "2026-12-03T00:00:00.000Z",
        null,
        null,
        "2026-12-03T00:00:00.000Z",
      ],
    ];
    for (const r of seeded) {
      await db
        .prepare(
          `INSERT INTO px_connections (ref, project_id, env_name, workspace_id, app, auth_type, label, scopes_json, ciphertext_b64, iv_b64,
             key_hint, status, expires_at, refresh_lock_until, last_checked_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(...r)
        .run();
    }
    const before = await allRows();
    expect(await primaryKey()).toEqual(["ref"]);

    await applyMigration0010();

    expect(await primaryKey()).toEqual(["project_id", "ref"]);
    const after = await allRows();
    expect(after).toHaveLength(3);
    // Every value is kept. Numeric text in the now INTEGER-typed time columns is stored as the same number.
    const normalise = (rows: Row[]) =>
      rows.map((row) => ({
        ...row,
        expires_at: row.expires_at === null ? null : String(row.expires_at),
        refresh_lock_until: row.refresh_lock_until === null ? null : String(row.refresh_lock_until),
      }));
    expect(normalise(after)).toEqual(normalise(before));
    expect(after.find((r) => r.ref === "sec_slack_oauth")?.expires_at).toBe(1765000000000);

    // The same ref can now be held by another project; the same (project, ref) still cannot be inserted twice.
    await db
      .prepare("INSERT INTO px_connections (ref, project_id, app, ciphertext_b64, iv_b64) VALUES ('sec_better_auth_secret', 'proj-b', 'core-auth', 'c4', 'i4')")
      .run();
    await expect(
      db.prepare("INSERT INTO px_connections (ref, project_id, app, ciphertext_b64, iv_b64) VALUES ('sec_better_auth_secret', 'proj-a', 'x', 'c', 'i')").run(),
    ).rejects.toThrow(/UNIQUE|PRIMARY KEY|constraint/i);
    const indexes = ((await db.prepare("PRAGMA index_list(px_connections)").all<{ name: string }>()).results ?? []).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_px_connections_project_app", "idx_px_connections_project_ref"]));
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'px_connections_0010'").first()).toBeNull();

    // Studio's own schema setup and the runtime's per-project upsert work on the rebuilt table.
    await ensureStudioD1Schema(db);
    await upsertSealedConnection(
      db,
      { ref: "sec_github", projectId: "proj-a", app: "github", authType: "apiKey", credentials: { apiKey: "k" } },
      "migration-test-key",
    );
    expect(await db.prepare("SELECT project_id FROM px_connections WHERE ref = 'sec_github' ORDER BY project_id").all()).toMatchObject({
      results: [{ project_id: "default" }, { project_id: "proj-a" }],
    });
    expect(await db.prepare("SELECT status FROM px_connections WHERE project_id = 'default' AND ref = 'sec_github'").first()).toEqual({ status: "revoked" });
  });

  test("works when the table does not exist yet, and leaves the canonical empty table", async () => {
    await applyMigration0010();
    expect(await primaryKey()).toEqual(["project_id", "ref"]);
    expect(await allRows()).toEqual([]);
  });

  test("works on a table Studio already created in the new shape", async () => {
    await ensureStudioD1Schema(db);
    await db.prepare("INSERT INTO px_connections (ref, project_id, app, ciphertext_b64, iv_b64) VALUES ('sec_x', 'proj-a', 'x', 'c', 'i')").run();
    await applyMigration0010();
    expect(await primaryKey()).toEqual(["project_id", "ref"]);
    expect((await allRows()).map((r) => [r.project_id, r.ref])).toEqual([["proj-a", "sec_x"]]);
  });
});
