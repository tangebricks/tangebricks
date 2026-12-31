import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { OUT_DIR } from "../../test/support/emitted.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import type { FakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { STUDIO_TEST_NAME_POLICY, memoryStore, openLedger } from "../../packages/deploy/src/provisioner/index.ts";
import type { LedgerData } from "../../packages/deploy/src/provisioner/index.ts";
import { interruptibleRun } from "../lib/interruptible-run.ts";
import { runTeardownOnly } from "../lib/live-studio.ts";
import { mayRestore } from "../lib/restore-guard.ts";
import { createD1Usage } from "../lib/safe-deploys/d1-usage.ts";
import { createAppFetch } from "../lib/safe-deploys/app-fetch.ts";
import { SAFE_DEPLOYS_CALLS_FILE, SAFE_DEPLOYS_RESULT_FILE } from "../lib/safe-deploys/run.ts";
import { installSignalTeardown, nodeBundler, runLiveStudioDeploy } from "../live-studio-deploy.ts";
import { deployedApp } from "./deployed-app.ts";

// The safe-deploys drill (scripts/lib/safe-deploys), rehearsed: Studio and the drill are the real ones, and so is the app, bundled
// as for a live run. Only Cloudflare is the fake. Then what must hold whatever happens: everything is removed after a failure
// and after Ctrl+C, and nothing that is not this run's can be deleted.

const TOKEN = "cfut_SafeDeploysRehearsalTokenaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT_SECRET = "offline-root-secret-safe-deploys-0123456789";
const credentials = { token: TOKEN, accountId: ACCOUNT };

const clean: Array<() => void> = [];
afterAll(() => {
  for (const run of clean) run();
});

/** Somebody else's resources, some with names that look like the drill's. */
const OTHERS = {
  scripts: ["my-shop", "px-shop-production", "projectx-poc-0a0a0a0a", "px-tangebricks-testing"],
  databases: ["my-shop-db", "px-shop-production-db"],
};
async function addOthers(fake: FakeCloudflare) {
  const send = (path: string, method: string, body: string | FormData, headers: Record<string, string> = {}) =>
    fake.fetch(
      new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      }),
    );
  for (const name of OTHERS.databases)
    expect((await send("/d1/database", "POST", JSON.stringify({ name }), { "content-type": "application/json" })).ok).toBe(true);
  for (const name of OTHERS.scripts) {
    const form = new FormData();
    form.set("metadata", JSON.stringify({ main_module: "w.mjs", compatibility_date: "2026-10-01" }));
    form.set("w.mjs", new File(["export default {};"], "w.mjs", { type: "application/javascript+module" }));
    expect((await send(`/workers/scripts/${name}`, "PUT", form)).ok).toBe(true);
  }
  fake.seedWorkflow("my-shop-orders");
}
const onlyOthersAreLeft = (fake: FakeCloudflare) => {
  const { scripts, databases, workflows } = fake.state();
  expect(scripts.map((s) => s.name).sort()).toEqual([...OTHERS.scripts].sort());
  expect(databases.map((d) => d.name).sort()).toEqual([...OTHERS.databases].sort());
  expect(workflows.map((w) => w.name)).toEqual(["my-shop-orders"]);
};

async function world() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  await addOthers(fake);
  const root = mkdtempSync(join(tmpdir(), "safe-deploys-"));
  const app = deployedApp(fake, credentials);
  const store = memoryStore();
  const lines: string[] = [];
  clean.push(() => {
    app.remove();
    rmSync(root, { recursive: true, force: true });
    const suffix = store.snapshot()?.suffix;
    if (suffix)
      for (const env of ["preview", "production"]) rmSync(join(OUT_DIR, "live-studio", `tangebricks-test-${suffix}-${env}`), { recursive: true, force: true });
  });
  const deps = {
    blueprint: "safe-deploys" as const,
    credentials,
    rootSecret: ROOT_SECRET,
    cloudflareFetch: fake.fetch,
    workerFetch: app.fetch,
    bundle: nodeBundler,
    ledgerStore: store,
    randomHex: (n: number) => randomBytes(n).toString("hex"),
    root,
    log: (line: string) => lines.push(line),
    sleep: async () => {},
    pollTimeoutMs: 3_000,
    pollIntervalMs: 1,
  };
  return { fake, root, store, lines, deps, app };
}

/** A bundle that needs no build, for the runs that are only about what is removed. */
const quick = async () => ({ code: "export class GraphRunner {}\nexport default {};" });
const healthy = async () => new Response("{}", { status: 200 });

describe("the safe-deploys drill, rehearsed with the real app on the fake Cloudflare", () => {
  test("every step passes, the evidence holds no secret, and only what the run made is removed", { timeout: 600_000 }, async () => {
    const { fake, root, lines, deps } = await world();
    const made: string[] = [];
    const randomHex = (n: number) => {
      const value = deps.randomHex(n);
      if (n >= 16) made.push(value);
      return value;
    };
    const cookies: string[] = [];
    const workerFetch = async (request: Request) => {
      const response = await deps.workerFetch(request);
      for (const line of response.headers.getSetCookie()) cookies.push(line.split(";")[0]!.split("=").slice(1).join("="));
      return response;
    };
    const result = await runLiveStudioDeploy({ ...deps, randomHex, workerFetch });
    expect(result.stoppedBecause, lines.join("\n")).toBeNull();
    expect(result.completed).toBe(true);
    expect(result.steps).toMatchObject({
      move: { sandboxRows: 2, sandboxRowsCopied: 0, sameBuild: true, signedInAfterMove: { preview: true, production: true } },
      unchanged: { writes: 0 },
      rules: { rowsKept: 2, newValuesSaved: true, rollback: { kind: "code", olderAppWrites: true }, stricter: { said: true, refusedByTheApp: true } },
      manyRows: { rows: 8_000 },
      fields: { renameAsks: { writes: 0 }, removed: { rowsKept: 3 } },
      migrationOnly: { ran: true },
      failedDeploy: {
        code: "SMOKE_CHECK_FAILED",
        rollback: { kind: "code", restores: 0 },
        olderAppWrites: true,
        stalePlan: { code: "PLAN_OUTDATED", writes: 0 },
      },
      dataRestore: { restores: 1, laterRowGone: true, appWorks: true },
      keys: { waiting: 2, sessionStillOpens: true, after: { writes: 0 } },
      moveThatDeletes: { code: "MOVE_DELETES_DATA", writes: 0 },
      overCpuLimit: [],
    });
    expect(result.teardown!.removed).toHaveLength(6);
    expect(result.teardown!.leftBehind).toEqual([]);
    onlyOthersAreLeft(fake);
    const restores = fake.requests.filter((r) => r.path.endsWith("/time_travel/restore"));
    expect(restores).toHaveLength(1);

    const written = [SAFE_DEPLOYS_RESULT_FILE, SAFE_DEPLOYS_CALLS_FILE].map((name) => readFileSync(join(root, "evidence", "deployed", name), "utf8"));
    for (const text of [...written, lines.join("\n")])
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, ...made, ...cookies.filter((c) => c.length > 16)]) expect(text).not.toContain(secret);
    for (const text of [...written, lines.join("\n")]) expect(text).not.toContain("fake-subdomain");
    expect(made.length).toBeGreaterThan(3);
    expect(cookies.length).toBeGreaterThan(0);
  });
});

describe("whatever happens, the run's resources go and nothing else does", () => {
  test.each([
    ["the first upload", "PUT", /\/workers\/scripts\/[^/]+$/],
    ["switching on an address", "POST", /\/subdomain$/],
    ["a query on a new database", "POST", /\/query$/],
  ])("a failure at %s", { timeout: 120_000 }, async (_, method, path) => {
    const { fake, root, deps } = await world();
    const broken = async (request: Request) =>
      request.method === method && path.test(new URL(request.url).pathname)
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 10021, message: "simulated" }] }), { status: 400 })
        : fake.fetch(request);
    const result = await runLiveStudioDeploy({ ...deps, bundle: quick, workerFetch: healthy, cloudflareFetch: broken });
    expect(result.completed).toBe(false);
    expect(result.teardown!.removed.length).toBeGreaterThan(0);
    expect(result.teardown!.leftBehind).toEqual([]);
    onlyOthersAreLeft(fake);
    // A failure is kept as an attempt and never as the result.
    expect(readdirSync(join(root, "evidence", "deployed"))).not.toContain(SAFE_DEPLOYS_RESULT_FILE);
  });

  test("a failure when the move is done and nobody can sign in", { timeout: 120_000 }, async () => {
    const { fake, deps } = await world();
    const result = await runLiveStudioDeploy({ ...deps, bundle: quick, workerFetch: healthy });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toContain("making a workspace on preview");
    expect(result.teardown!.removed).toHaveLength(6);
    expect(result.teardown!.leftBehind).toEqual([]);
    onlyOthersAreLeft(fake);
  });

  test.each([
    ["a database is being created", /\/d1\/database$/, "POST"],
    ["a Worker is being uploaded", /\/workers\/scripts\/[^/]+$/, "PUT"],
    ["production is being uploaded and preview is there", /\/workers\/scripts\/[^/]+-production$/, "PUT"],
  ])("Ctrl+C while %s", { timeout: 120_000 }, async (_, path, method) => {
    const { fake, store, deps } = await world();
    // Real signals' emitter: a second press must find the handler still there.
    const signals = new EventEmitter();
    const said: string[] = [];
    let pressed = false;
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (exit = resolve));
    const slow = async (request: Request) => {
      if (!pressed && request.method === method && path.test(new URL(request.url).pathname)) {
        pressed = true;
        signals.emit("SIGINT");
        expect(signals.emit("SIGINT")).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 50)); // Cloudflare makes it after the key was pressed
      }
      return fake.fetch(request);
    };
    const run = interruptibleRun({ credentials, cloudflareFetch: slow, ledgerStore: store, sleep: async () => {} });
    installSignalTeardown(
      signals,
      () => run.interrupt((line) => said.push(line)),
      exit,
      () => {},
    );
    const running = runLiveStudioDeploy({ ...deps, bundle: quick, workerFetch: healthy, cloudflareFetch: run.cloudflareFetch, ledgerStore: run.ledgerStore });
    // The run stops at once. The command must not end with it: only the handler ends the process, after the teardown.
    expect((await running).completed).toBe(false);
    let ended = false;
    void run.endOfInterruptedRun().then(() => (ended = true));
    expect(await exited).toBe(130);
    expect(ended).toBe(false);
    onlyOthersAreLeft(fake);
    expect(said[0]).toMatch(/^teardown: removed [1-9]\d*, already gone \d+, not in the ledger 0$/);
    expect(store.snapshot()!.entries.length).toBeGreaterThan(0);
    expect(store.snapshot()!.entries.every((e) => e.status === "removed")).toBe(true);
  });

  test("a log line about a failed check does not show the account's subdomain", { timeout: 120_000 }, async () => {
    const { lines, deps } = await world();
    const result = await runLiveStudioDeploy({ ...deps, bundle: quick, workerFetch: async () => new Response("", { status: 500 }) });
    expect(result.stoppedBecause).toContain("SMOKE_CHECK_FAILED");
    expect(lines.join("\n")).toContain("SMOKE_CHECK_FAILED");
    expect(lines.join("\n")).not.toContain("fake-subdomain");
  });

  test("only the run's own preview database may be restored, and only in the restore phase", () => {
    const entry = (name: string, id: string, status: "created" | "removed" = "created") => ({ kind: "d1_database" as const, name, id, status, at: "" });
    const name = "px-tangebricks-test-0a0a0a0a-preview-db";
    const entries = [entry(name, "mine"), entry("px-tangebricks-test-0a0a0a0a-production-db", "live"), entry(name, "gone", "removed")];
    const may = (databaseId: string, phase = "data-restore") => mayRestore({ phase, entries, databaseName: name, databaseId });
    expect(may("mine")).toBe(true);
    for (const id of ["live", "gone", "somebody-elses"]) expect(may(id)).toBe(false);
    expect(may("mine", "data-restore-asks")).toBe(false);
  });

  test("a ledger that names something else deletes nothing of it", async () => {
    const at = new Date().toISOString();
    const entry = (kind: "worker_script" | "d1_database" | "workflow", name: string) => ({ kind, name, status: "created" as const, at });
    const ledgers: LedgerData[] = [
      ...OTHERS.scripts.map((name) => ({ suffix: "0a0a0a0a", entries: [entry("worker_script", name)] })),
      ...OTHERS.databases.map((name) => ({ suffix: "0a0a0a0a", entries: [entry("d1_database", name)] })),
      { suffix: "0a0a0a0a", entries: [entry("workflow", "my-shop-orders")] },
      // Another run's: it has the prefix, but not this run's number.
      { suffix: "0a0a0a0a", entries: [entry("worker_script", "px-tangebricks-test-0b0b0b0b-preview")] },
    ];
    for (const ledger of ledgers) {
      const { fake } = await world();
      await expect(runTeardownOnly({ credentials, cloudflareFetch: fake.fetch, ledgerStore: memoryStore(ledger), sleep: async () => {} })).rejects.toThrow(
        /refus/,
      );
      expect(fake.requests.filter((r) => r.method === "DELETE")).toEqual([]);
      onlyOthersAreLeft(fake);
    }
    expect(() => openLedger(memoryStore(), () => "0a0a0a0a", undefined, STUDIO_TEST_NAME_POLICY).planned("worker_script", "my-shop")).toThrow(/refusing/);
  });
});

test("an answer about the plan's CPU limit is told apart from a failure of the app", async () => {
  const app = createAppFetch(async (request) => new Response(request.url.endsWith("/limit") ? "error code: 1102" : "broken", { status: 503 }));
  await app.fetch(new Request("https://app.test/limit"));
  await app.fetch(new Request("https://app.test/other"));
  expect(app.overCpuLimit).toEqual(["GET /limit"]);
});

test("the rows and the time of a database's answers are counted, and nothing else", async () => {
  const meta = { rows_read: 3, rows_written: 2, duration: 1.5 };
  const usage = createD1Usage(async () => Response.json({ result: [{ meta }, { meta }, {}] }));
  const answer = await usage.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/a/d1/database/b/query", { method: "POST" }));
  await usage.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/a/workers/scripts"));
  expect(((await answer.json()) as { result: unknown[] }).result).toHaveLength(3);
  expect(usage).toMatchObject({ rowsRead: 6, rowsWritten: 4, milliseconds: 3 });
});
