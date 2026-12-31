// A Studio database people really have, opened by today's code: its tables get what is new by themselves, everything that was
// in it is still there and can be used, and opening it again changes nothing.
//
// older-versions/studio-<version>.json.gz was filled by that version's own code through its API (a throwaway copy of the tag):
// two people, an organization, a project with bricks, a table, an API of its own and a workflow, three saved keys, a
// Cloudflare token, an agent token, a deploy to Preview, a promotion to Production, and the audit rows of all that. `studio`
// is Studio's database, `project` the project's own storage. Every key and password in it is made up, and Cloudflare was the
// fake of the deploy tests. It is a record of what that version wrote: never make it again with today's code.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createNodeStudioEnv } from "../../../scripts/lib/studio-node-env.ts";
import { createFakeCloudflare } from "../../../packages/deploy/test/support/fake-cloudflare.ts";
import { createStudioApiApp } from "../src/index.ts";
import { decryptSecretValue } from "../src/secrets-vault.ts";

type Row = Record<string, SQLInputValue>;
type Stored = { schema: string[]; rows: Record<string, Row[]> };
type Older = {
  sessions: { owner: string };
  users: { owner: string; builder: string };
  org: string;
  project: string;
  agentToken: string;
  studio: Stored;
  project_: Stored;
};

/** The keys that Studio had when the databases were filled. */
const KEYS = {
  BETTER_AUTH_SECRET: "fixture session secret 0123456789abcdef",
  PX_VAULT_KEY: "fixture vault key 0123456789abcdef",
  PX_CONN_KEY: "fixture connection key 0123456789abcdef",
  PX_TOKEN_KEK: "fixture token key 0123456789abcdef",
};
const ROOT = "fixture telemetry root 0123456789abcdef";
const CLOUDFLARE = {
  token: "cfut_FixtureOnlyTokenhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh",
  accountId: "0123456789abcdef0123456789abcdef",
  tokenGroups: ["Account Settings Read", "Workers Scripts Write", "D1 Write", "Queues Write"],
};

function load(version: string) {
  const text = gunzipSync(readFileSync(join(import.meta.dirname, "older-versions", `studio-${version}.json.gz`))).toString("utf8");
  return JSON.parse(text) as Omit<Older, "project_" | "project"> & { project: Stored };
}

function restore(path: string, stored: Stored): void {
  const db = new DatabaseSync(path);
  for (const sql of stored.schema) db.exec(sql);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const [table, rows] of Object.entries(stored.rows))
    for (const row of rows) {
      const names = Object.keys(row);
      db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
    }
  db.close();
}

function contents(path: string): { schema: unknown[]; rows: Record<string, Row[]> } {
  const db = new DatabaseSync(path, { readOnly: true });
  const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  const rows = Object.fromEntries(
    tables.map(({ name }) => [
      name,
      db
        .prepare(`SELECT * FROM "${name}" ORDER BY rowid`)
        .all()
        .map((r) => ({ ...r }) as Row),
    ]),
  );
  db.close();
  return { schema, rows };
}

/** What this test changes itself: when a token was last used or checked. */
const USED = ["last_used_at", "last_verified_at", "last_check_json"];

/** The rows of before, as they are now: their old columns only, so a column that was added says nothing. */
const asBefore = (before: Record<string, Row[]>, now: Record<string, Row[]>) =>
  Object.fromEntries(
    Object.entries(before).map(([table, rows]) => [
      table,
      (now[table] ?? [])
        .slice(0, rows.length)
        .map((row, i) => Object.fromEntries(Object.keys(rows[i]!).map((column) => [column, USED.includes(column) ? rows[i]![column] : row[column]]))),
    ]),
  );

const folders: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.each(["0.6.0", "0.4.0"])("a Studio of %s", (version) => {
  test("opens with today's code, twice, with everything in it", { timeout: 120_000 }, async () => {
    const older = load(version);
    // Counters of requests are not data: Studio clears old ones now and then.
    delete older.studio.rows.px_rate_limits;
    const project = "old-shop";
    const dir = mkdtempSync(join(tmpdir(), "px-older-studio-"));
    folders.push(dir);
    const [studioDbPath, projectPath] = [join(dir, "studio.sqlite"), join(dir, "project.sqlite")];
    restore(studioDbPath, older.studio);
    restore(projectPath, older.project);
    const before = { studio: contents(studioDbPath).rows, project: contents(projectPath).rows };

    const fake = createFakeCloudflare(CLOUDFLARE);
    const app = createStudioApiApp({ deploy: { fetch: fake.fetch, workerFetch: fake.fetch, sleep: async () => {} } });
    /** What the step sent to the project's own API. */
    const sent: Array<{ url: string; key: string | null }> = [];
    vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      sent.push({ url: request.url, key: request.headers.get("x-api-key") });
      return Response.json([]);
    });

    /** One start of Studio: nothing is remembered from the one before but the files. */
    const open = () => {
      const studio = createNodeStudioEnv({ rootSecret: ROOT, studioDbPath, projectDbPath: () => projectPath });
      Object.assign(studio.env, KEYS);
      const call = async (method: string, path: string, token?: string, body?: unknown) => {
        const headers = { "content-type": "application/json", "x-org-id": older.org, ...(token ? { authorization: `Bearer ${token}` } : {}) };
        const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
        const res = await app.fetch(new Request(`https://studio.local${path}`, init), studio.env);
        const text = await res.text();
        return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
      };
      const ok = async (...args: Parameters<typeof call>) => {
        const answer = await call(...args);
        expect(answer.status, `${args[0]} ${args[1]}: ${answer.text.slice(0, 500)}`).toBeLessThan(300);
        return answer.body;
      };
      return { studio, ok };
    };

    const opened: Array<ReturnType<typeof contents>> = [];
    for (const start of [1, 2]) {
      const { studio, ok } = open();
      try {
        // The old password signs in, and the organization has its people.
        const session = (await ok("POST", "/api/auth/login", undefined, { email: "owner@example.test", password: "Old-password-owner-1" })).token as string;
        const { members } = await ok("GET", `/api/orgs/${older.org}/members`, session);
        expect(members.map((m: { email: string; role: string }) => [m.email, m.role]).sort()).toEqual([
          ["builder@example.test", "builder"],
          ["owner@example.test", "owner"],
        ]);

        // The project with its history, keys, environments and audit rows.
        const shown = await ok("GET", `/api/projects/${project}`, session);
        expect(shown.revision).toBe(7);
        expect(shown.state.entities.map((e: { name: string }) => e.name).sort()).toEqual(["notes", "orders"]);
        const { secrets } = await ok("GET", `/api/projects/${project}/secrets`, session);
        expect(secrets.map((s: { ref: string }) => s.ref)).toEqual(expect.arrayContaining(["sec_better_auth_secret", "sec_pets", "sec_stripe_key"]));
        const { connections } = await ok("GET", `/api/projects/${project}/connections`, session);
        expect(connections.map((c: { ref: string; saveAgain: string | null }) => [c.ref, c.saveAgain])).toEqual(
          expect.arrayContaining([
            ["con_slack", null],
            ["sec_pets", null],
          ]),
        );
        const { environments } = await ok("GET", `/api/projects/${project}/environments`, session);
        expect(JSON.stringify(environments)).toContain(before.studio.project_deployments![0]!.build_hash);
        const audit = await ok("GET", `/api/orgs/${older.org}/audit-log`, session);
        const actions = audit.entries.map((e: { id: string }) => e.id);
        for (const row of before.studio.studio_audit_logs!) expect(actions).toContain(row.id);
        const { tokens } = await ok("GET", `/api/orgs/${older.org}/mcp-tokens`, session);
        expect(tokens).toHaveLength(1);

        // The agent's token still works, and the saved keys still open, each for its own use.
        expect((await ok("GET", `/api/projects/${project}`, older.agentToken)).revision).toBe(7);
        const vault = before.studio.studio_secret_vault!.find((row) => row.ref === "sec_stripe_key")!;
        expect(await decryptSecretValue(String(vault.ciphertext_b64), String(vault.iv_b64), KEYS.PX_VAULT_KEY)).toBe("value-of-the-wallet-key");
        const step = await ok("POST", `/api/projects/${project}/workflows/wf/nodes/n_send/test-step`, session, { input: {} });
        expect(step.error ?? null, JSON.stringify(step).slice(0, 500)).toBeNull();
        expect(sent.pop()).toEqual({ url: expect.stringMatching(/^https:\/\/api\.pets\.example\/v1\//), key: "value-of-the-pets-key" });
        const cloudflare = await ok("POST", `/api/orgs/${older.org}/cloudflare-tokens/${before.studio.deploy_tokens![0]!.token_ref}/recheck`, session, {});
        expect(JSON.stringify(cloudflare)).toContain("active");
      } finally {
        studio.close();
      }
      opened.push(contents(studioDbPath));
      const [studioNow, projectNow] = [opened.at(-1)!.rows, contents(projectPath).rows];
      expect(asBefore(before.project, projectNow), `the project's storage after start ${start}`).toEqual(before.project);
      expect(asBefore(before.studio, studioNow), `Studio's database after start ${start}`).toEqual(before.studio);
      // Each key has the address it is for: the project's API of that name, or the app that Studio ships.
      const addresses = Object.fromEntries(studioNow.px_connections!.map((row) => [row.ref, row.saved_for]));
      expect(addresses).toMatchObject({ sec_pets: expect.stringContaining("https://api.pets.example/v1"), con_slack: "catalog" });
    }
    // The second start found nothing left to do.
    expect(opened[1]!.schema).toEqual(opened[0]!.schema);
  });
});
