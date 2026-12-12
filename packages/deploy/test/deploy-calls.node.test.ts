import { describe, expect, test } from "vitest";
import { createByocProvisioner, createHttpCloudflareApiClient } from "../src/index.ts";
import type { CloudflareApiClient, DeployTarget, HttpCloudflareApiClient } from "../src/index.ts";
import { createRequestBudget } from "../src/provisioner/index.ts";
import { BATCH_LIMITS, migrationsBatches, packBatches } from "../src/d1-deploy-sql.ts";
import { createFakeCloudflare } from "./support/fake-cloudflare.ts";

// Story 11.26: fewer Cloudflare calls per deploy. One fixture deploy (migrations, graphs, schedules, a queue, secrets) runs on
// the real HTTP client twice, against two identical fake accounts: as Studio runs it now (one client per request that keeps
// its reads, batched D1 writes) and item by item (the writes one call each, every read asked again: the old shape). Both must
// leave the same account behind; the new one must make far fewer calls and take less time when every call costs latency.

const TOKEN = "cfut_DeployCallsTokenaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const GROUPS = ["Account Settings Read", "Workers Scripts Write", "D1 Write", "Queues Write"];
const target: DeployTarget = { type: "byoc", accountId: ACCOUNT, tokenRef: "tok_calls_reference", envName: "preview" };
const SCRIPT = "px-calls-preview";
const DB = "px-calls-preview-db";
/** Values that must never show in a call log, a result or a request path. */
const SECRET_ONE = "secret-value-one-6f1d2a9b7c";
const SECRET_TWO = "secret-value-two-0e8c4b1f3d";
const SECRET_ONE_NEW = "secret-value-one-new-91ab77";

const MIGRATIONS = [
  { name: "0001_items.sql", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL);", sha256: "m1" },
  { name: "0002_tags.sql", sql: "CREATE TABLE tags (id TEXT PRIMARY KEY, item_id TEXT NOT NULL);\nCREATE INDEX tags_item ON tags (item_id);", sha256: "m2" },
  { name: "0003_notes.sql", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT);", sha256: "m3" },
];
const code = (v: string) => `export default { fetch() { return new Response(${JSON.stringify(v)}); } };`;

/** A client with no batched writes (item by item, as before story 11.26). */
const itemByItem = (cp: HttpCloudflareApiClient): CloudflareApiClient =>
  new Proxy(cp, { get: (t, k) => (k === "applyDatabaseMigrations" || k === "writeDeployRecords" ? undefined : Reflect.get(t, k)) });

function world(opts: { keepReads: boolean; latencyMs?: number }) {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenGroups: GROUPS });
  const sleep = async () => {};
  const latency = opts.latencyMs ?? 0;
  const fetch = async (r: Request) => {
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
    return fake.fetch(r);
  };
  const http = createHttpCloudflareApiClient({ fetch, sleep, budgetFor: () => createRequestBudget({ sleep }), keepReads: opts.keepReads });
  const cp = opts.keepReads ? http : itemByItem(http);
  const apply = (version: string, extra: Record<string, unknown> = {}) =>
    createByocProvisioner({ apiClient: cp, resolveToken: async () => TOKEN }).apply({
      target,
      project: "calls",
      buildHash: `build_${version}`,
      codeHash: `code_${version}`,
      graphHash: `graph_${version}`,
      bundle: { code: code(version), sha256: `code_${version}` },
      migrations: MIGRATIONS,
      queues: ["px-calls-jobs"],
      cronTriggers: ["*/5 * * * *"],
      schedules: ["*/5 * * * *"],
      graphs: { wf_one: JSON.stringify({ id: "wf_one", v: version }), wf_two: JSON.stringify({ id: "wf_two", v: version }) },
      secrets: {},
      uploadSecrets: { API_KEY: SECRET_ONE, POC_ACCESS_KEY: SECRET_TWO },
      ...extra,
    } as never);
  return { fake, http, cp, apply };
}

/** What a deploy leaves in the account, without timestamps. */
async function endState(w: ReturnType<typeof world>) {
  const script = await w.http.getScript(ACCOUNT, TOKEN, SCRIPT);
  return {
    tables: w.fake.state().databases.find((d) => d.name === DB)?.tables,
    migrations: w.fake.rows(DB, "SELECT name, sha256 FROM _projectx_migrations ORDER BY rowid"),
    graphs: w.fake.rows(DB, "SELECT workspace_id, id, graph FROM poc_graphs ORDER BY id"),
    state: w.fake.rows(DB, "SELECT key, value FROM _projectx_studio_state ORDER BY key"),
    bindings: w.fake
      .state()
      .scripts.find((s) => s.name === SCRIPT)
      ?.bindingTypes.sort(),
    crons: script?.cronTriggers,
    secrets: { API_KEY: w.fake.secretOf(SCRIPT, "API_KEY"), POC_ACCESS_KEY: w.fake.secretOf(SCRIPT, "POC_ACCESS_KEY") },
    queues: w.fake.queues().map((q) => q.name),
  };
}

const actionsOf = (r: { appliedActions: Array<{ kind: string; name: string; action: string }> }) =>
  r.appliedActions.map((a) => `${a.kind}:${a.name}:${a.action}`);

describe("story 11.26: a deploy's Cloudflare calls", () => {
  test("a first deploy makes far fewer calls than item by item, takes less time, and leaves the same account", async () => {
    const now = world({ keepReads: true, latencyMs: 15 });
    const before = world({ keepReads: false, latencyMs: 15 });
    let t = performance.now();
    const a = await now.apply("v1");
    const nowMs = performance.now() - t;
    t = performance.now();
    const b = await before.apply("v1");
    const beforeMs = performance.now() - t;

    const nowCalls = now.fake.requests.length;
    const beforeCalls = before.fake.requests.length;
    console.log(
      `story 11.26 fixture deploy: ${nowCalls} calls in ${nowMs.toFixed(0)} ms, item by item ${beforeCalls} calls in ${beforeMs.toFixed(0)} ms (15 ms a call)`,
    );
    expect(nowCalls).toBeLessThanOrEqual(17);
    expect(nowCalls).toBeLessThan(beforeCalls * 0.6);
    expect(nowMs).toBeLessThan(beforeMs);
    // every pending migration in one /query, the graphs and schedules in one more, the deploy-state record last on its own
    const queries = now.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/query"));
    expect(queries).toHaveLength(4); // the new database's tables, the migrations, the graphs and schedules, the state
    // the queue list is read once, the account's databases once, the subdomain once
    expect(now.fake.requests.filter((r) => r.method === "GET" && r.path.endsWith("/queues"))).toHaveLength(1);
    expect(now.fake.requests.filter((r) => r.method === "GET" && r.path.endsWith("/d1/database"))).toHaveLength(1);
    expect(now.fake.requests.filter((r) => r.path.endsWith("/workers/subdomain"))).toHaveLength(1);
    // no secret is put on its own: both ride on the upload
    expect(now.fake.requests.filter((r) => r.path.includes("/secrets"))).toEqual([]);

    expect(actionsOf(a)).toEqual(actionsOf(b));
    expect(a.uploadedSecrets).toEqual(b.uploadedSecrets);
    expect(await endState(now)).toEqual(await endState(before));
    expect((await endState(now)).secrets).toEqual({ API_KEY: SECRET_ONE, POC_ACCESS_KEY: SECRET_TWO });
  });

  test("a redeploy with new code, a new migration and new graphs also leaves the same account, in fewer calls", async () => {
    const now = world({ keepReads: true });
    const before = world({ keepReads: false });
    const extra = { migrations: [...MIGRATIONS, { name: "0004_more.sql", sql: "ALTER TABLE items ADD COLUMN done INTEGER;", sha256: "m4" }] };
    for (const w of [now, before]) await w.apply("v1");
    const n0 = now.fake.requests.length;
    const b0 = before.fake.requests.length;
    const a = await now.apply("v2", extra);
    const b = await before.apply("v2", extra);
    const nowCalls = now.fake.requests.length - n0;
    const beforeCalls = before.fake.requests.length - b0;
    console.log(`story 11.26 fixture redeploy: ${nowCalls} calls, item by item ${beforeCalls}`);
    expect(nowCalls).toBeLessThan(beforeCalls);
    expect(actionsOf(a)).toEqual(actionsOf(b));
    expect(await endState(now)).toEqual(await endState(before));
    expect(now.fake.rows(DB, "SELECT name FROM _projectx_migrations ORDER BY rowid").map((r) => r.name)).toEqual([
      "0001_items.sql",
      "0002_tags.sql",
      "0003_notes.sql",
      "0004_more.sql",
    ]);
  });

  test("migrations apply all or nothing: a failing one leaves none of the batch applied, nothing uploaded, and a fixed redeploy applies all", async () => {
    const broken = [...MIGRATIONS.slice(0, 1), { name: "0002_bad.sql", sql: "INSERT INTO no_such_table (id) VALUES ('x');", sha256: "bad" }, MIGRATIONS[2]!];
    const now = world({ keepReads: true });
    await expect(now.apply("v1", { migrations: broken })).rejects.toThrow();
    expect(now.fake.rows(DB, "SELECT name FROM _projectx_migrations")).toEqual([]);
    const tables = now.fake.state().databases.find((d) => d.name === DB)!.tables;
    expect(tables).not.toContain("items"); // the first migration of the batch did not stay
    expect(tables).not.toContain("notes");
    expect(now.fake.state().scripts.find((s) => s.name === SCRIPT)).toBeUndefined(); // nothing uploaded after a failed migration
    expect(now.fake.rows(DB, "SELECT key FROM _projectx_studio_state")).toEqual([]);

    // item by item, the migrations before the failing one stayed (the old behaviour the batch replaces)
    const before = world({ keepReads: false });
    await expect(before.apply("v1", { migrations: broken })).rejects.toThrow();
    expect(before.fake.rows(DB, "SELECT name FROM _projectx_migrations").map((r) => r.name)).toEqual(["0001_items.sql"]);

    await now.apply("v1");
    expect(now.fake.rows(DB, "SELECT name FROM _projectx_migrations ORDER BY rowid").map((r) => r.name)).toEqual(MIGRATIONS.map((m) => m.name));
  });

  test("secrets: a changed one rides on the upload, one not carried keeps its value, and no value is ever in a log or a result", async () => {
    const w = world({ keepReads: true });
    const first = await w.apply("v1");
    expect(first.uploadedSecrets?.sort()).toEqual(["API_KEY", "POC_ACCESS_KEY"]);

    // new code and a new value for API_KEY: the upload carries API_KEY only; POC_ACCESS_KEY is kept by the upload
    const changed = await w.apply("v2", { uploadSecrets: { API_KEY: SECRET_ONE_NEW, POC_ACCESS_KEY: SECRET_TWO }, changedUploadSecrets: ["API_KEY"] });
    expect(changed.uploadedSecrets).toEqual(["API_KEY"]);
    expect(w.fake.secretOf(SCRIPT, "API_KEY")).toBe(SECRET_ONE_NEW);
    expect(w.fake.secretOf(SCRIPT, "POC_ACCESS_KEY")).toBe(SECRET_TWO);
    const newest = w.fake.state().scripts.find((s) => s.name === SCRIPT)!.versionIds[0]!;
    expect(w.fake.versionSecretEnv(SCRIPT, newest)).toEqual({ API_KEY: SECRET_ONE_NEW, POC_ACCESS_KEY: SECRET_TWO });

    // a redeploy that carries nothing (new code, no changed value) wipes nothing
    const plain = await w.apply("v3", { uploadSecrets: { API_KEY: SECRET_ONE_NEW, POC_ACCESS_KEY: SECRET_TWO } });
    expect(plain.uploadedSecrets).toBeUndefined();
    const latest = w.fake.state().scripts.find((s) => s.name === SCRIPT)!.versionIds[0]!;
    expect(w.fake.versionSecretEnv(SCRIPT, latest)).toEqual({ API_KEY: SECRET_ONE_NEW, POC_ACCESS_KEY: SECRET_TWO });

    // a changed value with no new code is not an upload: it is left to the caller's secret put, as before
    const noUpload = await w.apply("v3", { uploadSecrets: { API_KEY: "another-value-77", POC_ACCESS_KEY: SECRET_TWO }, changedUploadSecrets: ["API_KEY"] });
    expect(noUpload.uploadedSecrets).toBeUndefined();
    expect(w.fake.secretOf(SCRIPT, "API_KEY")).toBe(SECRET_ONE_NEW);

    expect(w.fake.requests.filter((r) => r.path.includes("/secrets"))).toEqual([]);
    const recorded = JSON.stringify([w.http.calls, w.http.httpCalls, first, changed, plain, noUpload, w.fake.requests]);
    for (const value of [SECRET_ONE, SECRET_TWO, SECRET_ONE_NEW, "another-value-77"]) expect(recorded).not.toContain(value);
  });

  test("a client that keeps no reads (the default) still asks Cloudflare every time, so a long-lived client sees changes made elsewhere", async () => {
    const w = world({ keepReads: false });
    await w.apply("v1");
    const n = w.fake.requests.length;
    await w.http.getWorkersSubdomain!(ACCOUNT, TOKEN);
    await w.http.getWorkersSubdomain!(ACCOUNT, TOKEN);
    await w.http.listScriptVersionIds!(ACCOUNT, TOKEN, SCRIPT);
    await w.http.listScriptVersionIds!(ACCOUNT, TOKEN, SCRIPT);
    expect(w.fake.requests.length - n).toBe(4);
  });

  // Hot apply: the same code, new graphs (and new Cron Triggers): no upload, the graphs and schedule rows in one write.
  const hotApply = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) =>
    w.apply("v1", {
      graphHash: "graph_hot",
      graphs: { wf_one: JSON.stringify({ id: "wf_one", v: "hot" }), wf_three: JSON.stringify({ id: "wf_three" }) },
      cronTriggers: ["0 * * * *"],
      schedules: ["0 * * * *"],
      ...extra,
    });

  test("a hot apply on the real client leaves the same account as item by item, Cron Triggers included", async () => {
    for (const graphs of [undefined, {}] as const) {
      const now = world({ keepReads: true });
      const before = world({ keepReads: false });
      for (const w of [now, before]) await w.apply("v1");
      const n0 = now.fake.requests.length;
      const b0 = before.fake.requests.length;
      const a = await hotApply(now, graphs ? { graphs } : {});
      const b = await hotApply(before, graphs ? { graphs } : {});
      expect(a.action).toBe("hot_apply_graphs");
      expect(b.action).toBe("hot_apply_graphs");
      expect(now.fake.requests.length - n0).toBeLessThanOrEqual(before.fake.requests.length - b0);
      expect(actionsOf(a)).toEqual(actionsOf(b));
      const end = await endState(now);
      expect(end).toEqual(await endState(before));
      expect(end.crons).toEqual(["0 * * * *"]);
      expect(end.state).toContainEqual({ key: "graph_hash", value: "graph_hot" });
      if (graphs) expect(end.graphs.map((g) => g.id)).toContain("__workflows__"); // the marker when there are no graphs
    }
  });

  test("a hot apply whose graph write fails changes no Cron Trigger and records no state (as before)", async () => {
    for (const keepReads of [true, false]) {
      const w = world({ keepReads });
      await w.apply("v1");
      w.fake.fail({
        when: (method, path) => method === "POST" && path.endsWith("/query"),
        times: 1,
        respond: { status: 400, body: { success: false, errors: [{ code: 7500, message: "simulated" }] } },
      });
      await expect(hotApply(w)).rejects.toThrow();
      const end = await endState(w);
      expect(end.crons).toEqual(["*/5 * * * *"]);
      expect(end.state).toContainEqual({ key: "graph_hash", value: "graph_v1" });
    }
  });

  test("the deploy-state record lands only after the step is emitted: a failing step leaves it unwritten", async () => {
    const failOn = (name: string) => async (step: { stepName: string }) => {
      if (step.stepName === name) throw new Error("the step could not be recorded");
    };
    // full path, first deploy
    const first = world({ keepReads: true });
    await expect(first.apply("v1", { onStep: failOn("workflow_graphs") })).rejects.toThrow("the step could not be recorded");
    expect(first.fake.rows(DB, "SELECT key FROM _projectx_studio_state WHERE key = 'build_hash'")).toEqual([]);
    // hot apply
    const hot = world({ keepReads: true });
    await hot.apply("v1");
    await expect(hotApply(hot, { onStep: failOn("workflow_graphs") })).rejects.toThrow("the step could not be recorded");
    expect(hot.fake.rows(DB, "SELECT value FROM _projectx_studio_state WHERE key = 'graph_hash'")).toEqual([{ value: "graph_v1" }]);
  });

  test("batches stay under the limits: a large migration set is split, a migration is never split from its ledger row", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({
      name: `${String(i + 1).padStart(4, "0")}_t.sql`,
      sql: `CREATE TABLE t${i} (id TEXT PRIMARY KEY);`,
      sha256: `h${i}`,
    }));
    const batches = migrationsBatches(many, "2026-12-10T00:00:00.000Z");
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(BATCH_LIMITS.statements);
      const ledger = batch.filter((st) => st.sql.startsWith("INSERT INTO _projectx_migrations"));
      const creates = batch.filter((st) => st.sql.startsWith("CREATE TABLE t"));
      expect(ledger.length).toBe(creates.length); // each migration with its own ledger row
    }
    // a group bigger than the limits goes alone, whole; groups keep their order
    const big = [{ sql: "x".repeat(300 * 1024) }];
    expect(packBatches([], [[{ sql: "a" }], big, [{ sql: "b" }]]).map((b) => b.map((st) => st.sql.length))).toEqual([[1], [300 * 1024], [1]]);

    const w = world({ keepReads: true });
    await w.apply("v1", { migrations: many });
    const queries = w.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/query"));
    expect(queries.length).toBe(1 + batches.length + 2); // the new database, the migration batches, the records, the state
    expect(w.fake.rows(DB, "SELECT name FROM _projectx_migrations ORDER BY rowid").map((r) => r.name)).toEqual(many.map((m) => m.name));
  });
});
