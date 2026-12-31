// Story 8.15: the hosted sandbox lives in a Durable Object (SandboxDO), one per project sandbox, so every Studio isolate
// reaches the same sandbox. The suite's other files run on the in-memory platform (PX_SANDBOX_PLATFORM=memory); this one
// drops that and runs on the SANDBOX_DO binding, as a deployed Studio does.
//
//   two platforms (two isolates)   -> a sandbox deployed through one is read, dispatched to and torn down through the other
//   the DO wakes again             -> its records, its database and today's request count are all still there
//   guardrails                     -> daily quota (429), storage cap (403), TTL (410), live-payment block (403),
//                                     SSRF and outbound rate (the platform's outbound fetch), unknown sandbox (404)
//   expiry                         -> an alarm a day after expiry deletes everything the sandbox held
//   story 14.15                    -> each finished deploy moves the end, in the object and in Studio's row alike
//   Studio's routes                -> deploy, GET /sandbox and the data browser through two app instances reach the DO;
//                                     nothing lands in the in-memory platform; the reaper tears it down through the DO
//   configuration                  -> memory is refused outside test/development; no binding is an error, not memory
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assemble, computeBuildHash, computeCodeHash, computeGraphHash } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import aiCreditsSaasJson from "../../../presets/ai-credits-saas.blueprint.json";
import { HostedSandboxTarget, PlatformSandboxDeployTargetSchema, SANDBOX_DAILY_REQUEST_LIMIT, SANDBOX_TTL_MS } from "../../../packages/deploy/src/target.ts";
import type { DeployBuildArtifactInput } from "../../../packages/deploy/src/target.ts";
import { SandboxGuardrailError } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import type { SandboxDispatchPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import {
  createStudioApiApp,
  ensureStudioD1Schema,
  getStudioSandboxPlatform,
  pruneExpiredSandboxes,
  resetStudioDeployTestState,
  studioSandboxPlatformFor,
} from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import {
  DurableSandboxPlatform,
  SANDBOX_EXPIRED_GRACE_MS,
  StudioSandboxConfigError,
  sandboxDurableObjectName,
  selectSandboxPlatform,
} from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { moveSandboxEnd } from "../src/sandbox-end.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
const namespace = rawEnv.SANDBOX_DO as unknown as SandboxDoNamespace & DurableObjectNamespace;

/** Studio as deployed: no PX_SANDBOX_PLATFORM, so hosted sandboxes go to SANDBOX_DO. */
const DO_ENV: StudioApiEnv = {
  ...rawEnv,
  PX_SANDBOX_PLATFORM: undefined,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

async function presetArtifact(): Promise<DeployBuildArtifactInput> {
  const assembled = assemble(aiCreditsSaasJson, catalog);
  if (!assembled.ok) throw new Error(`Failed to assemble preset: ${assembled.errors.join("; ")}`);
  const migrations: Array<{ name: string; sql: string; sha256: string }> = [];
  for (const [filePath, sql] of Object.entries(assembled.files)) {
    if (filePath.startsWith("migrations/") && filePath.endsWith(".sql")) {
      const name = filePath.slice("migrations/".length);
      migrations.push({ name, sql, sha256: `sha256_${name}` });
    }
  }
  const graphs: Record<string, string> = {};
  for (const wf of aiCreditsSaasJson.workflows ?? []) graphs[wf.id] = JSON.stringify(wf);
  const codeHash = await computeCodeHash(assembled.files);
  return {
    project: aiCreditsSaasJson.project,
    buildHash: await computeBuildHash(assembled.files),
    codeHash,
    graphHash: await computeGraphHash(assembled.files),
    bundle: { code: assembled.files["src/index.ts"] ?? "export default {};", sha256: codeHash },
    migrations,
    graphs,
    identity: "core-auth",
  };
}

let seq = 0;
function names(label: string) {
  seq += 1;
  const tag = `${seq}-${crypto.randomUUID().slice(0, 6)}`;
  return { project: `sbx-do-${label}-${tag}`, sandboxId: `sbx-do-${label}-${tag}` };
}

function target(project: string, sandboxId: string) {
  return PlatformSandboxDeployTargetSchema.parse({ type: "platform-sandbox", sandboxId, dispatchNamespace: "px-sandbox-preview", projectId: project });
}

function sandboxRequest(sandboxId: string, path: string, init?: RequestInit): Request {
  return new Request(`https://${sandboxId}.sandbox.tangebricks.com${path}`, {
    ...init,
    headers: { ...(init?.headers as Record<string, string>), "x-px-sandbox-id": sandboxId },
  });
}

function stubOf(project: string, sandboxId: string) {
  return namespace.get(namespace.idFromName(sandboxDurableObjectName(project, sandboxId)));
}

/** The DO's own in-memory platform (the one it rebuilds from storage on every wake). */
function platformInside(instance: unknown): SandboxDispatchPlatform {
  return (instance as { platform: SandboxDispatchPlatform }).platform;
}

describe("Story 8.15: the hosted sandbox in a Durable Object", () => {
  it("a sandbox deployed through one platform is the same sandbox for another (two isolates), across many requests", async () => {
    const { project, sandboxId } = names("two");
    const isolateA = new DurableSandboxPlatform(namespace, project);
    const isolateB = new DurableSandboxPlatform(namespace, project);
    const artifact = await presetArtifact();

    const deployed = await new HostedSandboxTarget({ platform: isolateA }).apply(artifact, target(project, sandboxId));
    expect(deployed.action).not.toBe("noop");
    expect(deployed.steps.length).toBeGreaterThan(0);

    // The other isolate sees the Worker record, the database and its applied migrations.
    const worker = await isolateB.getWorker("px-sandbox-preview", sandboxId);
    expect(worker?.versionId).toBe(deployed.versionId);
    expect(worker?.buildHash).toBe(artifact.buildHash);
    const db = await isolateB.getDatabase(sandboxId);
    expect(db?.appliedMigrations.map((m) => m.name)).toEqual((artifact.migrations as Array<{ name: string }>).map((m) => m.name));
    expect(Object.keys(db?.graphs ?? {}).length).toBeGreaterThan(0);

    // A redeploy of the same build through B is a no-op: it reads A's state.
    const again = await new HostedSandboxTarget({ platform: isolateB }).apply(artifact, target(project, sandboxId));
    expect(again.action).toBe("noop");
    expect(again.mutatingCallCount).toBe(0);

    // Rows written through A's app route are read through B, in parallel and in sequence.
    // No such table yet: the sandbox's real SQLite refuses the insert (the in-memory D1 would accept anything), and the
    // error reaches the caller as the in-memory platform's would.
    await expect(
      isolateA.dispatchRequest(
        sandboxRequest(sandboxId, "/data/px_do_notes", {
          method: "POST",
          body: JSON.stringify({ id: "n1", body: "hello" }),
          headers: { "content-type": "application/json" },
        }),
      ),
    ).rejects.toThrow(/no such table/);
    await db!.rawD1.prepare("CREATE TABLE IF NOT EXISTS px_do_notes (id TEXT PRIMARY KEY, body TEXT)").run();
    const inserted = await isolateA.dispatchRequest(
      sandboxRequest(sandboxId, "/data/px_do_notes", {
        method: "POST",
        body: JSON.stringify({ id: "n1", body: "hello" }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(inserted.status).toBe(201);

    const platforms = [isolateA, isolateB, new DurableSandboxPlatform(namespace, project)];
    const parallel = await Promise.all(
      Array.from({ length: 30 }, (_, i) => platforms[i % platforms.length]!.dispatchRequest(sandboxRequest(sandboxId, "/data/px_do_notes"))),
    );
    for (const res of parallel) {
      expect(res.status).toBe(200);
      expect(((await res.json()) as { rows: unknown[] }).rows).toEqual([{ id: "n1", body: "hello" }]);
    }
    for (let i = 0; i < 10; i += 1) {
      const res = await platforms[i % platforms.length]!.dispatchRequest(sandboxRequest(sandboxId, "/__px/health"));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { sandboxId: string }).sandboxId).toBe(sandboxId);
    }
    // 1 failed insert (counted, as every dispatched request is) + 1 insert + 30 reads + 10 health checks.
    expect((await isolateB.getSandboxUsage(sandboxId)).dailyRequestsUsed).toBe(42);

    // Teardown through B: A no longer finds it.
    expect(await isolateB.destroySandbox("px-sandbox-preview", sandboxId)).toEqual({ removedWorker: true, removedDatabase: true });
    expect(await isolateA.getSandbox(sandboxId)).toBeNull();
    const gone = await isolateA.dispatchRequest(sandboxRequest(sandboxId, "/__px/health"));
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_NOT_FOUND");
    // Its SQL data went with it; the day's request count did not (as in the in-memory platform; a request to a sandbox
    // that is not there is not counted).
    const tables = await runInDurableObject(stubOf(project, sandboxId), (_instance, state) =>
      (state.storage.sql as unknown as { exec(q: string): { toArray(): Array<{ name: string }> } })
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'")
        .toArray(),
    );
    expect(tables).toEqual([]);
    expect((await isolateA.getSandboxUsage(sandboxId)).dailyRequestsUsed).toBe(42);
  });

  it("a DO that wakes again rebuilds the same sandbox from its storage", async () => {
    const { project, sandboxId } = names("wake");
    const platform = new DurableSandboxPlatform(namespace, project);
    const artifact = await presetArtifact();
    const deployed = await new HostedSandboxTarget({ platform }).apply(
      { ...artifact, secrets: { STRIPE_SECRET_KEY: "sk_test_do_wake_123" } } as DeployBuildArtifactInput,
      target(project, sandboxId),
    );
    for (let i = 0; i < 3; i += 1) expect((await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"))).status).toBe(200);

    const rebuilt = await runInDurableObject(stubOf(project, sandboxId), async (instance, state) => {
      // A new instance over the same storage: what the runtime does after evicting the object.
      const Ctor = (instance as object).constructor as new (ctx: unknown, env: unknown) => unknown;
      const fresh = Ctor === undefined ? null : new Ctor(state, {});
      await (fresh as { ready: Promise<void> }).ready;
      const inner = platformInside(fresh);
      const record = inner.getWorker("px-sandbox-preview", sandboxId);
      const db = inner.getDatabase(sandboxId);
      const rows = await db!.rawD1.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").first<{ n: number }>();
      return {
        versionId: record?.versionId,
        secretNames: Object.keys(record?.secrets ?? {}),
        pxConnKey: record?.pxConnKey,
        migrations: db?.appliedMigrations.length,
        tables: Number(rows?.n ?? 0),
        requests: inner.getDailyRequestCount(sandboxId),
      };
    });
    expect(rebuilt.versionId).toBe(deployed.versionId);
    expect(rebuilt.secretNames).toEqual(["STRIPE_SECRET_KEY"]);
    expect(rebuilt.pxConnKey).toBe(deployed.bindings?.PX_CONN_KEY);
    expect(rebuilt.migrations).toBe(artifact.migrations?.length);
    expect(rebuilt.tables).toBeGreaterThan(0);
    expect(rebuilt.requests).toBe(3);
  });

  it("keeps every guardrail: daily quota, storage cap, TTL, live-payment block, SSRF, outbound rate, unknown sandbox", async () => {
    const { project, sandboxId } = names("guard");
    const platform = new DurableSandboxPlatform(namespace, project);
    await new HostedSandboxTarget({ platform }).apply(await presetArtifact(), target(project, sandboxId));
    const stub = stubOf(project, sandboxId);

    // Daily quota: the 10,001st request of the day is refused.
    await runInDurableObject(stub, (instance) => platformInside(instance).setDailyRequestCount(sandboxId, SANDBOX_DAILY_REQUEST_LIMIT - 1));
    expect((await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"))).status).toBe(200);
    const over = await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"));
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_QUOTA_EXCEEDED");
    // The next UTC day starts again.
    const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
    expect((await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"), { now: tomorrow })).status).toBe(200);

    // Storage cap: a write past the cap is refused, through the guarded database and through the app's data route.
    const db = (await platform.getDatabase(sandboxId))!;
    await db.rawD1.prepare("CREATE TABLE IF NOT EXISTS px_do_cap (id TEXT PRIMARY KEY)").run();
    db.d1Binding.setSimulatedStorageStats({ totalRows: 10_000 });
    await expect(db.d1Binding.prepare("INSERT INTO px_do_cap (id) VALUES (?)").bind("x").run()).rejects.toMatchObject({
      code: "SANDBOX_STORAGE_CAP_EXCEEDED",
      status: 403,
    });
    const capped = await platform.dispatchRequest(
      sandboxRequest(sandboxId, "/data/px_do_cap", { method: "POST", body: JSON.stringify({ id: "y" }), headers: { "content-type": "application/json" } }),
      { now: tomorrow },
    );
    expect(capped.status).toBe(403);
    expect(((await capped.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_STORAGE_CAP_EXCEEDED");
    db.d1Binding.setSimulatedStorageStats({ totalRows: 0 });
    expect((await db.d1Binding.prepare("INSERT INTO px_do_cap (id) VALUES (?)").bind("z").run()).meta.changes).toBe(1);
    const stats = await db.d1Binding.getStorageStats();
    expect(stats.maxRows).toBe(10_000);
    expect(stats.totalBytes).toBeGreaterThan(0);

    // TTL: after the 7-day expiry, 410.
    const expired = await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"), { now: Date.now() + SANDBOX_TTL_MS + 60_000 });
    expect(expired.status).toBe(410);
    expect(((await expired.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_EXPIRED");

    // Live payment keys are refused, and the refusal keeps its code and status across the DO boundary.
    const refused = await Promise.resolve(platform.putSecret("px-sandbox-preview", sandboxId, "STRIPE_SECRET_KEY", "sk_live_do_refused_1")).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(SandboxGuardrailError);
    expect(refused).toMatchObject({ code: "SANDBOX_LIVE_PAYMENTS_BLOCKED", status: 403 });
    expect(Object.keys((await platform.getWorker("px-sandbox-preview", sandboxId))?.secrets ?? {})).not.toContain("STRIPE_SECRET_KEY");

    // SSRF and the outbound rate limit: the sandbox's outbound fetch inside the DO.
    const outbound = await runInDurableObject(stub, async (instance) => {
      const fetcher = platformInside(instance).createOutboundFetchForSandbox(sandboxId);
      const ssrf = await fetcher("http://169.254.169.254/latest/meta-data");
      const statuses: number[] = [];
      for (let i = 0; i < 61; i += 1) statuses.push((await fetcher("https://api.example.com/ping")).status);
      return {
        ssrf: ssrf.status,
        ssrfCode: ((await ssrf.json()) as { error: { code: string } }).error.code,
        last: statuses.at(-1),
        ok: statuses.filter((s) => s === 200).length,
      };
    });
    expect(outbound).toEqual({ ssrf: 403, ssrfCode: "SANDBOX_SSRF_BLOCKED", last: 429, ok: 60 });

    // A sandbox nobody deployed.
    const unknown = await new DurableSandboxPlatform(namespace, project).dispatchRequest(sandboxRequest(`${sandboxId}-nope`, "/health"));
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_NOT_FOUND");
  });

  it("deletes everything a day after expiry (alarm), measured on the real clock", async () => {
    const { project, sandboxId } = names("alarm");
    const platform = new DurableSandboxPlatform(namespace, project);
    // A pinned clock far in the past must not schedule the deletion in the past.
    platform.setNow(() => Date.parse("2026-01-01T00:00:00.000Z"));
    const before = Date.now();
    await new HostedSandboxTarget({ platform }).apply(await presetArtifact(), target(project, sandboxId));
    const stub = stubOf(project, sandboxId);
    const alarmAt = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarmAt).toBeGreaterThanOrEqual(before + SANDBOX_EXPIRED_GRACE_MS);

    // Uploading a Worker again does not move the end; a finished deploy does (story 14.15).
    platform.setNow(() => Date.now());
    await platform.putWorker({
      dispatchNamespace: "px-sandbox-preview",
      sandboxId,
      projectId: project,
      code: "export default {}",
      buildHash: "b2",
      codeHash: "c2",
      graphHash: "g2",
    });
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(alarmAt);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await platform.getSandbox(sandboxId)).toBeNull();
    expect(
      await runInDurableObject(stub, (_instance, state) => (state.storage as unknown as { get(key: string): Promise<unknown> }).get("state:count")),
    ).toBeUndefined();
  });
});

// --- Review 8.15 fixes ------------------------------------------------------------------------------------------------

type SqlExec = { exec(q: string, ...b: unknown[]): { toArray(): Array<Record<string, unknown>> } };

async function tableNames(project: string, sandboxId: string, like: string): Promise<string[]> {
  return runInDurableObject(stubOf(project, sandboxId), (_instance, state) =>
    (state.storage.sql as unknown as SqlExec)
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name", like)
      .toArray()
      .map((r) => String(r.name)),
  );
}

describe("Story 8.15 review: the sandbox DO's fixes", () => {
  it("a migration that fails on its third statement leaves nothing applied, and the fixed redeploy succeeds (finding 2)", async () => {
    const { project, sandboxId } = names("migfail");
    const platform = new DurableSandboxPlatform(namespace, project);
    const artifact = await presetArtifact();
    const presetMigrations = artifact.migrations as Array<{ name: string; sql: string; sha256: string }>;
    const failing = {
      name: "9100_px_mig.sql",
      sql: "CREATE TABLE px_mig_a (id TEXT);\nCREATE TABLE px_mig_b (id TEXT);\nINSERT INTO px_mig_missing (id) VALUES ('x');",
      sha256: "sha256_failing",
    };
    const broken = { ...artifact, migrations: [...presetMigrations, failing] } as DeployBuildArtifactInput;
    await expect(new HostedSandboxTarget({ platform }).apply(broken, target(project, sandboxId))).rejects.toThrow(/no such table/);
    expect(await tableNames(project, sandboxId, "px_mig_%")).toEqual([]);
    const afterFailure = await platform.getDatabase(sandboxId);
    expect(afterFailure?.appliedMigrations.map((m) => m.name)).not.toContain(failing.name);

    const fixed = {
      ...failing,
      sql: "CREATE TABLE px_mig_a (id TEXT);\nCREATE TABLE px_mig_b (id TEXT);\nCREATE TABLE px_mig_c (id TEXT);",
      sha256: "sha256_fixed",
    };
    const redeployed = await new HostedSandboxTarget({ platform }).apply(
      { ...artifact, buildHash: `${artifact.buildHash}-fixed`, migrations: [...presetMigrations, fixed] } as DeployBuildArtifactInput,
      target(project, sandboxId),
    );
    expect(redeployed.action).not.toBe("noop");
    expect(await tableNames(project, sandboxId, "px_mig_%")).toEqual(["px_mig_a", "px_mig_b", "px_mig_c"]);
    expect((await platform.getDatabase(sandboxId))?.appliedMigrations.map((m) => m.name)).toContain(fixed.name);
  });

  it("a batch that fails part way leaves none of its rows, raw or guarded (finding 2)", async () => {
    const { project, sandboxId } = names("batch");
    const platform = new DurableSandboxPlatform(namespace, project);
    const db = await platform.ensureDatabase(sandboxId);
    await db.rawD1.prepare("CREATE TABLE px_batch (id TEXT PRIMARY KEY)").run();
    for (const d1 of [db.rawD1, db.d1Binding]) {
      const insert = (id: string) => d1.prepare("INSERT INTO px_batch (id) VALUES (?)").bind(id);
      await expect(d1.batch([insert("a"), insert("b"), insert("a")])).rejects.toThrow(/UNIQUE/);
      expect(await db.rawD1.prepare("SELECT COUNT(*) AS n FROM px_batch").first()).toEqual({ n: 0 });
    }
    const ok = await db.d1Binding.batch([
      db.d1Binding.prepare("INSERT INTO px_batch (id) VALUES (?)").bind("x"),
      db.d1Binding.prepare("INSERT INTO px_batch (id) VALUES (?)").bind("y"),
    ]);
    expect(ok.map((r) => r.meta.changes)).toEqual([1, 1]);
  });

  it("Studio's database-only read carries no Worker code or secrets; the Worker read carries neither code nor secret values (finding 3)", async () => {
    const { project, sandboxId } = names("light");
    const platform = new DurableSandboxPlatform(namespace, project);
    await new HostedSandboxTarget({ platform }).apply(
      { ...(await presetArtifact()), secrets: { OPENAI_API_KEY: "sk-test-light-secret-value" } } as DeployBuildArtifactInput,
      target(project, sandboxId),
    );
    const stub = stubOf(project, sandboxId) as unknown as { call(op: unknown, nowMs: number): Promise<{ ok: boolean; value: unknown }> };
    const handle = await stub.call({ op: "getDatabaseHandle", sandboxId }, Date.now());
    expect(handle).toEqual({ ok: true, value: { name: `px_sbx_${sandboxId}`, sandboxId, life: expect.any(String) } });

    const bindings = await platform.getDatabaseBindings(sandboxId);
    expect(Object.keys(bindings!).sort()).toEqual(["d1Binding", "name", "platform", "rawD1", "sandboxId"]);
    expect(await bindings!.rawD1.prepare("SELECT 1 AS one").first()).toEqual({ one: 1 });
    expect(await platform.getDatabaseBindings(`${sandboxId}-none`)).toBeNull();

    for (const raw of [
      await stub.call({ op: "getWorker", dispatchNamespace: "px-sandbox-preview", sandboxId }, Date.now()),
      await stub.call({ op: "getSandbox", sandboxId }, Date.now()),
    ]) {
      const text = JSON.stringify(raw);
      expect(text).not.toContain("sk-test-light-secret-value");
      expect(text).not.toContain("export default");
    }
    const worker = await platform.getWorker("px-sandbox-preview", sandboxId);
    expect(worker?.secrets).toEqual({ OPENAI_API_KEY: "" });
    expect(worker?.code).toBe("");
    // The sandbox itself still has both.
    const inside = await runInDurableObject(stubOf(project, sandboxId), (instance) => platformInside(instance).getWorker("px-sandbox-preview", sandboxId));
    expect(inside?.secrets.OPENAI_API_KEY).toBe("sk-test-light-secret-value");
    expect(inside?.code.length).toBeGreaterThan(0);
  });

  it("refuses sandbox ids that start with px_sbx_, and still finds a database by its px_sbx_ name (finding 7)", async () => {
    const { project, sandboxId } = names("prefix");
    const platform = new DurableSandboxPlatform(namespace, project);
    await expect(platform.ensureDatabase(`px_sbx_${sandboxId}`)).rejects.toThrow(/must not start with "px_sbx_"/);
    await expect(
      platform.putWorker({
        dispatchNamespace: "px-sandbox-preview",
        sandboxId: `px_sbx_${sandboxId}`,
        projectId: project,
        code: "",
        buildHash: "b",
        codeHash: "c",
        graphHash: "g",
      }),
    ).rejects.toThrow(/must not start with "px_sbx_"/);
    await expect(getStudioSandboxPlatform().ensureDatabase(`px_sbx_${sandboxId}`)).rejects.toThrow(/must not start with "px_sbx_"/);
    await platform.ensureDatabase(sandboxId);
    expect((await platform.getDatabase(`px_sbx_${sandboxId}`))?.sandboxId).toBe(sandboxId);
  });

  it("two interleaved calls each keep their own time (finding 8)", async () => {
    const { project, sandboxId } = names("clock");
    await new DurableSandboxPlatform(namespace, project).ensureDatabase(sandboxId);
    const t1 = Date.parse("2026-12-01T00:00:00.000Z");
    const t2 = Date.parse("2026-12-03T00:00:00.000Z");
    const graphs = await runInDurableObject(stubOf(project, sandboxId), async (instance) => {
      const rpc = instance as unknown as { call(op: unknown, nowMs: number): Promise<{ ok: boolean; value: unknown }> };
      const put = (graphId: string, nowMs: number) => rpc.call({ op: "putStoredGraph", sandboxId, workspaceId: "__app__", graphId, graphJson: "{}" }, nowMs);
      const results = await Promise.all([put("g1", t1), put("g2", t2), put("g3", t1)]);
      return results.map((r) => (r.value as { updatedAt: string }).updatedAt);
    });
    expect(graphs).toEqual([new Date(t1).toISOString(), new Date(t2).toISOString(), new Date(t1).toISOString()]);
  });

  it("after a teardown, an alarm deletes the leftover request count at the end of the next UTC day; a new deploy replaces it (finding 9)", async () => {
    const { project, sandboxId } = names("leftover");
    const platform = new DurableSandboxPlatform(namespace, project);
    const worker = {
      dispatchNamespace: "px-sandbox-preview",
      sandboxId,
      projectId: project,
      code: "export default {}",
      buildHash: "b",
      codeHash: "c",
      graphHash: "g",
    };
    await platform.putWorker(worker);
    expect((await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"))).status).toBe(200);
    await platform.destroySandbox("px-sandbox-preview", sandboxId);
    const stub = stubOf(project, sandboxId);
    const day = 24 * 60 * 60 * 1000;
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBe((Math.floor(Date.now() / day) + 2) * day);
    expect((await platform.getSandboxUsage(sandboxId)).dailyRequestsUsed).toBe(1);

    // A new deploy before then sets the sandbox's own expiry instead.
    await platform.putWorker(worker);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now() + SANDBOX_TTL_MS);
    await platform.destroySandbox("px-sandbox-preview", sandboxId);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, (_instance, state) => (state.storage as unknown as { get(key: string): Promise<unknown> }).get("daily")),
    ).toBeUndefined();
    expect((await platform.getSandboxUsage(sandboxId)).dailyRequestsUsed).toBe(0);
  });

  it("counts a table whose name only looks like _cf_ under LIKE's wildcards, such as xcfy_items (finding 10)", async () => {
    const { project, sandboxId } = names("like");
    const platform = new DurableSandboxPlatform(namespace, project);
    const db = await platform.ensureDatabase(sandboxId);
    const before = (await db.d1Binding.getStorageStats()).totalRows;
    await db.rawD1.prepare("CREATE TABLE xcfy_items (id TEXT)").run();
    await db.rawD1.batch(["a", "b", "c"].map((id) => db.rawD1.prepare("INSERT INTO xcfy_items (id) VALUES (?)").bind(id)));
    expect((await db.d1Binding.getStorageStats()).totalRows).toBe(before + 3);
  });
});

// --- Studio's routes on the DO platform -------------------------------------------------------------------------------

type App = { fetch: (request: Request, env: StudioApiEnv) => Response | Promise<Response> };
const isolateOne = createStudioApiApp();
const isolateTwo = createStudioApiApp();

async function call(
  app: App,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string>; env?: StudioApiEnv } = {},
): Promise<{ status: number; text: string; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await app.fetch(
    new Request(`https://example.test${path}`, { method: rawBody !== undefined ? "POST" : "GET", headers, body: rawBody }),
    options.env ?? DO_ENV,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, text, body };
}

/** A signed-up owner, an org and a project with an entity and its auth secrets: ready for a sandbox deploy. */
async function studioProjectReadyToDeploy(app: App, env: StudioApiEnv) {
  seq += 1;
  const tag = `${seq}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call(app, "/api/auth/signup", { env, body: { email: `do-${tag}@example.com`, password: "OwnerPassword123!", displayName: "DO" } });
  expect(signup.status, signup.text).toBe(201);
  const token = signup.body.token as string;
  const org = await call(app, "/api/orgs", { env, token, body: { name: "DO Org", slug: `do-${tag}` } });
  const orgId = org.body.id as string;
  const project = `sbx-do-route-${tag}`;
  const headers = { "x-org-id": orgId };
  expect((await call(app, `/api/orgs/${orgId}/projects`, { env, token, body: { project } })).status).toBe(201);
  const seeded = await call(app, `/api/projects/${project}/ops`, {
    env,
    token,
    headers,
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-id", type: "set_identity", identity: "stub" },
        {
          opId: "s-orders",
          type: "add_entity",
          entity: { name: "orders", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
      ],
    },
  });
  expect(seeded.status, seeded.text).toBe(200);
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await call(app, `/api/projects/${project}/secrets`, {
      env,
      token,
      headers,
      body: {
        ref: `sec_${project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: `test_only_${secName.toLowerCase()}_value_12345`,
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status, secret.text).toBe(200);
  }
  return { token, orgId, project, headers };
}

describe("Story 8.15: Studio's sandbox routes reach the sandbox's Durable Object", () => {
  beforeEach(async () => {
    resetStudioDeployTestState();
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await applyMigration(studioDb, cp5DeployTokensSql);
    await applyMigration(studioDb, approvalsSql);
    await ensureStudioD1Schema(studioDb);
  });

  afterEach(() => {
    resetStudioDeployTestState();
  });

  it("deploy, sandbox summary, data seed and data reads go to the DO from two app instances; teardown through the reaper", async () => {
    const { token, orgId, project, headers } = await studioProjectReadyToDeploy(isolateOne, DO_ENV);
    const deploy = await call(isolateOne, `/api/projects/${project}/sandbox/deploy`, { token, headers, body: { orgId } });
    expect(deploy.status, deploy.text).toBe(200);
    const sandboxId = deploy.body.sandboxId as string;
    expect(sandboxId).toBeTruthy();
    // Nothing of it is in the in-memory platform: it lives in the DO.
    expect(getStudioSandboxPlatform().getSandbox(sandboxId)).toBeNull();
    const direct = await new DurableSandboxPlatform(namespace, project).getSandbox(sandboxId);
    expect(direct?.worker?.projectId).toBe(project);
    // The app's data table was applied to the DO's SQLite.
    expect(await direct!.d1!.rawD1.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ent_orders'").first()).toEqual({
      name: "ent_orders",
    });

    const summary = await call(isolateTwo, `/api/projects/${project}/sandbox`, { token, headers });
    expect(summary.status, summary.text).toBe(200);
    expect(summary.body.sandbox.sandboxId).toBe(sandboxId);
    expect(summary.body.sandbox.quotas.d1BytesUsed).toBeGreaterThan(0);

    const now = new Date().toISOString();
    const seed = await call(isolateTwo, `/api/projects/${project}/environments/preview/data/seed`, {
      token,
      body: {
        orgId,
        tables: {
          ent_orders: [
            { id: "o1", workspace_id: "workspace_A", title: "First", created_at: now, updated_at: now },
            { id: "o2", workspace_id: "workspace_A", title: "Second", created_at: now, updated_at: now },
          ],
        },
      },
    });
    expect(seed.status, seed.text).toBe(200);
    const workspaces = await call(isolateOne, `/api/projects/${project}/environments/preview/data/workspaces?orgId=${orgId}`, { token });
    expect(workspaces.status, workspaces.text).toBe(200);
    expect(workspaces.body.workspaces).toContain("workspace_A");
    const ws = "workspace_A";

    const reads = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        call(i % 2 === 0 ? isolateOne : isolateTwo, `/api/projects/${project}/environments/preview/data/tables/orders/rows?workspaceId=${ws}&orgId=${orgId}`, {
          token,
        }),
      ),
    );
    for (const read of reads) expect(read.status, read.text).toBe(200);
    for (const read of reads) expect((read.body.rows as Array<{ id: string }>).map((r) => r.id).sort()).toEqual(["o1", "o2"]);

    // Teardown by the reaper, through the DO.
    const pruned = await pruneExpiredSandboxes(studioDb, {
      now: Date.now() + SANDBOX_TTL_MS + 60_000,
      platform: (p) => studioSandboxPlatformFor(DO_ENV, p),
    });
    expect(pruned.prunedSandboxIds).toContain(sandboxId);
    expect(await new DurableSandboxPlatform(namespace, project).getSandbox(sandboxId)).toBeNull();
    const after = await call(isolateTwo, `/api/projects/${project}/environments/preview/data/tables?workspaceId=${ws}&orgId=${orgId}`, { token });
    expect(after.status).toBe(503);
  });

  it("Story 8.11: Try your app's sample request reaches the DO's sandbox app from either isolate, every time, capped at 20 rows of one workspace", async () => {
    const { token, orgId, project, headers } = await studioProjectReadyToDeploy(isolateOne, DO_ENV);
    const deploy = await call(isolateOne, `/api/projects/${project}/sandbox/deploy`, { token, headers, body: { orgId } });
    expect(deploy.status, deploy.text).toBe(200);
    const now = new Date().toISOString();
    const seed = await call(isolateTwo, `/api/projects/${project}/environments/preview/data/seed`, {
      token,
      body: {
        orgId,
        tables: {
          ent_orders: [
            { id: "b1", workspace_id: "workspace_B", title: "B", created_at: now, updated_at: now },
            ...Array.from({ length: 25 }, (_, i) => ({
              id: `a${String(i).padStart(2, "0")}`,
              workspace_id: "workspace_A",
              title: `A${i}`,
              created_at: now,
              updated_at: now,
            })),
          ],
        },
      },
    });
    expect(seed.status, seed.text).toBe(200);

    const listed = await call(isolateTwo, `/api/projects/${project}/sandbox/app/data`, { token, headers });
    expect(listed.body.tables).toEqual([{ entity: "orders", table: "ent_orders" }]);
    const reads = await Promise.all(
      Array.from({ length: 8 }, (_, i) => call(i % 2 === 0 ? isolateOne : isolateTwo, `/api/projects/${project}/sandbox/app/data/orders`, { token, headers })),
    );
    for (const read of reads) {
      expect(read.status, read.text).toBe(200);
      expect(Object.keys(read.body).sort()).toEqual(["ok", "rows", "table", "truncated"]);
      expect(read.body).toMatchObject({ ok: true, table: "ent_orders", truncated: true });
      expect(read.body.rows).toHaveLength(20);
      for (const row of read.body.rows as Array<{ workspace_id: string }>) expect(row.workspace_id).toBe("workspace_A");
    }
    const other = await call(isolateTwo, `/api/projects/${project}/sandbox/app/data/orders?workspaceId=workspace_B`, { token, headers });
    expect(other.body).toMatchObject({ ok: true, truncated: false, rows: [expect.objectContaining({ id: "b1" })] });
    // The data route reads at most the limit at the source (real SQLite in the DO).
    const sandboxId = deploy.body.sandboxId as string;
    const direct = await new DurableSandboxPlatform(namespace, project).dispatchRequest(
      new Request(`https://${sandboxId}.sandbox.tangebricks.com/data/ent_orders?workspaceId=workspace_A&limit=21`, {
        headers: { "x-px-sandbox-id": sandboxId },
      }),
    );
    expect(((await direct.json()) as { rows: unknown[] }).rows).toHaveLength(21);
  });

  it("ignores a caller's clock and expiry outside test/development: a far-future `now` still gets the real-clock TTL and alarm (review 8.15, finding 1)", async () => {
    const PROD_ENV: StudioApiEnv = { ...DO_ENV, PX_ENVIRONMENT: "production" };
    const farFuture = "2125-01-01T00:00:00.000Z";
    const { token, orgId, project, headers } = await studioProjectReadyToDeploy(isolateOne, PROD_ENV);
    const before = Date.now();
    const deploy = await call(isolateOne, `/api/projects/${project}/sandbox/deploy`, {
      env: PROD_ENV,
      token,
      headers,
      body: { orgId, now: farFuture, expiresAt: farFuture },
    });
    const after = Date.now();
    expect(deploy.status, deploy.text).toBe(200);
    const sandboxId = deploy.body.sandboxId as string;
    const within = (ms: number, offset: number) => {
      expect(ms).toBeGreaterThanOrEqual(before + offset);
      expect(ms).toBeLessThanOrEqual(after + offset);
    };
    // Studio's row, the sandbox's own record and the DO's deletion alarm all follow the real clock.
    within(Date.parse(deploy.body.expiresAt as string), SANDBOX_TTL_MS);
    const row = await studioDb.prepare("SELECT expires_at FROM studio_sandboxes WHERE sandbox_id = ?").bind(sandboxId).first<{ expires_at: string }>();
    expect(row?.expires_at).toBe(deploy.body.expiresAt);
    const worker = await new DurableSandboxPlatform(namespace, project).getWorker(deploy.body.dispatchNamespace as string, sandboxId);
    within(Date.parse(worker!.expiresAt), SANDBOX_TTL_MS);
    within((await runInDurableObject(stubOf(project, sandboxId), (_instance, state) => state.storage.getAlarm()))!, SANDBOX_TTL_MS + SANDBOX_EXPIRED_GRACE_MS);
    // Requests after the real 7 days are refused, whatever the deploy said.
    const late = await new DurableSandboxPlatform(namespace, project).dispatchRequest(sandboxRequest(sandboxId, "/health"), {
      now: after + SANDBOX_TTL_MS + 1,
    });
    expect(late.status).toBe(410);

    // In test, the same body is still honoured (the suites' pinned clocks rely on it).
    const testProject = await studioProjectReadyToDeploy(isolateOne, DO_ENV);
    const pinned = await call(isolateOne, `/api/projects/${testProject.project}/sandbox/deploy`, {
      token: testProject.token,
      headers: testProject.headers,
      body: { orgId: testProject.orgId, now: "2026-12-01T00:00:00.000Z", expiresAt: farFuture },
    });
    expect(pinned.status, pinned.text).toBe(200);
    expect(pinned.body.expiresAt).toBe(farFuture);
    expect(pinned.body.createdAt).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("Story 14.15: a sandbox ends when Studio says it does", () => {
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    resetStudioDeployTestState();
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await applyMigration(studioDb, cp5DeployTokensSql);
    await applyMigration(studioDb, approvalsSql);
    await ensureStudioD1Schema(studioDb);
  });

  afterEach(() => {
    resetStudioDeployTestState();
  });

  /** A sandbox deployed once; `made` puts its Durable Object where it is `ageMs` after that deploy. */
  async function deployed() {
    const studio = await studioProjectReadyToDeploy(isolateOne, DO_ENV);
    const { project, orgId, token, headers } = studio;
    const deploy = (extra: Record<string, unknown> = {}) =>
      call(isolateOne, `/api/projects/${project}/sandbox/deploy`, { token, headers, body: { orgId, ...extra } });
    const first = await deploy();
    expect(first.status, first.text).toBe(200);
    const sandboxId = first.body.sandboxId as string;
    const stub = stubOf(project, sandboxId);
    const platform = new DurableSandboxPlatform(namespace, project);
    const inside = () =>
      runInDurableObject(stub, async (instance, state) => ({
        end: platformInside(instance).getSandbox(sandboxId)?.worker?.expiresAt ?? null,
        alarm: await state.storage.getAlarm(),
      }));
    const made = (ageMs: number) =>
      runInDurableObject(stub, async (instance, state) => {
        const end = Date.now() - ageMs + SANDBOX_TTL_MS;
        platformInside(instance).getSandbox(sandboxId)!.worker!.expiresAt = new Date(end).toISOString();
        await (instance as unknown as { persist(id: string): Promise<void> }).persist(sandboxId);
        await (state.storage as unknown as { setAlarm(at: number): Promise<void> }).setAlarm(end + SANDBOX_EXPIRED_GRACE_MS);
      });
    const showEnd = (iso: string) => studioDb.prepare("UPDATE studio_sandboxes SET expires_at = ? WHERE sandbox_id = ?").bind(iso, sandboxId).run();
    const shownEnd = async () => (await call(isolateOne, `/api/projects/${project}/sandbox`, { token, headers })).body.sandbox.expiresAt as string;
    const health = async (now: number) => (await platform.dispatchRequest(sandboxRequest(sandboxId, "/health"), { now })).status;
    return { ...studio, deploy, sandboxId, stub, platform, inside, made, showEnd, shownEnd, health };
  }

  const change = (project: string, token: string, headers: Record<string, string>, name: string) =>
    call(isolateOne, `/api/projects/${project}/ops`, {
      token,
      headers,
      body: { ops: [{ opId: `op_${name}`, type: "add_entity", entity: { name, workspaceScoped: true, fields: [{ name: "title", type: "text" }] } }] },
    });

  it("a deploy moves the end to 7 days from then, in the sandbox and on its page, also when nothing changed", async () => {
    const s = await deployed();
    for (const withChange of [false, true]) {
      await s.made(6 * DAY);
      if (withChange) expect((await change(s.project, s.token, s.headers, "invoices")).status).toBe(200);
      const before = Date.now();
      const again = await s.deploy();
      expect(again.status, again.text).toBe(200);
      const { end, alarm } = await s.inside();
      expect(end).toBe(again.body.expiresAt);
      expect(await s.shownEnd()).toBe(end);
      expect(Date.parse(end!)).toBeGreaterThanOrEqual(before + SANDBOX_TTL_MS);
      expect(alarm).toBeGreaterThanOrEqual(Date.parse(end!) + SANDBOX_EXPIRED_GRACE_MS);
      expect(await s.health(Date.parse(end!) - 1000)).toBe(200);
      expect(await s.health(Date.parse(end!))).toBe(410);
    }
  });

  it("a deploy on the day after the end brings the sandbox back with its data", async () => {
    const s = await deployed();
    const db = (await s.platform.getDatabaseBindings(s.sandboxId))!.rawD1;
    await db.prepare("CREATE TABLE kept (id TEXT)").run();
    await s.made(7.5 * DAY);
    await s.showEnd(new Date(Date.now() - DAY / 2).toISOString());
    expect(await s.health(Date.now())).toBe(410);
    expect((await s.deploy()).status).toBe(200);
    expect(await s.health(Date.now())).toBe(200);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM kept").first()).toEqual({ n: 0 });
  });

  it("a sandbox from before, whose object has the older end, runs and keeps its data until the date its page shows", async () => {
    const s = await deployed();
    await s.made(8.5 * DAY);
    const shown = new Date(Date.now() + 2 * DAY).toISOString();
    await s.showEnd(shown);
    // The alarm set when it was made comes first; nobody asked for the app since.
    expect(await runDurableObjectAlarm(s.stub)).toBe(true);
    expect(await s.inside()).toEqual({ end: shown, alarm: Date.parse(shown) + SANDBOX_EXPIRED_GRACE_MS });
    expect(await s.health(Date.now())).toBe(200);
    expect(await s.health(Date.parse(shown))).toBe(410);
    // Its time is over on its page too: now it is deleted.
    await s.made(8.5 * DAY);
    await s.showEnd(new Date(Date.now() - 1.5 * DAY).toISOString());
    expect(await runDurableObjectAlarm(s.stub)).toBe(true);
    expect(await s.platform.getSandbox(s.sandboxId)).toBeNull();
  });

  it("such a sandbox answers requests after its older end too", async () => {
    const s = await deployed();
    await s.made(7.5 * DAY);
    expect(await s.health(Date.now())).toBe(200);
    expect((await s.inside()).end).toBe(await s.shownEnd());
  });

  it("an alarm that cannot read Studio's row deletes nothing and asks again", async () => {
    const s = await deployed();
    await s.made(8.5 * DAY);
    const alarm = await runInDurableObject(s.stub, async (instance, state) => {
      const object = instance as unknown as { env: unknown; alarm(): Promise<void> };
      const real = object.env;
      object.env = {
        STUDIO_DB: {
          prepare: () => {
            throw new Error("D1 is away");
          },
        },
      };
      await object.alarm();
      object.env = real;
      return state.storage.getAlarm();
    });
    expect(alarm).toBeGreaterThan(Date.now());
    expect(alarm).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
    expect(await s.platform.getSandbox(s.sandboxId)).not.toBeNull();
  });

  it("the same build again sets a changed or new secret, and nothing when none is (story 14.15)", async () => {
    const { token, orgId, project, headers } = await studioProjectReadyToDeploy(isolateOne, DO_ENV);
    const deploy = async (secrets?: Record<string, string>) => {
      const res = await call(isolateOne, `/api/projects/${project}/sandbox/deploy`, { token, headers, body: { orgId, ...(secrets ? { secrets } : {}) } });
      expect(res.status, res.text).toBe(200);
      return res.body;
    };
    const { sandboxId } = await deploy({ OPENAI_API_KEY: "value-one" });
    // The stored secrets are the same names, so nothing is set again.
    expect((await deploy()).deployment).toMatchObject({ action: "noop", changes: 0 });
    expect((await deploy({ OPENAI_API_KEY: "value-two" })).deployment).toMatchObject({ action: "update", changes: 1 });
    const held = await runInDurableObject(
      stubOf(project, sandboxId),
      (instance) => platformInside(instance).getWorker("px-sandboxes", sandboxId)?.secrets.OPENAI_API_KEY,
    );
    expect(held).toBe("value-two");
  });

  it("nothing but a finished deploy moves the end its page shows, and the sandbox is never gone before it", async () => {
    const s = await deployed();
    await s.made(3 * DAY);
    await s.showEnd((await s.inside()).end!);
    const before = await s.inside();
    const ns = "px-sandboxes";
    expect(await s.health(Date.now())).toBe(200);
    await s.platform.putSecret(ns, s.sandboxId, "A_SECRET", "value");
    await s.platform.updateWorkerHashes(ns, s.sandboxId, { graphHash: "g" });
    await s.platform.putStoredGraph(s.sandboxId, "w", "wf", "{}");
    await s.platform.ensureDatabase(s.sandboxId);
    // A deploy that is refused, and one that fails after its upload.
    expect((await s.deploy({ secrets: { STRIPE_SECRET_KEY: "sk_live_0123456789abcdef" } })).status).toBe(403);
    await studioDb.prepare("CREATE TRIGGER no_row BEFORE INSERT ON studio_sandboxes BEGIN SELECT RAISE(ABORT, 'no'); END").run();
    const shown = await s.shownEnd();
    expect(await s.inside()).toEqual(before);
    try {
      expect((await s.deploy()).status).toBeGreaterThanOrEqual(500);
    } finally {
      await studioDb.prepare("DROP TRIGGER no_row").run();
    }
    // Its page keeps the date it showed, and the sandbox is not gone before.
    expect(await s.shownEnd()).toBe(shown);
    expect(Date.parse((await s.inside()).end!)).toBeGreaterThanOrEqual(Date.parse(shown));
  });

  it("a deploy whose sandbox was deleted meanwhile fails, and says so", async () => {
    const { project, sandboxId } = names("gone");
    const platform = new DurableSandboxPlatform(namespace, project);
    const failed = await moveSandboxEnd(platform, sandboxId, new Date().toISOString()).catch((error: unknown) => error);
    const answer = (failed as { getResponse(): Response }).getResponse();
    expect(answer.status).toBe(404);
    expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("SANDBOX_NOT_FOUND");
  });

  it("what a deploy left without its Worker is deleted too", async () => {
    const { project, sandboxId } = names("half");
    const platform = new DurableSandboxPlatform(namespace, project);
    await platform.ensureDatabase(sandboxId);
    const stub = stubOf(project, sandboxId);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now());
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await platform.getSandbox(sandboxId)).toBeNull();
  });

  it("neither the clean-up job nor the alarm deletes a sandbox that a deploy is giving a new end", async () => {
    const s = await deployed();
    const ended = new Date(Date.now() - 60_000).toISOString();
    await s.showEnd(ended);
    const prune = () => pruneExpiredSandboxes(studioDb, { platform: (p) => studioSandboxPlatformFor(DO_ENV, p) });
    const running = (status: string) =>
      studioDb.prepare("UPDATE sandbox_deploys SET status = ?, started_at = ? WHERE project_id = ?").bind(status, new Date().toISOString(), s.project).run();
    await running("running");
    expect((await prune()).prunedSandboxIds).not.toContain(s.sandboxId);
    expect(await s.platform.getSandbox(s.sandboxId)).not.toBeNull();
    // Nor does the sandbox's own alarm delete it then; it looks again when the deploy must be over.
    await s.made(8.5 * DAY);
    expect(await runDurableObjectAlarm(s.stub)).toBe(true);
    expect(await s.platform.getSandbox(s.sandboxId)).not.toBeNull();
    expect((await s.inside()).alarm).toBeGreaterThan(Date.now());
    await running("succeeded");
    expect((await prune()).prunedSandboxIds).toContain(s.sandboxId);
  });
});

describe("Story 8.15: which sandbox platform Studio uses", () => {
  const memory = () => getStudioSandboxPlatform();

  it("uses SANDBOX_DO by default and the in-memory platform only when asked, in test or development", () => {
    expect(selectSandboxPlatform({ SANDBOX_DO: namespace }, "p", memory)).toBeInstanceOf(DurableSandboxPlatform);
    expect(selectSandboxPlatform({ SANDBOX_DO: namespace, PX_SANDBOX_PLATFORM: "durable-object", PX_ENVIRONMENT: "production" }, "p", memory)).toBeInstanceOf(
      DurableSandboxPlatform,
    );
    expect(selectSandboxPlatform({ PX_SANDBOX_PLATFORM: "memory", PX_ENVIRONMENT: "test" }, "p", memory)).toBe(getStudioSandboxPlatform());
    expect(selectSandboxPlatform({ PX_SANDBOX_PLATFORM: "memory", PX_ENVIRONMENT: "development" }, "p", memory)).toBe(getStudioSandboxPlatform());
  });

  it("refuses memory outside test/development, and never falls back to it without the binding", () => {
    for (const environment of ["production", "preview", undefined]) {
      expect(() => selectSandboxPlatform({ SANDBOX_DO: namespace, PX_SANDBOX_PLATFORM: "memory", PX_ENVIRONMENT: environment }, "p", memory)).toThrow(
        StudioSandboxConfigError,
      );
    }
    expect(() => selectSandboxPlatform({ PX_ENVIRONMENT: "test" }, "p", memory)).toThrow(/SANDBOX_DO/);
    expect(() => selectSandboxPlatform({ SANDBOX_DO: namespace, PX_SANDBOX_PLATFORM: "isolate" }, "p", memory)).toThrow(/must be/);
  });
});
