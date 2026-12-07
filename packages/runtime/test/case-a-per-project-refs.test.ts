// Connection refs are per project: px_connections is keyed by (project_id, ref). Two projects can hold the same ref, and
// a token refresh for one project's row never touches the other project's row or shares its in-flight refresh.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import {
  ensureConnectionsTable,
  resetConnectionRefreshLocksForTest,
  resolveCaseAConnection,
  unsealConnectionCredentials,
  upsertSealedConnection,
} from "../src/index.ts";

const db = (env as unknown as { DB: D1Like }).DB;
const CONN_KEY = "case-a-per-project-refs-conn-key-2026";
const REF = "sec_slack_oauth";

interface Row {
  project_id: string;
  ref: string;
  status: string;
  ciphertext_b64: string;
  iv_b64: string;
  expires_at: number | null;
}

const rowOf = (project: string) => db.prepare("SELECT * FROM px_connections WHERE project_id = ? AND ref = ?").bind(project, REF).first<Row>();

async function seedOauth(project: string, accessToken: string, refreshToken: string, expiresAt: number) {
  await upsertSealedConnection(
    db,
    {
      ref: REF,
      projectId: project,
      envName: "preview",
      workspaceId: "default",
      app: "slack",
      authType: "oauth2",
      expiresAt,
      credentials: { accessToken, refreshToken, tokenUrl: "https://oauth.example.test/token" },
    },
    CONN_KEY,
  );
}

describe("connection refs are per project", () => {
  beforeEach(async () => {
    resetConnectionRefreshLocksForTest();
    await db.prepare("DROP TABLE IF EXISTS px_connections").run();
    await ensureConnectionsTable(db);
  });

  test("two projects hold the same ref; each write changes only its own project's row", async () => {
    await upsertSealedConnection(db, { ref: REF, projectId: "proj-a", app: "slack", authType: "apiKey", credentials: { apiKey: "key-a" } }, CONN_KEY);
    await upsertSealedConnection(db, { ref: REF, projectId: "proj-b", app: "slack", authType: "apiKey", credentials: { apiKey: "key-b" } }, CONN_KEY);
    const before = await rowOf("proj-a");
    await upsertSealedConnection(db, { ref: REF, projectId: "proj-b", app: "slack", authType: "apiKey", credentials: { apiKey: "key-b2" } }, CONN_KEY);
    expect(await rowOf("proj-a")).toEqual(before);
    const resolveFor = (projectId: string) => resolveCaseAConnection(REF, { db, connKey: CONN_KEY, workspaceId: "default", envName: "preview", projectId });
    expect((await resolveFor("proj-a")).apiKey).toBe("key-a");
    expect((await resolveFor("proj-b")).apiKey).toBe("key-b2");
  });

  test("concurrent refreshes of the same ref in two projects: each gets its own tokens and only its own row changes", async () => {
    const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    await seedOauth("proj-a", "access-a-old", "refresh-a", nowMs - 1000);
    await seedOauth("proj-b", "access-b-old", "refresh-b", nowMs - 1000);

    const seenRefreshTokens: string[] = [];
    const oauthFetcher = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const refreshToken = form.get("refresh_token") ?? "";
      seenRefreshTokens.push(refreshToken);
      // Both refreshes are in flight at the same time.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const who = refreshToken === "refresh-a" ? "a" : "b";
      return Response.json({ access_token: `access-${who}-new`, refresh_token: `refresh-${who}-new`, expires_in: 3600 });
    };
    const resolveFor = (projectId: string) =>
      resolveCaseAConnection(REF, {
        db,
        connKey: CONN_KEY,
        workspaceId: "default",
        envName: "preview",
        projectId,
        now: () => nowMs,
        oauthFetcher,
      });

    const [a, b] = await Promise.all([resolveFor("proj-a"), resolveFor("proj-b")]);
    expect(a.accessToken).toBe("access-a-new");
    expect(b.accessToken).toBe("access-b-new");
    expect(seenRefreshTokens.sort()).toEqual(["refresh-a", "refresh-b"]);

    for (const [project, who] of [
      ["proj-a", "a"],
      ["proj-b", "b"],
    ] as const) {
      const row = await rowOf(project);
      expect(row?.status).toBe("connected");
      const creds = await unsealConnectionCredentials(row!.ciphertext_b64, row!.iv_b64, CONN_KEY);
      expect(creds.accessToken).toBe(`access-${who}-new`);
      expect(creds.refreshToken).toBe(`refresh-${who}-new`);
    }
    expect((await db.prepare("SELECT COUNT(*) AS n FROM px_connections WHERE ref = ?").bind(REF).first<{ n: number }>())?.n).toBe(2);
  });

  test("a failed refresh marks only its own project's row expired", async () => {
    const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    await seedOauth("proj-a", "access-a-old", "refresh-a", nowMs - 1000);
    await seedOauth("proj-b", "access-b-old", "refresh-b", nowMs + 3_600_000);
    const before = await rowOf("proj-b");
    await expect(
      resolveCaseAConnection(REF, {
        db,
        connKey: CONN_KEY,
        workspaceId: "default",
        envName: "preview",
        projectId: "proj-a",
        now: () => nowMs,
        oauthFetcher: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      }),
    ).rejects.toThrow(/CONNECTION_EXPIRED/);
    expect((await rowOf("proj-a"))?.status).toBe("expired");
    expect(await rowOf("proj-b")).toEqual(before);
  });

  test("a table made before the composite key still accepts the per-project upsert", async () => {
    await db.prepare("DROP TABLE IF EXISTS px_connections").run();
    await db
      .prepare(
        `CREATE TABLE px_connections (ref TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'default', env_name TEXT NOT NULL DEFAULT 'preview',
           workspace_id TEXT NOT NULL DEFAULT 'default', app TEXT NOT NULL, auth_type TEXT NOT NULL DEFAULT 'apiKey', label TEXT NOT NULL DEFAULT '',
           scopes_json TEXT NOT NULL DEFAULT '[]', ciphertext_b64 TEXT NOT NULL, iv_b64 TEXT NOT NULL, key_hint TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'connected', expires_at INTEGER, refresh_lock_until INTEGER, last_checked_at TEXT, updated_at TEXT NOT NULL)`,
      )
      .run();
    await upsertSealedConnection(db, { ref: REF, projectId: "proj-a", app: "slack", authType: "apiKey", credentials: { apiKey: "key-1" } }, CONN_KEY);
    await upsertSealedConnection(db, { ref: REF, projectId: "proj-a", app: "slack", authType: "apiKey", credentials: { apiKey: "key-2" } }, CONN_KEY);
    const resolved = await resolveCaseAConnection(REF, { db, connKey: CONN_KEY, workspaceId: "default", envName: "preview", projectId: "proj-a" });
    expect(resolved.apiKey).toBe("key-2");
  });
});
