// Story 16.10: an operator replaces a root key. No stored value is lost at any point: before, during and after the change,
// when it stops halfway, when somebody saves at the same moment, and when a key is wrong or missing.
import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { resolveCaseAConnection, upsertSealedConnection } from "@tangebricks/runtime";
import { deriveProjectSecret } from "@tangebricks/telemetry";
import { ensureStudioD1Schema, type StudioApiEnv } from "../src/blueprint-do.ts";
import { dailyCleanUp } from "../src/daily-clean-up.ts";
import { secretValueHashes } from "../src/deploy-secrets.ts";
import { heldProject, reporterOf, secretsToCallApp } from "../src/project-signing.ts";
import { app as studioApp } from "../src/index.ts";
import { openConnection, openStatusKey, openVaultValue, resealStoredValues, SEALED_COLUMNS } from "../src/root-keys.ts";
import { storedConnectionsFor } from "../src/run-connections.ts";
import { encryptSecretValue } from "../src/secrets-vault.ts";
import { decryptToken } from "../src/security/token-vault.ts";
import { signUpGate } from "../src/sign-up-controls.ts";
import { suspendStatements } from "../src/suspensions.ts";
import { SEALED_BEFORE } from "./sealed-before.ts";

const NO_KEYS = {
  BETTER_AUTH_SECRET: undefined,
  PX_VAULT_KEY: undefined,
  PX_CONN_KEY: undefined,
  PX_TOKEN_KEK: undefined,
  PX_TOKEN_KEK_VERSION: undefined,
  PX_TELEMETRY_SECRET: undefined,
};
const raw = { ...workerEnv, ...NO_KEYS } as unknown as StudioApiEnv;
const db = raw.STUDIO_DB as D1Like;
const { KEYS } = SEALED_BEFORE;
/** A Studio as it was: every key of its own. */
const BEFORE = {
  ...raw,
  BETTER_AUTH_SECRET: KEYS.auth,
  PX_VAULT_KEY: KEYS.vault,
  PX_CONN_KEY: KEYS.conn,
  PX_TOKEN_KEK: KEYS.kek,
  PX_TELEMETRY_SECRET: "test-only telemetry root before",
} as StudioApiEnv;
const NEW = { PX_VAULT_KEY: "test-only vault key after", PX_CONN_KEY: "test-only connection key after", PX_TOKEN_KEK: "test-only token key after" };
const OLD = { PX_VAULT_KEY_OLD: KEYS.vault, PX_CONN_KEY_OLD: KEYS.conn, PX_TOKEN_KEK_OLD: KEYS.kek };
/** The new keys with the old ones beside them, and the new ones alone. */
const DURING: StudioApiEnv = { ...BEFORE, ...NEW, ...OLD };
const AFTER: StudioApiEnv = { ...BEFORE, ...NEW };

const VAULT_TEXT = "vault-value-sealed-before";
const CONNECTION_TOKEN = "xconn-sealed-before";
const TOKEN_TEXT = "cf-token-sealed-before";
const AT = "2026-12-01T00:00:00.000Z";
type Sealed = { ciphertext_b64: string; iv_b64: string };

async function insert(table: string, row: Record<string, unknown>) {
  const names = Object.keys(row);
  await db
    .prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .bind(...Object.values(row))
    .run();
}
const putSecret = (ref: string, sealed: Sealed = SEALED_BEFORE.vault, project = "p") =>
  insert("studio_secret_vault", {
    id: `${project}-${ref}`,
    org_id: "o",
    project_id: project,
    ref,
    kind: "brick_secret",
    label: ref,
    app_or_brick: "x",
    env_scope: "all",
    ...sealed,
    key_hint: "",
    created_by: "u",
    updated_at: AT,
  });
const putConnection = (ref: string, sealed: Sealed = SEALED_BEFORE.connection, project = "p") =>
  insert("px_connections", { ref, project_id: project, app: "slack", auth_type: "bearer", ...sealed });
const putToken = (ref: string, status = "active", more: Record<string, unknown> = SEALED_BEFORE.tokenOfV060) =>
  insert("deploy_tokens", {
    token_ref: ref,
    org_id: "o",
    account_id: "a",
    account_name: "A",
    token_last4: "fore",
    scopes: "[]",
    status,
    ...more,
    created_by: "u",
    created_at: AT,
  });
const putStatusKey = (id: string, sealed: Sealed = SEALED_BEFORE.vault) =>
  insert("connected_projects", {
    id,
    org_id: "o",
    name: id,
    base_url: "https://app.example.com",
    status_key_ciphertext: sealed.ciphertext_b64,
    status_key_iv: sealed.iv_b64,
    status_key_hint: "",
    token_ref: "t",
    dataset: "d",
    created_by: "u",
    created_at: AT,
  });
const putClient = (app: string, sealed: Sealed = SEALED_BEFORE.vault) =>
  insert("studio_oauth_clients", { org_id: "o", app, client_id: "c", ...sealed, updated_by: "u", updated_at: AT });

/** One of everything Studio seals. */
async function putAll() {
  await putSecret("s1");
  await putClient("slack");
  await putStatusKey("cp1");
  await putConnection("c1");
  await putToken("t-v060");
  await putToken("t-main", "active", SEALED_BEFORE.tokenOfMain);
  await putToken("t-expired", "expired");
  await putToken("t-pending", "active", { ...SEALED_BEFORE.tokenOfMain, pending_at: AT });
}
const ALL = 8;

const secretRow = (ref: string) => db.prepare("SELECT ciphertext_b64, iv_b64 FROM studio_secret_vault WHERE ref = ?").bind(ref).first<Sealed>();
const connectionRow = (ref: string) => db.prepare("SELECT ciphertext_b64, iv_b64 FROM px_connections WHERE ref = ?").bind(ref).first<Sealed>();

/** Opens everything putAll put, as the routes do. */
async function readAll(env: StudioApiEnv) {
  const secret = (await secretRow("s1"))!;
  const client = (await db.prepare("SELECT ciphertext_b64, iv_b64 FROM studio_oauth_clients").first<Sealed>())!;
  const status = (await db.prepare("SELECT status_key_ciphertext AS c, status_key_iv AS i FROM connected_projects").first<{ c: string; i: string }>())!;
  const token = (ref: string) => decryptToken(db, ref, { actor: "u", deployId: "d", action: "t" }, env, { allowExpired: true, allowPending: true });
  return [
    await openVaultValue(env, secret.ciphertext_b64, secret.iv_b64),
    await openVaultValue(env, client.ciphertext_b64, client.iv_b64),
    await openStatusKey(env, status.c, status.i),
    (await openConnection(env, (await connectionRow("c1"))!)).accessToken,
    await token("t-v060"),
    await token("t-main"),
    await token("t-expired"),
    await token("t-pending"),
  ];
}
const EXPECTED = [VAULT_TEXT, VAULT_TEXT, VAULT_TEXT, CONNECTION_TOKEN, TOKEN_TEXT, TOKEN_TEXT, TOKEN_TEXT, TOKEN_TEXT];
const everything = async () =>
  JSON.stringify(await Promise.all(SEALED_COLUMNS.map(async ({ table }) => (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results)));

/** STUDIO_DB that does something once, just before the first batch that writes sealed values. */
function beforeFirstWrite(work: () => Promise<unknown>): D1Like {
  let writing = false;
  let done = false;
  return {
    prepare: (sql: string) => {
      if (sql.startsWith("UPDATE")) writing = true;
      return db.prepare(sql);
    },
    batch: async (statements: never[]) => {
      if (writing && !done) {
        done = true;
        await work();
      }
      return db.batch(statements);
    },
  } as unknown as D1Like;
}

beforeEach(async () => {
  await ensureStudioD1Schema(db);
  for (const table of [...SEALED_COLUMNS.map((c) => c.table), "projects", "project_environments", "studio_suspensions"])
    await db.prepare(`DELETE FROM ${table}`).run();
});

describe("reading", () => {
  it("a Studio without a second key reads everything the versions before it sealed", async () => {
    await putAll();
    expect(await readAll(BEFORE)).toEqual(EXPECTED);
  });

  it("reads it with the new key and the old one beside it, and with the new key alone once it is sealed again", async () => {
    await putAll();
    expect(await readAll(DURING)).toEqual(EXPECTED);
    expect(await resealStoredValues(DURING)).toMatchObject({ moved: ALL, left: 0, unreadable: 0, stillNeeded: [] });
    expect(await readAll(DURING)).toEqual(EXPECTED);
    expect(await readAll(AFTER)).toEqual(EXPECTED);
    await expect(readAll(BEFORE)).rejects.toThrow("SECRET_UNREADABLE");
  });

  it("values sealed with a fallback key stay readable when the own key is set later, and move to it", async () => {
    await putSecret("s1", SEALED_BEFORE.vaultWithAuthSecret);
    await putConnection("by-auth", SEALED_BEFORE.connectionWithAuthSecret);
    await putConnection("by-vault", SEALED_BEFORE.connectionWithVaultKey);
    const row = (await secretRow("s1"))!;
    // As before: nothing but BETTER_AUTH_SECRET is set.
    const bare = { ...raw, BETTER_AUTH_SECRET: KEYS.auth } as StudioApiEnv;
    expect(await openVaultValue(bare, row.ciphertext_b64, row.iv_b64)).toBe(VAULT_TEXT);
    expect((await openConnection(bare, (await connectionRow("by-auth"))!)).accessToken).toBe(CONNECTION_TOKEN);
    // Own keys now.
    expect(await openVaultValue(BEFORE, row.ciphertext_b64, row.iv_b64)).toBe(VAULT_TEXT);
    for (const ref of ["by-auth", "by-vault"]) expect((await openConnection(BEFORE, (await connectionRow(ref))!)).accessToken).toBe(CONNECTION_TOKEN);
    expect(await resealStoredValues(BEFORE, 0)).toMatchObject({ left: 3, stillNeeded: ["BETTER_AUTH_SECRET", "PX_VAULT_KEY"] });
    expect(await resealStoredValues(BEFORE)).toMatchObject({ moved: 3, left: 0, stillNeeded: [] });
    // Now BETTER_AUTH_SECRET and PX_VAULT_KEY can be replaced without the connections noticing.
    const later = { ...BEFORE, BETTER_AUTH_SECRET: "another one", PX_VAULT_KEY: "another one too" };
    for (const ref of ["by-auth", "by-vault"]) expect((await openConnection(later, (await connectionRow(ref))!)).accessToken).toBe(CONNECTION_TOKEN);
  });

  it("BETTER_AUTH_SECRET was replaced where it sealed the vault: its old text as PX_VAULT_KEY_OLD opens the values again", async () => {
    await putSecret("s1", SEALED_BEFORE.vaultWithAuthSecret);
    await putConnection("c1", SEALED_BEFORE.connectionWithAuthSecret);
    const replaced = { ...raw, BETTER_AUTH_SECRET: "test-only auth secret after" } as StudioApiEnv;
    expect(await resealStoredValues(replaced)).toMatchObject({ moved: 0, unreadable: 2 });
    expect(await resealStoredValues({ ...replaced, PX_VAULT_KEY_OLD: KEYS.auth })).toMatchObject({ moved: 2, unreadable: 0 });
    const row = (await secretRow("s1"))!;
    expect(await openVaultValue(replaced, row.ciphertext_b64, row.iv_b64)).toBe(VAULT_TEXT);
    expect((await openConnection(replaced, (await connectionRow("c1"))!)).accessToken).toBe(CONNECTION_TOKEN);
  });
});

describe("a wrong or missing key", () => {
  it("gives an error that says so, changes nothing, and everything is back with the right key", async () => {
    await putAll();
    const was = await everything();
    const wrong = { ...AFTER, PX_VAULT_KEY_OLD: "not it", PX_CONN_KEY_OLD: "not it", PX_TOKEN_KEK_OLD: "not it" };
    const missing = { ...raw } as StudioApiEnv;
    for (const env of [wrong, AFTER, missing]) {
      expect(await resealStoredValues(env)).toMatchObject({ moved: 0, left: 0, unreadable: ALL, stillNeeded: [] });
      expect(await everything()).toBe(was);
    }
    const row = (await secretRow("s1"))!;
    await expect(openVaultValue(wrong, row.ciphertext_b64, row.iv_b64)).rejects.toThrow("SECRET_UNREADABLE");
    await expect(openVaultValue(missing, row.ciphertext_b64, row.iv_b64)).rejects.toThrow("Missing required secret PX_VAULT_KEY");
    await expect(openConnection(wrong, (await connectionRow("c1"))!)).rejects.toThrow("SECRET_UNREADABLE");
    await expect(decryptToken(db, "t-v060", { actor: "u", deployId: "d", action: "t" }, wrong)).rejects.toMatchObject({ code: "TOKEN_TAMPERED" });
    await expect(decryptToken(db, "t-v060", { actor: "u", deployId: "d", action: "t" }, { ...wrong, PX_TOKEN_KEK_VERSION: "2" })).rejects.toMatchObject({
      code: "KEK_VERSION_NOT_FOUND",
    });
    expect(await readAll(DURING)).toEqual(EXPECTED);
  });

  it("an old key is still needed when the new one is missing: it is all that opens the values", async () => {
    await putAll();
    const was = await everything();
    // BETTER_AUTH_SECRET is not set either, so nothing takes the place of a missing key.
    expect(await resealStoredValues({ ...raw, ...OLD })).toMatchObject({ moved: 0, left: ALL, unreadable: 0, stillNeeded: Object.keys(OLD).sort() });
    expect(await everything()).toBe(was);
  });

  it("one value nobody can open is counted and does not hold up the others", async () => {
    await putSecret("broken", { ciphertext_b64: "%%%", iv_b64: SEALED_BEFORE.vault.iv_b64 });
    await putAll();
    const report = await resealStoredValues(DURING);
    expect(report).toMatchObject({ moved: ALL, left: 0, unreadable: 1 });
    expect(report.tables.studio_secret_vault).toEqual({ moved: 1, left: 0, unreadable: 1 });
    expect((await secretRow("broken"))!.ciphertext_b64).toBe("%%%");
  });
});

describe("sealing again", () => {
  it("goes in steps: a step that stopped is continued, and the count is right at every point", async () => {
    // More rows than one read holds, in the first table.
    for (let i = 0; i < 205; i++) await putSecret(`many-${i}`);
    await putAll();
    const total = 205 + ALL;
    expect(await resealStoredValues(DURING, 0)).toMatchObject({ moved: 0, left: total });
    expect(await resealStoredValues(DURING, 203)).toMatchObject({
      moved: 203,
      left: total - 203,
      stillNeeded: ["PX_CONN_KEY_OLD", "PX_TOKEN_KEK_OLD", "PX_VAULT_KEY_OLD"],
    });
    expect(await readAll(DURING)).toEqual(EXPECTED);
    expect(await resealStoredValues(DURING)).toMatchObject({ moved: total - 203, left: 0, stillNeeded: [] });
    expect(await resealStoredValues(DURING)).toEqual({ moved: 0, left: 0, unreadable: 0, stillNeeded: [], tables: {} });
    expect(await readAll(AFTER)).toEqual(EXPECTED);
  });

  it("a run that breaks off between two tables leaves everything readable", async () => {
    await putAll();
    let batches = 0;
    const breaking = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (statements: never[]) => {
        if (++batches === 3) throw new Error("D1 is down");
        return db.batch(statements);
      },
    } as unknown as D1Like;
    await expect(resealStoredValues({ ...DURING, STUDIO_DB: breaking })).rejects.toThrow("D1 is down");
    expect(await readAll(DURING)).toEqual(EXPECTED);
    expect(await resealStoredValues(DURING)).toMatchObject({ moved: ALL - 2, left: 0 });
    expect(await readAll(AFTER)).toEqual(EXPECTED);
  });

  it("two at once write the same thing", async () => {
    await putAll();
    await Promise.all([resealStoredValues(DURING), resealStoredValues(DURING), resealStoredValues(DURING)]);
    expect(await readAll(AFTER)).toEqual(EXPECTED);
    expect(await resealStoredValues(DURING, 0)).toMatchObject({ left: 0, unreadable: 0 });
  });

  it("a value saved at the same moment stays, also by a Studio that still has the old key, and is counted as left", async () => {
    await putSecret("s1");
    const late = await encryptSecretValue("saved-meanwhile", KEYS.vault);
    const save = () => db.prepare("UPDATE studio_secret_vault SET ciphertext_b64 = ?, iv_b64 = ? WHERE ref = 's1'").bind(late.ciphertextB64, late.ivB64).run();
    expect(await resealStoredValues({ ...DURING, STUDIO_DB: beforeFirstWrite(save) })).toMatchObject({ moved: 0, left: 1, stillNeeded: ["PX_VAULT_KEY_OLD"] });
    expect(await resealStoredValues(DURING)).toMatchObject({ moved: 1, left: 0 });
    const row = (await secretRow("s1"))!;
    expect(await openVaultValue(AFTER, row.ciphertext_b64, row.iv_b64)).toBe("saved-meanwhile");
  });

  it("a deleted value does not come back", async () => {
    await putSecret("s1");
    const gone = beforeFirstWrite(() => db.prepare("DELETE FROM studio_secret_vault").run());
    expect(await resealStoredValues({ ...DURING, STUDIO_DB: gone })).toMatchObject({ moved: 0, left: 1 });
    expect(await secretRow("s1")).toBeNull();
    expect(await resealStoredValues(DURING, 0)).toMatchObject({ left: 0 });
  });

  it("a sign-in that is renewed while its row is sealed again keeps its new tokens: the refresh token works only once", async () => {
    const saved = { accessToken: "access-1", refreshToken: "refresh-1", tokenUrl: "https://oauth.example.test/token" };
    await upsertSealedConnection(db, { ref: "oauth", projectId: "p", app: "slack", authType: "oauth2", credentials: saved, expiresAt: 1 }, KEYS.conn);
    const used: string[] = [];
    // A Studio of the version before is in the middle of the renewal when the key changes.
    const fetcher = async (_url: unknown, init?: RequestInit) => {
      used.push(new URLSearchParams(String(init?.body)).get("refresh_token")!);
      expect(await resealStoredValues(DURING)).toMatchObject({ moved: 1 });
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
    };
    const options = { db, workspaceId: "default", projectId: "p", connKey: KEYS.conn, oauthFetcher: fetcher } as unknown as Parameters<
      typeof resolveCaseAConnection
    >[1];
    expect(await resolveCaseAConnection("oauth", options)).toMatchObject({ accessToken: "access-2" });
    expect(used).toEqual(["refresh-1"]);
    // Saved with the old key, so the next count finds it.
    expect(await resealStoredValues(DURING)).toMatchObject({ moved: 1, left: 0 });
    expect(await openConnection(AFTER, (await connectionRow("oauth"))!)).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  });

  it("a run opens the project's connections with the new key alone, so they are sealed again first, and no others are", async () => {
    await insert("projects", { project_id: "p", org_id: "o", semantic_hash: "h", updated_at: AT, unique_id: "uid" });
    await putConnection("c1");
    await putConnection("other", SEALED_BEFORE.connection, "q");
    const secrets = new Set<string>();
    const { bindings } = await storedConnectionsFor(DURING, await heldProject(db, "p", "o"), "preview", secrets);
    expect(secrets).toContain(CONNECTION_TOKEN);
    expect(bindings.PX_CONN_KEY).toBe(NEW.PX_CONN_KEY);
    const options = { db, workspaceId: "default", projectId: "p", connKey: NEW.PX_CONN_KEY } as Parameters<typeof resolveCaseAConnection>[1];
    expect(await resolveCaseAConnection("c1", options)).toMatchObject({ accessToken: CONNECTION_TOKEN });
    expect(await connectionRow("other")).toEqual(SEALED_BEFORE.connection);
  });

  it("knows every table of Studio's database that has a sealed column", async () => {
    const tables = await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all<{ name: string; sql: string }>();
    const sealed = tables.results!.filter(({ sql }) => /cipher|wrapped|sealed|encrypted|_iv\b|\biv\b|iv_b64/i.test(sql)).map(({ name }) => name);
    expect(sealed.sort()).toEqual(SEALED_COLUMNS.map((c) => c.table).sort());
  });
});

describe("the daily clean-up", () => {
  it("seals again while an old key is set, and does not read a stored value otherwise", async () => {
    // What belongs to no project is deleted by the clean-up, and so is a connection nobody finished.
    await insert("projects", { project_id: "p", org_id: "o", semantic_hash: "h", updated_at: AT });
    await putAll();
    await db.prepare("UPDATE deploy_tokens SET pending_at = NULL").run();
    const read: string[] = [];
    const watched = { prepare: (sql: string) => (read.push(sql), db.prepare(sql)), batch: (s: never[]) => db.batch(s) } as unknown as D1Like;
    expect((await dailyCleanUp({ ...BEFORE, STUDIO_DB: watched })).keys).toBeUndefined();
    expect(read.filter((sql) => /^\s*SELECT.*(studio_secret_vault|px_connections|wrapped_dek)/s.test(sql))).toEqual([]);
    const report = await dailyCleanUp(DURING);
    expect(report).toMatchObject({ keys: { moved: ALL, left: 0, unreadable: 0 }, failed: [] });
    expect(await readAll(AFTER)).toEqual(EXPECTED);
  });
});

describe("the operator's routes", () => {
  const ORIGIN = "https://studio.example.com";
  async function call(env: StudioApiEnv, token: string | null, method: string, path: string, body?: unknown) {
    const res = await studioApp.fetch(
      new Request(ORIGIN + path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, body: JSON.parse(text || "null") as Record<string, any> };
  }
  const signUp = async (env: StudioApiEnv) => {
    const email = `keys-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const res = await call(env, null, "POST", "/api/auth/signup", { email, password: "correct-horse-battery", displayName: "Keys" });
    expect(res.status, res.text).toBe(201);
    return { email, id: res.body.user.id as string, token: res.body.token as string, cookie: res.headers.get("set-cookie") };
  };

  it("count and move for an operator only, with a line in the operator log and never a key or a value", async () => {
    await putAll();
    const operator = await signUp(DURING);
    const other = await signUp(DURING);
    const env = { ...DURING, PX_PLATFORM_OPERATORS: operator.id };
    const logged = vi.spyOn(console, "log");
    const was = await everything();
    for (const [method, path] of [
      ["GET", "/api/admin/keys"],
      ["POST", "/api/admin/keys/reseal"],
    ] as const) {
      expect((await call(env, null, method, path)).status).toBe(401);
      expect((await call(env, other.token, method, path)).status).toBe(403);
    }
    // Between the two commands: the old key has its second name, and is still the current one.
    const between = await call({ ...BEFORE, ...OLD, PX_PLATFORM_OPERATORS: operator.id }, operator.token, "GET", "/api/admin/keys");
    expect(between.body).toMatchObject({ left: 0, notNeeded: [], notReplacedYet: Object.keys(OLD) });
    // The same where a fallback key seals: its text has the second name, and the own key is not set yet.
    const fallback = { ...raw, BETTER_AUTH_SECRET: KEYS.auth, PX_VAULT_KEY_OLD: KEYS.auth, PX_PLATFORM_OPERATORS: operator.id } as StudioApiEnv;
    const early = await call(fallback, operator.token, "GET", "/api/admin/keys");
    expect(early.body).toMatchObject({ notNeeded: [], notReplacedYet: ["PX_VAULT_KEY_OLD"] });
    const counted = await call(env, operator.token, "GET", "/api/admin/keys");
    expect(counted.body).toMatchObject({ moved: 0, left: ALL, notNeeded: [] });
    expect(await everything()).toBe(was);

    const moved = await call(env, operator.token, "POST", "/api/admin/keys/reseal");
    expect(moved.body).toMatchObject({
      moved: ALL,
      left: 0,
      unreadable: 0,
      stillNeeded: [],
      notNeeded: Object.keys(OLD),
    });
    const log = await db
      .prepare("SELECT * FROM studio_audit_logs WHERE action = 'operator.reseal' AND actor_id = ? ORDER BY ts, status")
      .bind(operator.id)
      .all();
    expect(log.results!.map((row) => (row as { status: string }).status).sort()).toEqual(["started", "succeeded"]);
    const said = [counted.text, moved.text, JSON.stringify(log.results), JSON.stringify(logged.mock.calls)].join("\n");
    for (const secret of [...Object.values(KEYS), ...Object.values(NEW), VAULT_TEXT, CONNECTION_TOKEN, TOKEN_TEXT, SEALED_BEFORE.vault.ciphertext_b64])
      expect(said).not.toContain(secret);
  });

  it("a new BETTER_AUTH_SECRET ends the sessions of browsers; a session token sent as a bearer goes on until its end", async () => {
    const person = await signUp(BEFORE);
    const signIn = await call(BEFORE, null, "POST", "/api/auth/login", { email: person.email, password: "correct-horse-battery" });
    const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toContain("=");
    const me = async (env: StudioApiEnv, headers: Record<string, string>) =>
      (await studioApp.fetch(new Request(`${ORIGIN}/api/orgs`, { headers }), env)).status;
    const replaced = { ...BEFORE, BETTER_AUTH_SECRET: "test-only auth secret after" };
    expect(await me(BEFORE, { cookie })).toBe(200);
    expect(await me(replaced, { cookie })).toBe(401);
    expect(await me(replaced, { authorization: `Bearer ${person.token}` })).toBe(200);
  });
});

describe("a new BETTER_AUTH_SECRET and a suspended address", () => {
  it("the address is free for a new account until the person is suspended once more", async () => {
    const target = { kind: "person" as const, id: "gone", email: "gone@example.com" };
    const by = { operatorId: "op", reason: "r", at: AT };
    await db.batch(await suspendStatements(BEFORE, target, by));
    const kept = async (env: StudioApiEnv) => {
      const gate = signUpGate(env, "https://studio.example.com") as unknown as {
        init: () => { options: { databaseHooks: { user: { create: { before: (user: { email: string }) => Promise<unknown> } } } } };
      };
      return gate
        .init()
        .options.databaseHooks.user.create.before({ email: target.email })
        .then(
          () => "free",
          () => "refused",
        );
    };
    const replaced = { ...BEFORE, BETTER_AUTH_SECRET: "test-only auth secret after" };
    expect(await kept(BEFORE)).toBe("refused");
    expect(await kept(replaced)).toBe("free");
    await db.batch(await suspendStatements(replaced, target, by));
    expect(await kept(replaced)).toBe("refused");
  });
});

describe("a new PX_TELEMETRY_SECRET", () => {
  const root = BEFORE.PX_TELEMETRY_SECRET!;
  const next = "test-only telemetry root after";
  const during = { ...BEFORE, PX_TELEMETRY_SECRET: next, PX_TELEMETRY_SECRET_OLD: root };
  const name = "app:before-uid";
  const deployed = async (rootSecret: string, of = name) => {
    const secret = await deriveProjectSecret(rootSecret, of, "control-plane");
    const webhook = await deriveProjectSecret(rootSecret, of, "telemetry-webhook");
    const secretHashes = await secretValueHashes(rootSecret, "app", "preview", { PX_TELEMETRY_SECRET: secret, PX_TELEMETRY_WEBHOOK_SECRET: webhook });
    await db.prepare("DELETE FROM project_environments").run();
    await insert("project_environments", {
      project_id: "app",
      org_id: "o",
      env_name: "preview",
      account_id: "a",
      account_name: "A",
      token_ref: "t",
      deployed_rev: 1,
      deployed_state_json: JSON.stringify({ secretHashes }),
      updated_at: AT,
    });
    return { secret, webhook };
  };
  beforeEach(() => insert("projects", { project_id: "app", org_id: "o", semantic_hash: "h", updated_at: AT, unique_id: "before-uid" }));

  it("without the old one Studio refuses an app's reports until it is deployed again; with it nothing stops", async () => {
    // Deployed by this version, and by one that made the secrets from the name alone.
    for (const of of [name, "app"]) {
      const app = await deployed(root, of);
      const signed = async (secret: string) => secret === app.webhook;
      expect(await reporterOf(BEFORE, "app", signed)).toMatchObject({ project: "app" });
      expect(await reporterOf({ ...BEFORE, PX_TELEMETRY_SECRET: next }, "app", signed)).toBeNull();
      expect(await secretsToCallApp({ ...BEFORE, PX_TELEMETRY_SECRET: next }, "app", "o", "preview")).not.toContain(app.secret);
      expect(await reporterOf(during, "app", signed)).toMatchObject({ project: "app" });
      const tried = await secretsToCallApp(during, "app", "o", "preview");
      expect(tried[0]).toBe(await deriveProjectSecret(next, name, "control-plane"));
      expect(tried).toContain(app.secret);
    }
    expect(await reporterOf(during, "app", async () => false)).toBeNull();
  });

  it("counts the apps that may still hold the old one", async () => {
    const { appsToDeployAgain } = await import("../src/project-signing.ts");
    await deployed(root);
    expect(await appsToDeployAgain(BEFORE)).toBeNull();
    expect(await appsToDeployAgain(during)).toBe(1);
    await deployed(next);
    expect(await appsToDeployAgain(during)).toBe(0);
    // A deploy began to change the app and was not recorded: what it holds is not known, also when it was the first one.
    const claim = { project_id: "app", env_name: "preview", account_id: "a", org_id: "o", deploy_id: "d", lease_until: AT, changed_since: AT };
    await insert("environment_deploy_claims", claim);
    expect(await appsToDeployAgain(during)).toBe(1);
    await db.prepare("UPDATE project_environments SET deployed_rev = NULL, deployed_state_json = NULL").run();
    expect(await appsToDeployAgain(during)).toBe(1);
    await db.prepare("DELETE FROM environment_deploy_claims").run();
    expect(await appsToDeployAgain(during)).toBe(0);
    await db.prepare("UPDATE project_environments SET deployed_rev = 1").run();
    // A record that does not say is not a yes.
    for (const state of [null, "not json", "{}"]) {
      await db.prepare("UPDATE project_environments SET deployed_state_json = ?").bind(state).run();
      expect(await appsToDeployAgain(during)).toBe(1);
    }
  });
});
