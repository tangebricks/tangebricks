import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import type { FakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { checkControlPlaneSignature, signControlPlaneRequest } from "../../packages/telemetry/src/index.ts";
import { KEY_HEADER, withAssetSecurityHeaders } from "../../packages/deploy/src/worker/gate.ts";
import { WORKFLOW_RUNS_PATH } from "../../packages/deploy/src/worker/proof-routes.ts";
import { isTenantWorkspaceId } from "../../packages/deploy/src/worker/graph-run.ts";
import { assemble } from "../../packages/assembler/src/index.ts";
import { catalog } from "../../packages/assembler/catalog.generated.ts";
import { PX_RATE_LIMITS_DDL, createAppMcpHandler, withEntityTools } from "../../packages/sdk/src/index.ts";
import { openSqliteD1 } from "../lib/sqlite-d1.ts";
import referencePreset from "../../presets/reference-ai-saas.blueprint.json" with { type: "json" };
import { RequestGuardError, STUDIO_TEST_NAME_POLICY, createClient, memoryStore, openLedger } from "../../packages/deploy/src/provisioner/index.ts";
import {
  CALLS_FILE,
  CORE_AUTH_CALLS_FILE,
  CORE_AUTH_RESULT_FILE,
  REFERENCE_APP_CALLS_FILE,
  REFERENCE_APP_RESULT_FILE,
  LIVE_LLM_FUNDED_MILLI,
  LIVE_PAYMENT_CREDITED_MILLI,
  LIVE_PAYMENT_MAX_ORDERS,
  assertCashfreeSandboxUrl,
  createCashfreeSandboxFetch,
  paymentConfigFromEntry,
  referencePaymentOps,
  CHANGE_LIVE_APP_DEBIT,
  LIVE_FREE_PLAN_MILLI,
  LIVE_PAID_PLAN_MILLI,
  LIVE_PLAN_ID,
  LIVE_PLAN_PRICE_MINOR,
  cashfreeWebhookSignature,
  changeLiveAppOps,
  planConfigFromEntry,
  referencePlanOps,
  LIVE_LLM_MAX_GENERATE_REQUESTS,
  LIVE_LLM_REQUEST_MAX_TOKENS,
  LIVE_PROOF_USER_ID,
  LiveProofRefusal,
  RESULT_FILE,
  createGuardedFetch,
  liveProofRunPayload,
  readForeignLedger,
  installSignalTeardown,
  llmCapsFromEntry,
  readGeneratedSecretFromVault,
  referenceLlmCapsOps,
  runLiveStudioDeploy,
  runTeardownOnly,
  UPGRADE_DRILL_CALLS_FILE,
  UPGRADE_DRILL_RESULT_FILE,
  ROLLBACK_DRILL_CALLS_FILE,
  ROLLBACK_DRILL_RESULT_FILE,
} from "../live-studio-deploy.ts";
import type { CallLine } from "../live-studio-deploy.ts";
import type { TailSocket } from "../lib/auth-profile-drill.ts";
import {
  UPGRADE_DRILL_BRICK,
  bumpVersion,
  catalogWithMigration,
  catalogWithVersion,
  releaseBundleSources,
  rollbackDrillMigration,
} from "../lib/upgrade-drill.ts";
import { LOSS_WINDOW_PATTERN, ROLLBACK_DRILL_MECHANISM } from "../lib/rollback-drill-run.ts";
import { UPGRADE_DRILL_MECHANISM } from "../lib/upgrade-drill-run.ts";
import type { DrillReleases } from "../lib/upgrade-drill-run.ts";

// Story R53: the live Studio deploy proof's whole flow, offline. Cloudflare's API is the fake (real SQLite D1, documented
// shapes); the deployed Worker is stood in for by a small simulator that checks what the real gate and signed route check
// (the access key, the control-plane signature, the workspace) against the secrets the fake says the Worker was given, and
// debits the wallet in the fake's D1. What this proves: the script's logic (Studio's routes on the real client, the guard,
// the ledger, the evidence, the teardown). What it does not: that Cloudflare and the bundled Worker behave as documented;
// the live run settles that.

const TOKEN = "cfut_LiveStudioProofOfflineTokenR53aaaaaaaaaaaaaaaaaaaa";
const REVOKED = "cfut_RevokedStudioProofOfflineTokenR53bbbbbbbbbbbbbbbbbb";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT_SECRET = "offline-root-secret-r53-0123456789abcdef";

/** Story 3.6: the payment state the fake reference app and the fake Cashfree sandbox share. */
interface PaymentWorld {
  /** Story 3.7: `webhookPath` is the app's own webhook the order notifies (credit-wallet's unless a plan order). */
  orders: Map<string, { ws: string; user: string; amount: number; sessionId: string; paid: boolean; script: string; origin: string; webhookPath?: string }>;
  ordersCreated: number;
  webhooks: number;
  cashfreeUrls: string[];
  /** The fake app credits this instead of the order's amount (a broken app). */
  creditMilli?: number;
  /** Cashfree refuses the payment. */
  payFails?: boolean;
  /** Cashfree never delivers the webhook. */
  noWebhook?: boolean;
  /** Story 3.7: the fake app's plan webhook switches the plan but refills this instead of the plan's credits (a broken app). */
  planRefillMilli?: number;
  /** Story 3.7: the fake app's plan webhook applies every delivery again (a broken app with no idempotency). */
  planNotIdempotent?: boolean;
  /** Story 3.7: the fake app upgrades on a direct /subscriptions/change (a broken app). */
  directUpgrade?: boolean;
  /** Story 3.7: every plan webhook the app received, with its answer. */
  planWebhooks?: Array<{ status: number; answer: string | null }>;
}
const paymentWorld = (patch: Partial<PaymentWorld> = {}): PaymentWorld => ({ orders: new Map(), ordersCreated: 0, webhooks: 0, cashfreeUrls: [], ...patch });
const CASHFREE_APP_ID = "TEST_offline_cashfree_app_id_3_6";
const CASHFREE_SECRET_KEY = "cfsk_ma_test_offline_secret_key_story_3_6";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** Stands in for the deployed Worker: the gate's key check, the signed /__px/workflow-runs route, and the debit it runs. */
/** Cloudflare's record of each simulated Workflow run, by instance id, as GET .../instances/{id} answers it. */
type RunRecords = Map<string, Record<string, unknown>>;

function workerSimulator(fake: FakeCloudflare, runs: RunRecords = new Map()) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const script = url.hostname.split(".")[0]!;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const key = fake.secretOf(script, "POC_ACCESS_KEY");
    if (!key || request.headers.get(KEY_HEADER) !== key) return json(401, { error: "unauthorized" });
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname !== WORKFLOW_RUNS_PATH || request.method !== "POST") return json(404, {});
    const secret = fake.secretOf(script, "PX_TELEMETRY_SECRET")!;
    const body = await request.text();
    const refusal = await checkControlPlaneSignature(request, { secret, body, nowMs: Date.now(), path: WORKFLOW_RUNS_PATH });
    if (refusal) return json(refusal.status, { error: { code: refusal.code } });
    const parsed = JSON.parse(body) as { requestId: string; graphId: string; workspaceId?: string; payload?: { userId?: unknown } };
    if (!parsed.workspaceId) return json(400, { error: { code: "NO_WORKSPACE" } });
    if (!isTenantWorkspaceId(parsed.workspaceId)) return json(400, { error: { code: "BAD_WORKSPACE" } });
    const dbName = `${script}-db`;
    const graph = JSON.parse(
      String(fake.rows(dbName, `SELECT graph FROM poc_graphs WHERE workspace_id = '__app__' AND id = '${parsed.graphId}'`)[0]!.graph),
    ) as { nodes: Array<{ type: string; data: { amount?: number } }> };
    const amount = graph.nodes.find((n) => n.type === "credit-wallet.debit")!.data.amount! * 1000;
    // As the real executor: credit-wallet.debit needs a userId in the run's input. Without one the run is accepted (202) and the
    // Workflow completes with the debit node failed, so nothing is charged: what live run 1 met.
    if (typeof parsed.payload?.userId !== "string") {
      runs.set(parsed.requestId, {
        status: "complete",
        success: true,
        error: null,
        output: { ok: false, outputs: {}, failed: { debit: "invalid input: userId: Invalid input: expected string, received undefined" }, skipped: [] },
        params: {},
        start: null,
        end: null,
        steps: [{ type: "step", name: "load graph-1", success: true, attempts: [{}] }],
      });
      return json(202, { id: parsed.requestId, workspaceId: parsed.workspaceId });
    }
    const balance = Number(fake.rows(dbName, `SELECT balance_milli FROM credit_wallets WHERE workspace_id = '${parsed.workspaceId}'`)[0]!.balance_milli);
    fake.exec(dbName, "UPDATE credit_wallets SET balance_milli = ? WHERE workspace_id = ?", [balance - amount, parsed.workspaceId]);
    fake.exec(
      dbName,
      "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason) VALUES (?, ?, ?, 'deduction', ?, ?, 'graph run')",
      [crypto.randomUUID(), parsed.workspaceId, parsed.payload.userId, amount, balance - amount],
    );
    return json(202, { id: parsed.requestId, workspaceId: parsed.workspaceId });
  };
}

const testBundle = async (input: { project: string; envName: string; files: Record<string, string> }) => ({
  code: `// bundled ${input.project} ${input.envName} (${Object.keys(input.files).length} files)\nexport class GraphRunner {}\nexport default { fetch() { return new Response("ok"); } };`,
});

/** Story 6.12: a tail socket that opens at once and delivers nothing (no network in offline tests). */
function silentTailConnect(): TailSocket {
  return {
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      if (type === "open") queueMicrotask(() => listener({ data: null }));
    },
    close() {},
  } as unknown as TailSocket;
}

function world(fakeOptions: Partial<Parameters<typeof createFakeCloudflare>[0]> = {}) {
  const runs: RunRecords = new Map();
  const instanceReads: string[] = [];
  const fake = createFakeCloudflare({
    token: TOKEN,
    accountId: ACCOUNT,
    tokenKind: "user",
    instanceDetails: (workflowName, instanceId) => {
      instanceReads.push(`${workflowName}/${instanceId}`);
      return runs.get(instanceId) ?? null;
    },
    ...fakeOptions,
  });
  const root = mkdtempSync(join(tmpdir(), "live-studio-"));
  roots.push(root);
  const store = memoryStore();
  const lines: string[] = [];
  const deps = {
    credentials: { token: TOKEN, accountId: ACCOUNT },
    rootSecret: ROOT_SECRET,
    revokedToken: REVOKED,
    cloudflareFetch: fake.fetch,
    workerFetch: workerSimulator(fake, runs),
    bundle: testBundle,
    ledgerStore: store,
    randomHex: (n: number) => randomBytes(n).toString("hex"),
    root,
    log: (line: string) => lines.push(line),
    sleep: async () => {},
    pollTimeoutMs: 5_000,
    pollIntervalMs: 1,
    // Story 6.12: the reference flow always opens a tail; offline it is a socket that opens and stays silent.
    connectTail: silentTailConnect,
  };
  return { fake, root, store, lines, deps, runs, instanceReads };
}

describe("scripts/live-studio-deploy.ts, offline against the fake Cloudflare", () => {
  test(
    "the whole flow passes: connect, deploy preview and production, redeploy with no writes, wallet proof, revoked token, evidence, teardown",
    { timeout: 120_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      const result = await runLiveStudioDeploy(deps);
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      expect(result.project).toMatch(/^tangebricks-test-[0-9a-f]{8}$/);

      const steps = result.steps as Record<string, Record<string, unknown>>;
      expect(steps.connect).toMatchObject({ httpStatus: 201, status: "active" });
      expect(steps.deploy_preview).toMatchObject({ action: "create", healthzStatus: 200 });
      expect(steps.deploy_production).toMatchObject({ healthzStatus: 200 });
      expect(String(steps.deploy_production!.workerUrl)).toBe(`https://px-${result.project}-production.fake-subdomain.workers.dev`);
      expect(steps.redeploy).toMatchObject({
        preview: { action: "noop", changes: [], mutatingCallCount: 0 },
        production: { action: "noop", changes: [], mutatingCallCount: 0 },
        writeCalls: 0,
      });
      expect(result.writesDuringRedeploy).toBe(0);
      expect(steps.wallet).toMatchObject({
        runStatus: 202,
        afterRun: { deductions: 1, balanceMilli: 95_000 },
        noWorkspace: { status: 400, code: "NO_WORKSPACE" },
        badWorkspace: { status: 400, code: "BAD_WORKSPACE" },
        final: { deductions: 1, balanceMilli: 95_000 },
      });
      expect(steps.revoked).toMatchObject({ verifyHttpStatus: 422, deployRefused: true });

      // teardown left nothing, and nothing was ever created outside the prefix
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);
      expect(fake.state().workflows).toEqual([]);
      expect(result.teardown!.removed.map((r) => r.name).every((n) => n.startsWith(`px-${result.project}-`))).toBe(true);
      expect(result.teardown!.removed.map((r) => r.kind).sort()).toEqual([
        "d1_database",
        "d1_database",
        "worker_script",
        "worker_script",
        "workflow",
        "workflow",
      ]);

      // the evidence: written, recorded with integrity, and free of every secret
      const resultText = readFileSync(join(root, "evidence", "deployed", RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", CALLS_FILE), "utf8");
      const integrity = JSON.parse(readFileSync(join(root, "evidence", "deployed", "integrity.json"), "utf8")) as {
        files: Record<string, { runTimestamp: string }>;
      };
      expect(integrity.files[`evidence/deployed/${RESULT_FILE}`]?.runTimestamp).toBe(result.commandStartedAt);
      for (const secret of [TOKEN, REVOKED, ACCOUNT, ROOT_SECRET]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
    },
  );

  test("the debit is charged to the proof's user (the executor requires one), exactly once", { timeout: 120_000 }, async () => {
    const { fake, deps } = world();
    let ledgerUsers: unknown[] = [];
    const original = deps.workerFetch;
    const result = await runLiveStudioDeploy({
      ...deps,
      workerFetch: async (request) => {
        const res = await original(request);
        const host = new URL(request.url).hostname;
        if (request.method === "POST" && host.includes("-production."))
          ledgerUsers = fake.rows(`${host.split(".")[0]}-db`, "SELECT user_id FROM credit_ledger WHERE type = 'deduction'").map((r) => r.user_id);
        return res;
      },
    });
    expect(result.completed, result.stoppedBecause ?? "").toBe(true);
    expect(ledgerUsers).toEqual([LIVE_PROOF_USER_ID]);
    expect(liveProofRunPayload("ws_x")).toEqual({ userId: LIVE_PROOF_USER_ID, workspaceId: "ws_x" });
  });

  test(
    "when the run is accepted but the debit does not land, Cloudflare's record of the run says why (read-only, pinned, redacted)",
    { timeout: 120_000 },
    async () => {
      const { fake, deps, instanceReads } = world();
      // a payload without the user, as live run 1 sent: the run is accepted (202), its debit node fails, nothing is charged
      const original = deps.workerFetch;
      const result = await runLiveStudioDeploy({
        ...deps,
        workerFetch: async (request) => {
          if (request.method === "POST" && new URL(request.url).pathname === WORKFLOW_RUNS_PATH) {
            const body = JSON.parse(await request.clone().text()) as { payload?: Record<string, unknown> };
            if (body.payload) {
              delete body.payload.userId;
              const text = JSON.stringify(body);
              const headers = new Headers(request.headers);
              // re-sign the altered body, as a client that sent it so would have
              const secret = fake.secretOf(new URL(request.url).hostname.split(".")[0]!, "PX_TELEMETRY_SECRET")!;
              for (const [k, v] of Object.entries(await signControlPlaneRequest(secret, "POST", WORKFLOW_RUNS_PATH, text))) headers.set(k, v);
              return original(new Request(request.url, { method: "POST", headers, body: text }));
            }
          }
          return original(request);
        },
      });
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause).toMatch(/debited the workspace exactly once/);
      const wallet = (result.steps as Record<string, Record<string, unknown>>).wallet!;
      expect(wallet.instance).toMatchObject({ found: true, status: "complete", ok: false, failed: { debit: expect.stringMatching(/userId/) } });
      expect(instanceReads).toHaveLength(1);
      expect(instanceReads[0]).toMatch(/^px-tangebricks-test-[0-9a-f]{8}-production-graphs\/[0-9a-f-]{36}$/);
      const reads = fake.requests.filter((r) => r.path.includes("/instances/"));
      expect(reads.every((r) => r.method === "GET" && r.path.startsWith("/client/v4/accounts/{account}/workflows/"))).toBe(true);
      expect(JSON.stringify(wallet)).not.toContain(TOKEN);
    },
  );

  test("a second run moves the older evidence to attempts/", { timeout: 120_000 }, async () => {
    const { root, deps } = world();
    await runLiveStudioDeploy(deps);
    const again = await runLiveStudioDeploy({ ...deps, ledgerStore: memoryStore() });
    expect(again.completed).toBe(true);
    expect(existsSync(join(root, "evidence", "deployed", "attempts"))).toBe(true);
  });

  test("an unledgered px-tangebricks-test-* resource in the account stops the run before anything is created", async () => {
    const { fake, deps } = world();
    fake.seedDatabase("px-tangebricks-test-deadbeef-preview-db");
    await expect(runLiveStudioDeploy(deps)).rejects.toThrow(LiveProofRefusal);
    await expect(runLiveStudioDeploy({ ...deps, ledgerStore: memoryStore() })).rejects.toThrow(/does not list/);
    expect(fake.state().databases.map((d) => d.name)).toEqual(["px-tangebricks-test-deadbeef-preview-db"]);
    expect(fake.state().scripts).toEqual([]);
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test(
    "a token Cloudflare reports without D1 Edit stops at connect (422, D1 named), creates nothing, and keeps the canonical result",
    { timeout: 60_000 },
    async () => {
      const { fake, root, deps } = world({ tokenKind: "account", tokenGroups: ["Account Settings Read", "Workers Scripts Write", "Queues Write"] });
      const result = await runLiveStudioDeploy(deps);
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause).toMatch(/^verify-and-save \(the token must be active with every required permission\) failed/);
      expect(result.stoppedBecause).toMatch(/D1: Edit/);
      expect((result.steps as Record<string, Record<string, unknown>>).connect).toMatchObject({ httpStatus: 422, status: "active" });
      expect(result.steps.deploy_preview).toBeUndefined();
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
      // a failure is an attempt only: no canonical result is written
      expect(existsSync(join(root, "evidence", "deployed", RESULT_FILE))).toBe(false);
      const attempts = readdirSync(join(root, "evidence", "deployed", "attempts"));
      expect(attempts.some((f) => f.endsWith(`-${RESULT_FILE}`))).toBe(true);
      const integrity = JSON.parse(readFileSync(join(root, "evidence", "deployed", "integrity.json"), "utf8")) as { files: Record<string, unknown> };
      expect(Object.keys(integrity.files).some((k) => k.startsWith("evidence/deployed/attempts/"))).toBe(true);
    },
  );

  test("a failed run after a passing one leaves the passing canonical result in place", { timeout: 120_000 }, async () => {
    const { fake, root, deps } = world();
    const pass = await runLiveStudioDeploy(deps);
    expect(pass.completed).toBe(true);
    const canonical = readFileSync(join(root, "evidence", "deployed", RESULT_FILE), "utf8");
    fake.fail({
      when: (m, p) => m === "POST" && p.endsWith("/d1/database"),
      respond: { status: 500, body: { success: false, errors: [{ code: 7500, message: "simulated D1 outage" }] } },
    });
    const failed = await runLiveStudioDeploy({ ...deps, ledgerStore: memoryStore() });
    expect(failed.completed).toBe(false);
    expect(failed.stoppedBecause).toMatch(/CLOUDFLARE_ERROR|simulated D1 outage/);
    expect(readFileSync(join(root, "evidence", "deployed", RESULT_FILE), "utf8")).toBe(canonical);
  });

  test("the calls file is covered by the integrity record through its hash in the result", { timeout: 120_000 }, async () => {
    const { root, deps } = world();
    await runLiveStudioDeploy(deps);
    const resultJson = JSON.parse(readFileSync(join(root, "evidence", "deployed", RESULT_FILE), "utf8")) as { callsSha256: string };
    const callsText = readFileSync(join(root, "evidence", "deployed", CALLS_FILE), "utf8");
    expect(resultJson.callsSha256).toBe(createHash("sha256").update(callsText).digest("hex"));
  });

  test("the account's workers.dev subdomain never reaches a written evidence file; the hashes cover the redacted bytes", { timeout: 120_000 }, async () => {
    const { root, deps } = world({ subdomain: "example-acct" });
    const result = await runLiveStudioDeploy(deps);
    expect(result.completed, result.stoppedBecause ?? "").toBe(true);
    // the run itself used the real address
    const steps = result.steps as Record<string, Record<string, unknown>>;
    expect(String(steps.deploy_production!.workerUrl)).toBe(`https://px-${result.project}-production.example-acct.workers.dev`);

    const dir = join(root, "evidence", "deployed");
    const written: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk : (p: string) => written.push(p))(join(d, e.name));
    };
    walk(dir);
    expect(written.length).toBeGreaterThan(0);
    for (const file of written) expect(readFileSync(file, "utf8"), file).not.toContain("example-acct");

    const resultText = readFileSync(join(dir, RESULT_FILE), "utf8");
    const callsText = readFileSync(join(dir, CALLS_FILE), "utf8");
    const parsed = JSON.parse(resultText) as { callsSha256: string; steps: Record<string, { workerUrl?: string }> };
    expect(parsed.steps.deploy_production!.workerUrl).toBe(`https://px-${result.project}-production.<account-subdomain>.workers.dev`);
    expect(parsed.callsSha256).toBe(createHash("sha256").update(callsText).digest("hex"));
    const integrity = JSON.parse(readFileSync(join(dir, "integrity.json"), "utf8")) as { files: Record<string, { sha256: string }> };
    expect(integrity.files[`evidence/deployed/${RESULT_FILE}`]!.sha256).toBe(createHash("sha256").update(resultText).digest("hex"));
  });

  test("a Global API Key, or a 'revoked' token that is the deploy token itself, is refused before anything is sent", async () => {
    const { fake, deps } = world();
    await expect(runLiveStudioDeploy({ ...deps, credentials: { token: "0123456789abcdef0123456789abcdef01234", accountId: ACCOUNT } })).rejects.toThrow(
      /Global API Key/,
    );
    await expect(runLiveStudioDeploy({ ...deps, revokedToken: TOKEN })).rejects.toThrow(/CLOUDFLARE_API_TOKEN itself/);
    expect(fake.requests).toEqual([]);
  });

  test("a 'revoked' token Cloudflare still says is active stops step 6 with no upload made with it", { timeout: 120_000 }, async () => {
    const { fake, deps } = world();
    const other = createFakeCloudflare({ token: REVOKED, accountId: ACCOUNT, tokenKind: "user" });
    // requests carrying the "revoked" token reach a second fake that knows it as active
    const both = (request: Request) => (request.headers.get("authorization") === `Bearer ${REVOKED}` ? other.fetch(request) : fake.fetch(request));
    const result = await runLiveStudioDeploy({ ...deps, cloudflareFetch: both });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/ACTIVE at Cloudflare/);
    expect(other.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(other.state().scripts).toEqual([]);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  test("a ledger that still lists resources refuses a new run; --teardown removes exactly them", async () => {
    const { fake, deps } = world();
    const ledger = openLedger(
      deps.ledgerStore,
      () => "a1b2c3d4",
      () => new Date(),
      STUDIO_TEST_NAME_POLICY,
    );
    ledger.planned("d1_database", "px-tangebricks-test-a1b2c3d4-preview-db");
    const id = fake.seedDatabase("px-tangebricks-test-a1b2c3d4-preview-db");
    ledger.created("d1_database", "px-tangebricks-test-a1b2c3d4-preview-db", id);
    fake.seedDatabase("px-tangebricks-test-ffffffff-preview-db"); // someone else's: never touched
    await expect(runLiveStudioDeploy(deps)).rejects.toThrow(/run with --teardown first/);
    const removed = await runTeardownOnly(deps);
    expect(removed.removed).toEqual([{ kind: "d1_database", name: "px-tangebricks-test-a1b2c3d4-preview-db" }]);
    expect(removed.unledgered).toEqual([{ kind: "d1_database", name: "px-tangebricks-test-ffffffff-preview-db" }]);
    expect(fake.state().databases.map((d) => d.name)).toEqual(["px-tangebricks-test-ffffffff-preview-db"]);
  });
});

describe("the write guard", () => {
  const setup = () => {
    const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT });
    const ledger = openLedger(
      memoryStore(),
      () => "a1b2c3d4",
      () => new Date(),
      STUDIO_TEST_NAME_POLICY,
    );
    const log: CallLine[] = [];
    const guarded = createGuardedFetch({ fetch: fake.fetch, accountId: ACCOUNT, ownPrefix: "px-tangebricks-test-a1b2c3d4-", ledger, log, phase: () => "test" });
    const req = (method: string, path: string, body?: unknown) =>
      new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    return { fake, ledger, guarded, req, log };
  };

  test("refuses any write to a name or id that is not this run's own, before it reaches Cloudflare", async () => {
    const { fake, guarded, req } = setup();
    await expect(guarded(req("DELETE", "/workers/scripts/projectx-poc-0a1b2c3d"))).rejects.toThrow(/does not carry/);
    await expect(guarded(req("DELETE", "/workers/scripts/px-tangebricks-test-ffffffff-preview"))).rejects.toThrow(/does not carry/);
    await expect(guarded(req("POST", "/d1/database", { name: "my-production-db" }))).rejects.toThrow(/does not carry/);
    const other = fake.seedDatabase("someone-elses-db");
    await expect(guarded(req("POST", `/d1/database/${other}/query`, { sql: "DROP TABLE x" }))).rejects.toThrow(/not one of this run's databases/);
    await expect(guarded(req("PUT", "/workflows/unrelated", { class_name: "X", script_name: "y" }))).rejects.toThrow(/does not carry/);
    await expect(guarded(req("POST", "/tokens", {}))).rejects.toThrow(/not a write this proof makes/);
    expect(fake.requests).toHaveLength(0);
  });

  test("story 6.4: a Time Travel restore passes only where the run allows it (the drill's data-restore phase, its production database)", async () => {
    const { fake, ledger, req } = setup();
    const log: CallLine[] = [];
    let phase = "code-rollback";
    let allowedDb = "";
    const guarded = createGuardedFetch({
      fetch: fake.fetch,
      accountId: ACCOUNT,
      ownPrefix: "px-tangebricks-test-a1b2c3d4-",
      ledger,
      log,
      phase: () => phase,
      allowD1Restore: (databaseId) => phase === "data-restore" && databaseId === allowedDb,
    });
    const create = async (name: string) => ((await (await guarded(req("POST", "/d1/database", { name }))).json()) as { result: { uuid: string } }).result.uuid;
    const prodDb = await create("px-tangebricks-test-a1b2c3d4-production-db");
    const previewDb = await create("px-tangebricks-test-a1b2c3d4-preview-db");
    allowedDb = prodDb;
    const bookmark = ((await (await guarded(req("GET", `/d1/database/${prodDb}/time_travel/bookmark`))).json()) as { result: { bookmark: string } }).result
      .bookmark;
    const restore = (db: string) => guarded(req("POST", `/d1/database/${db}/time_travel/restore?bookmark=${encodeURIComponent(bookmark)}`));
    const before = fake.requests.length;
    // another phase, or this run's other database, is refused before it is sent
    await expect(restore(prodDb)).rejects.toThrow(/not a write this proof makes/);
    phase = "data-restore";
    await expect(restore(previewDb)).rejects.toThrow(/not a write this proof makes/);
    const other = fake.seedDatabase("owners-production-db");
    await expect(restore(other)).rejects.toThrow(/not one of this run's databases/);
    expect(fake.requests.length).toBe(before);
    const restored = await restore(prodDb);
    expect(restored.status).toBe(200);
    expect(log.at(-1)).toMatchObject({ method: "POST", write: true });
  });

  test("is pinned to the one account: a request naming any other account is refused, read or write", async () => {
    const { fake, guarded } = setup();
    const other = "ffffffffffffffffffffffffffffffff";
    const at = (method: string, path: string) =>
      new Request(`https://api.cloudflare.com/client/v4/accounts/${other}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } });
    await expect(guarded(at("GET", "/workers/scripts"))).rejects.toThrow(/another account/);
    await expect(guarded(at("DELETE", "/workers/scripts/px-tangebricks-test-a1b2c3d4-preview"))).rejects.toThrow(/another account/);
    expect(fake.requests).toHaveLength(0);
  });

  test("inspects what an upload binds to: only ledgered databases and this run's own Workflow, Worker and queue", async () => {
    const { fake, ledger, guarded, req } = setup();
    const own = "px-tangebricks-test-a1b2c3d4-preview";
    const created = await guarded(req("POST", "/d1/database", { name: `${own}-db` }));
    const ownDb = ((await created.json()) as { result: { uuid: string } }).result.uuid;
    const foreignDb = fake.seedDatabase("owners-production-db");
    const upload = (bindings: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
      const form = new FormData();
      form.set(
        "metadata",
        new Blob([JSON.stringify({ main_module: "worker.mjs", compatibility_date: "2026-10-01", bindings, ...extra })], { type: "application/json" }),
        "metadata.json",
      );
      form.set("worker.mjs", new Blob(["export class GraphRunner {} export default {};"], { type: "application/javascript+module" }), "worker.mjs");
      return new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${own}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: form,
      });
    };
    const before = fake.requests.length;
    await expect(guarded(upload([{ type: "d1", name: "DB", database_id: foreignDb }]))).rejects.toThrow(/not a database this run ledgered/);
    await expect(guarded(upload([{ type: "workflow", name: "GRAPH_RUNNER", workflow_name: "owners-workflow", class_name: "GraphRunner" }]))).rejects.toThrow(
      /Workflow "owners-workflow"/,
    );
    await expect(guarded(upload([{ type: "service", name: "S", service: "owners-api" }]))).rejects.toThrow(/Worker "owners-api"/);
    await expect(guarded(upload([{ type: "kv_namespace", name: "KV", namespace_id: "abc" }]))).rejects.toThrow(/type kv_namespace/);
    // Story 3.5: a Workers AI binding names no resource; anything riding on it (an AI Gateway, another account) is refused.
    await expect(guarded(upload([{ type: "ai", name: "AI", gateway: { id: "owners-gateway" } }]))).rejects.toThrow(/type ai carries more than a name/);
    await expect(guarded(upload([], { tail_consumers: [{ service: "owners-tail" }] }))).rejects.toThrow(/tail consumer/);
    expect(fake.requests.length).toBe(before);
    const ok = await guarded(
      upload([
        { type: "d1", name: "DB", database_id: ownDb },
        { type: "plain_text", name: "PX_ENVIRONMENT", text: "preview" },
        { type: "workflow", name: "GRAPH_RUNNER", workflow_name: `${own}-graphs`, class_name: "GraphRunner" },
        { type: "ai", name: "AI" },
      ]),
    );
    expect(ok.status).toBe(200);
    expect(ledger.has("worker_script", own)).toBe(true);
    // a Workflow may only point at this run's Worker
    await expect(guarded(req("PUT", `/workflows/${own}-graphs`, { class_name: "GraphRunner", script_name: "owners-api" }))).rejects.toThrow(
      /would point at Worker "owners-api"/,
    );
    const wf = await guarded(req("PUT", `/workflows/${own}-graphs`, { class_name: "GraphRunner", script_name: own }));
    expect(wf.status).toBe(200);
  });

  test("Cloudflare's API host only; a refusal is a RequestGuardError that the REST client passes on unchanged (not 'unreachable')", async () => {
    const { fake, guarded } = setup();
    const elsewhere = new Request(`https://api.example.com/client/v4/accounts/${ACCOUNT}/workers/scripts`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await expect(guarded(elsewhere)).rejects.toBeInstanceOf(RequestGuardError);
    const plain = new Request(`http://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await expect(guarded(plain)).rejects.toThrow(/not Cloudflare's API/);
    const client = createClient({ credentials: { token: TOKEN, accountId: "ffffffffffffffffffffffffffffffff" }, fetch: guarded, sleep: async () => {} });
    const error = await client.listScripts().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RequestGuardError);
    expect(client.calls).toHaveLength(0); // no retry, no "network_error" record
    expect(fake.requests).toHaveLength(0);
  });

  test("only the Worker and database write subpaths this run uses are allowed; PUT .../content and the like are refused", async () => {
    const { fake, guarded, req } = setup();
    const own = "px-tangebricks-test-a1b2c3d4-preview";
    await expect(guarded(req("PUT", `/workers/scripts/${own}/content`, {}))).rejects.toThrow(/not a write this proof makes/);
    await expect(guarded(req("PUT", `/workers/scripts/${own}/tails`, {}))).rejects.toThrow(/not a write this proof makes/);
    await expect(guarded(req("POST", `/workers/scripts/${own}`, {}))).rejects.toThrow(/not a write this proof makes/);
    const created = await guarded(req("POST", "/d1/database", { name: `${own}-db` }));
    const id = ((await created.json()) as { result: { uuid: string } }).result.uuid;
    await expect(guarded(req("POST", `/d1/database/${id}/time_travel/restore`, {}))).rejects.toThrow(/not a write this proof makes/);
    expect(fake.requests.filter((r) => r.method !== "GET").map((r) => r.path)).toEqual(["/client/v4/accounts/{account}/d1/database"]);
  });

  test("a settings PATCH is inspected for what it binds to", async () => {
    const { fake, guarded } = setup();
    const own = "px-tangebricks-test-a1b2c3d4-preview";
    const foreignDb = fake.seedDatabase("owners-production-db");
    const patch = (settings: Record<string, unknown>) => {
      const form = new FormData();
      form.set("settings", new Blob([JSON.stringify(settings)], { type: "application/json" }), "settings.json");
      return new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${own}/settings`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: form,
      });
    };
    await expect(guarded(patch({ bindings: [{ type: "d1", name: "DB", database_id: foreignDb }] }))).rejects.toThrow(/not a database this run ledgered/);
    await expect(guarded(patch({ bindings: [{ type: "service", name: "S", service: "owners-api" }] }))).rejects.toThrow(/Worker "owners-api"/);
    expect(fake.requests).toHaveLength(0);
  });

  test("no account address escapes the pin through an empty segment or another spelling, reads included", async () => {
    const { fake, guarded } = setup();
    const other = "ffffffffffffffffffffffffffffffff";
    const at = (path: string) => new Request(`https://api.cloudflare.com${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await expect(guarded(at(`/client/v4//accounts/${other}/workers/scripts`))).rejects.toBeInstanceOf(RequestGuardError);
    await expect(guarded(at(`/client/v4/accounts/${ACCOUNT}//workers/scripts`))).rejects.toThrow(/empty segment/);
    await expect(guarded(at(`/client/v4/x/accounts/${other}/workers/scripts`))).rejects.toThrow(/outside the pinned shape/);
    await expect(guarded(at(`/client/v4/accounts`))).rejects.toThrow(/outside the pinned shape/);
    expect(fake.requests).toHaveLength(0);
  });

  test("a write body that is not JSON is a guard refusal, not a SyntaxError", async () => {
    const { fake, guarded } = setup();
    const raw = (method: string, path: string, body: string) =>
      new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body,
      });
    for (const [method, path] of [
      ["PUT", "/workflows/px-tangebricks-test-a1b2c3d4-preview-graphs"],
      ["POST", "/d1/database"],
      ["POST", "/queues"],
    ] as const) {
      const error = await guarded(raw(method, path, "{not json")).catch((e: unknown) => e);
      expect(error, `${method} ${path}`).toBeInstanceOf(RequestGuardError);
      expect(String((error as Error).message)).toMatch(/is not JSON/);
      const array = await guarded(raw(method, path, "[1]")).catch((e: unknown) => e);
      expect(array).toBeInstanceOf(RequestGuardError);
    }
    expect(fake.requests).toHaveLength(0);
  });

  test("writes a create to the ledger before it is sent, and records its id after", async () => {
    const { fake, ledger, guarded, req } = setup();
    fake.fail({ when: (m, p) => m === "POST" && p.endsWith("/d1/database"), times: 1, respond: "network-error" });
    await expect(guarded(req("POST", "/d1/database", { name: "px-tangebricks-test-a1b2c3d4-preview-db" }))).rejects.toThrow();
    expect(ledger.entries()).toMatchObject([{ kind: "d1_database", name: "px-tangebricks-test-a1b2c3d4-preview-db", status: "creating" }]);
    const res = await guarded(req("POST", "/d1/database", { name: "px-tangebricks-test-a1b2c3d4-preview-db" }));
    expect(res.status).toBe(200);
    expect(ledger.entries()[0]).toMatchObject({ status: "created" });
    expect(ledger.entries()[0]!.id).toMatch(/[0-9a-f-]{36}/);
  });
});

describe("scripts/live-studio-deploy.ts --blueprint core-auth (story 1.19), offline against the fake Cloudflare", () => {
  /** Stands in for the deployed core-auth Worker: /healthz and (story 6.17, the free auth profile) Better Auth's
   * email-code sign-up and sign-in with the code in the outbox, which answer only when the upload carried nodejs_compat and
   * the Worker holds BETTER_AUTH_SECRET (as better-auth needs both). */
  function coreAuthWorker(fake: FakeCloudflare, options: { leakySignIn?: boolean } = {}) {
    const codes = new Map<string, string>();
    const users = new Set<string>();
    const outbox: Array<{ kind: string; recipient: string; body: string }> = [];
    const base = workerSimulator(fake);
    return async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === "/api/message-outbox") {
        const script = url.hostname.split(".")[0]!;
        if (request.headers.get(KEY_HEADER) !== fake.secretOf(script, "POC_ACCESS_KEY")) return new Response("{}", { status: 404 });
        const messages = outbox.filter((m) => m.recipient === url.searchParams.get("recipient")).reverse();
        return new Response(JSON.stringify({ messages }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!url.pathname.startsWith("/api/auth/")) return base(request);
      const script = url.hostname.split(".")[0]!;
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (request.headers.get(KEY_HEADER) !== fake.secretOf(script, "POC_ACCESS_KEY")) return json(401, { error: "unauthorized" });
      if (!JSON.stringify(fake.metadataOf(script)?.compatibility_flags ?? []).includes("nodejs_compat"))
        return json(500, { error: "No such module node:crypto" });
      if (!fake.secretOf(script, "BETTER_AUTH_SECRET")) return json(500, { error: "Missing required secret BETTER_AUTH_SECRET" });
      if (request.headers.get("origin") !== url.origin) return json(403, { code: "MISSING_OR_NULL_ORIGIN" });
      const body = (await request.json()) as { email: string; otp?: string; type?: string };
      if (url.pathname === "/api/auth/sign-up/email" || url.pathname === "/api/auth/sign-in/email") return json(403, { error: { code: "PASSWORDS_DISABLED" } });
      if (url.pathname === "/api/auth/email-otp/send-verification-otp") {
        const code = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
        codes.set(body.email, code);
        outbox.push({ kind: "email-otp", recipient: body.email, body: `Your sign-in code is ${code}` });
        return json(200, { success: true });
      }
      if (url.pathname === "/api/auth/sign-in/email-otp") {
        // a Worker that fails the second sign-in and echoes its signing secret in the error: the proof must still hide it
        if (options.leakySignIn && users.has(body.email))
          return json(500, { message: `sign-in broke; secret was ${fake.secretOf(script, "BETTER_AUTH_SECRET")}` });
        if (!body.otp || codes.get(body.email) !== body.otp) return json(400, { code: "INVALID_OTP" });
        codes.delete(body.email);
        users.add(body.email);
        return json(200, { token: `session-${randomBytes(8).toString("hex")}`, user: { email: body.email } });
      }
      return json(404, {});
    };
  }
  const nodeCryptoBundle = async (input: { project: string; envName: string; files: Record<string, string> }) => ({
    code: `import { randomBytes } from "node:crypto";\n// bundled ${input.project} ${input.envName}\nexport class GraphRunner {}\nexport default { fetch() { return new Response(String(randomBytes(1).length)); } };`,
  });

  test(
    "one approval deploys preview as the agent, email sign-in works, no secret is in any answer or the evidence, and teardown leaves nothing",
    { timeout: 120_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      let generated: string | null = null;
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "core-auth",
        bundle: nodeCryptoBundle,
        workerFetch: coreAuthWorker(fake),
        readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const steps = result.steps as Record<string, Record<string, unknown>>;
      expect(steps.deploy_preview).toMatchObject({
        approval: { code: "APPROVAL_REQUIRED", generate: ["generate BETTER_AUTH_SECRET"], approvedStatus: 200 },
        healthzStatus: 200,
      });
      expect(steps.emailSignIn).toEqual({ signUpStatus: 200, signInStatus: 200, sameUser: true });
      expect(steps.secretScan).toMatchObject({ answersHoldingASecret: 0 });
      expect(steps.deploy_production).toBeUndefined(); // the core-auth proof is preview only
      expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);

      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);

      const resultText = readFileSync(join(root, "evidence", "deployed", CORE_AUTH_RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", CORE_AUTH_CALLS_FILE), "utf8");
      expect(existsSync(join(root, "evidence", "deployed", RESULT_FILE))).toBe(false); // the invoice-flow evidence is untouched
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, generated!]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
    },
  );

  test("sign-in fails after the deploy: the generated value is hidden in the stop reason, the log and the attempt evidence", { timeout: 120_000 }, async () => {
    const { fake, root, lines, deps } = world();
    let generated: string | null = null;
    const result = await runLiveStudioDeploy({
      ...deps,
      blueprint: "core-auth",
      bundle: nodeCryptoBundle,
      workerFetch: coreAuthWorker(fake, { leakySignIn: true }),
      readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
    });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/email-code sign-in on the deployed preview failed/);
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.stoppedBecause).not.toContain(generated!);
    expect(lines.join(" ")).not.toContain(generated!);
    const attempts = join(root, "evidence", "deployed", "attempts");
    const files = readdirSync(attempts).filter((f) => f.includes("studio-core-auth"));
    expect(files).toHaveLength(2);
    for (const f of files) expect(readFileSync(join(attempts, f), "utf8")).not.toContain(generated!);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  test("a preview Worker that would not run (no nodejs_compat) stops the proof at sign-up, and still tears down", { timeout: 120_000 }, async () => {
    const { fake, deps } = world();
    const result = await runLiveStudioDeploy({ ...deps, blueprint: "core-auth", workerFetch: coreAuthWorker(fake) }); // testBundle imports nothing from node:
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/email-code sign-up on the deployed preview failed/);
    expect(result.teardown!.leftBehind).toEqual([]);
  });
});

describe("scripts/live-studio-deploy.ts --blueprint reference-ai-saas (story 3.1), offline against the fake Cloudflare", () => {
  /**
   * Stands in for the deployed public reference app: the static assets the fake says the newest version carries (GET /,
   * /app.js), and, in public mode, /healthz and core-auth's cookie sign-up, sign-in, sign-out and /me plus the workspace
   * routes WITHOUT the key; anything else needs the key, as the real gate does. Story 3.3: password reset and sign-in
   * links through an outbox that only the access key reads (anyone else gets the same 404 as a missing path).
   */
  function referenceWorker(
    fake: FakeCloudflare,
    ai: { modelCalls: number; uploadBindings: unknown[] } = { modelCalls: 0, uploadBindings: [] },
    pay: PaymentWorld = paymentWorld(),
  ) {
    const users = new Map<string, string>();
    const sessions = new Map<string, string>();
    const workspaces = new Map<string, string[]>();
    const outbox: Array<{ kind: string; recipient: string; body: string }> = [];
    const otpCodes = new Map<string, string>();
    const linkTokens = new Map<string, string>();
    // Story 6.18: passkeys as core-auth answers them (challenge cookie, single-use challenge, origin and owner checks); the
    // signature itself is verified by the real library in the workerd tests, not by this fake.
    const passkeyChallenges = new Map<string, { challenge: string; user?: string }>();
    const passkeys = new Map<string, string>();
    // Story 3.8: API keys (minted by a signed-in owner), the sample_usage_entries entity behind them, the audit log, and /mcp as
    // the real sdk handler with the reference template's own derived tools.
    const apiKeys = new Map<string, { id: string; scopes: string[] }>();
    let auditClock = 0;
    const ledgerRows = new Map<string, Record<string, unknown>>();
    const auditEvents: Array<Record<string, unknown>> = [];
    const mcpDb = openSqliteD1(":memory:");
    const mcpReady = mcpDb.prepare(PX_RATE_LIMITS_DDL).run();
    const referenceAssembly = assemble(referencePreset, catalog);
    if (!referenceAssembly.ok) throw new Error(referenceAssembly.errors.join("; "));
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    const mcpHandler = createAppMcpHandler({
      tools: withEntityTools(JSON.parse(referenceAssembly.files["mcp-tools.json"]!), JSON.parse(referenceAssembly.files["src/entities.json"]!)),
      authenticate: async (token) => {
        const k = apiKeys.get(token);
        if (!k) return { ok: false, status: 401, code: "INVALID_API_KEY", message: "Invalid API key" };
        return { ok: true, caller: { keyId: k.id, workspaceId: "ws", actorId: `apikey:${k.id}`, allowsMethod: (m) => k.scopes.includes("*") || m === "GET" } };
      },
      audit: {
        record: async (_db, _ws, entry) =>
          auditEvents.push({
            action: entry.action,
            actor_id: entry.actorId,
            target_id: entry.targetId,
            metadata: entry.metadata ?? {},
            via_capability: true,
            created_at: new Date(Date.UTC(2026, 10, 29) + (auditClock += 1)).toISOString(),
          }),
      },
      dispatch: (request) => handle(request),
      db: () => mcpDb,
    });
    const handle = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const script = url.hostname.split(".")[0]!;
      const served = fake.servedAssetsOf(script);
      const assetPath = url.pathname === "/" ? "/index.html" : url.pathname;
      if (request.method === "GET" && served?.[assetPath])
        return withAssetSecurityHeaders(new Response(served[assetPath]!.text, { status: 200, headers: { "content-type": served[assetPath]!.contentType } }));
      const isPublic = url.pathname.startsWith("/api/") || url.pathname === "/mcp" || (url.pathname === "/healthz" && request.method === "GET");
      if (!isPublic)
        return request.headers.get(KEY_HEADER) === fake.secretOf(script, "POC_ACCESS_KEY") ? json(200, { ok: true }) : json(401, { error: "unauthorized" });
      if (url.pathname === "/healthz") return json(200, { ok: true });
      if (url.pathname === "/mcp") {
        await mcpReady;
        return mcpHandler({ req: { raw: request }, env: {} });
      }
      if (!fake.secretOf(script, "BETTER_AUTH_SECRET")) return json(500, { error: "Missing required secret BETTER_AUTH_SECRET" });
      // Story 3.7: subscription-plans' webhook, as the deployed app runs it: only a Cashfree signature made with the
      // Worker's PX_PAYMENT_SECRET_KEY counts; a paid plan order switches the plan and refills its credits once.
      if (url.pathname === "/api/plans/webhook" && request.method === "POST") {
        const answer = (status: number, body: Record<string, unknown>) => {
          (pay.planWebhooks ??= []).push({ status, answer: typeof body.status === "string" ? body.status : null });
          return json(status, body);
        };
        const secret = fake.secretOf(script, "PX_PAYMENT_SECRET_KEY");
        if (!secret) return answer(503, { error: { code: "NOT_CONFIGURED" } });
        const raw = await request.text();
        const ts = request.headers.get("x-webhook-timestamp") ?? "";
        const expected = createHmac("sha256", secret)
          .update(ts + raw)
          .digest("base64");
        if (request.headers.get("x-webhook-signature") !== expected || Math.abs(Date.now() - Number(ts)) > 300_000)
          return answer(401, { error: { code: "INVALID_SIGNATURE" } });
        const orderId = (JSON.parse(raw) as { data?: { order?: { order_id?: string } } }).data?.order?.order_id ?? "";
        const order = pay.orders.get(orderId);
        if (!order || !orderId.startsWith("plan_")) return answer(200, { received: true, status: "ignored" });
        if (!order.paid) return answer(409, { error: { code: "PAYMENT_NOT_CONFIRMED" }, status: "ACTIVE" });
        const dbName = `${script}-db`;
        const row = fake.rows(dbName, `SELECT status FROM sub_plan_orders WHERE order_id = '${orderId}'`)[0];
        if (row?.status === "applied" && !pay.planNotIdempotent) return answer(200, { received: true, status: "already_processed" });
        fake.exec(dbName, "UPDATE sub_plan_orders SET status = 'applied', refilled = 1 WHERE order_id = ?", [orderId]);
        fake.exec(dbName, "UPDATE sub_subscriptions SET plan_id = 'pro' WHERE workspace_id = ?", [order.ws]);
        const refill = pay.planRefillMilli ?? 1_000_000;
        const balance = Number(fake.rows(dbName, `SELECT balance_milli FROM credit_wallets WHERE workspace_id = '${order.ws}'`)[0]?.balance_milli ?? 0);
        fake.exec(dbName, "UPDATE credit_wallets SET balance_milli = ? WHERE workspace_id = ?", [balance + refill, order.ws]);
        fake.exec(
          dbName,
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES (?, ?, 'system', 'topup', ?, ?, 'plan credits', ?)",
          [
            randomBytes(6).toString("hex"),
            order.ws,
            refill,
            balance + refill,
            `plan-credits:pro:order:${orderId}${pay.planNotIdempotent ? `:${randomBytes(2).toString("hex")}` : ""}`,
          ],
        );
        fake.exec(
          dbName,
          "INSERT INTO audit_events (id, workspace_id, actor_id, actor_type, action, target_type, target_id, via_capability) VALUES (?, ?, 'system', 'system', 'subscription.plan_upgraded', 'subscription', 'pro', 1)",
          [`aud_${randomBytes(8).toString("hex")}`, order.ws],
        );
        return answer(200, { received: true, status: "applied", planId: "pro" });
      }
      // Story 3.6: credit-wallet's webhook, as the deployed app runs it: the provider calls it with no session and no
      // origin; only a Cashfree signature made with the Worker's PX_PAYMENT_SECRET_KEY counts, and it credits once.
      if (url.pathname === "/api/payments/webhook" && request.method === "POST") {
        pay.webhooks += 1;
        const secret = fake.secretOf(script, "PX_PAYMENT_SECRET_KEY");
        if (!secret) return json(503, { code: "NOT_CONFIGURED" });
        const raw = await request.text();
        const ts = request.headers.get("x-webhook-timestamp") ?? "";
        const expected = createHmac("sha256", secret)
          .update(ts + raw)
          .digest("base64");
        if (request.headers.get("x-webhook-signature") !== expected || Math.abs(Date.now() - Number(ts)) > 300_000)
          return json(401, { error: "Invalid webhook signature" });
        const orderId = (JSON.parse(raw) as { data?: { order?: { order_id?: string } } }).data?.order?.order_id ?? "";
        const order = pay.orders.get(orderId);
        if (!order) return json(200, { status: "ignored" });
        const dbName = `${script}-db`;
        const row = fake.rows(dbName, `SELECT processed FROM credit_orders WHERE order_id = '${orderId}'`)[0];
        if (!order.paid || Number(row?.processed) === 1) return json(200, { status: "already_processed" });
        const credit = pay.creditMilli ?? order.amount * 1000;
        const balance = Number(fake.rows(dbName, `SELECT balance_milli FROM credit_wallets WHERE workspace_id = '${order.ws}'`)[0]?.balance_milli ?? 0);
        fake.exec(dbName, "UPDATE credit_wallets SET balance_milli = ? WHERE workspace_id = ?", [balance + credit, order.ws]);
        fake.exec(
          dbName,
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES (?, ?, ?, 'topup', ?, ?, 'payment', ?)",
          [randomBytes(6).toString("hex"), order.ws, order.user, credit, balance + credit, `order:${orderId}`],
        );
        fake.exec(dbName, "UPDATE credit_orders SET processed = 1 WHERE order_id = ?", [orderId]);
        return json(200, { status: "PAID", credited: true });
      }
      const bearer = /^Bearer (sk_live_\w+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!bearer && request.method !== "GET" && request.headers.get("origin") !== url.origin) return json(403, { code: "CSRF_ORIGIN_MISMATCH" });
      const apiKey = bearer ? apiKeys.get(bearer) : undefined;
      // Story 3.9: audit-trail's own-events read (actor=self) with a key, as `pnpm app:audit` sends it.
      if (url.pathname === "/api/audit/events" && bearer) {
        if (!apiKey) return json(401, { error: { code: "INVALID_API_KEY" } });
        if (url.searchParams.get("actor") !== "self") return json(403, { error: { code: "FORBIDDEN_PERMISSION" } });
        const own = auditEvents.filter((e) => e.actor_id === `apikey:${apiKey.id}`).reverse();
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return json(200, { events: own.slice(offset, offset + Number(url.searchParams.get("limit") ?? 50)) });
      }
      if (url.pathname.startsWith("/api/sample_usage_entries")) {
        if (!apiKey) return json(401, { error: { code: "INVALID_API_KEY" } });
        if (!apiKey.scopes.includes("*") && request.method !== "GET")
          return json(403, { error: { code: "API_KEY_SCOPE", message: "This API key may only read" } });
        const id = url.pathname.split("/")[3];
        if (!id && request.method === "POST") {
          const body = (await request.json()) as Record<string, unknown>;
          if (typeof body.title !== "string") return json(400, { error: { code: "VALIDATION_ERROR" } });
          const item = { id: randomBytes(8).toString("hex"), ...body };
          ledgerRows.set(item.id, item);
          return json(201, { item });
        }
        const item = id ? ledgerRows.get(decodeURIComponent(id)) : undefined;
        return item && request.method === "GET" ? json(200, { item }) : json(404, { error: { code: "NOT_FOUND" } });
      }
      const cookie = /better-auth\.session_token=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      const user = cookie ? sessions.get(cookie) : undefined;
      // Story 3.5: llm-gateway as the --llm-check deploy runs it (workspace cap 1, wallet reservation first), on the
      // fake's own preview D1 (the real migrated tables). Only a 200 reaches the "model".
      if (url.pathname === "/api/ai/generate") {
        if (!user) return json(401, { error: { code: "UNAUTHORIZED" } });
        ai.uploadBindings = ((fake.metadataOf(script)?.bindings as unknown[] | undefined) ?? []).slice();
        const ws = request.headers.get("x-workspace-id") ?? "";
        if (!/^[0-9a-f-]{36}$/.test(ws)) return json(400, { error: "Missing workspace context" });
        const dbName = `${script}-db`;
        const balance = Number(fake.rows(dbName, `SELECT balance_milli FROM credit_wallets WHERE workspace_id = '${ws}'`)[0]?.balance_milli ?? 0);
        const calls = Number(fake.rows(dbName, `SELECT calls FROM ai_daily_call_counters WHERE scope = 'ws:${ws}'`)[0]?.calls ?? 0);
        if (calls >= 1) return json(429, { error: "This workspace's daily limit on AI calls is reached", code: "DAILY_CAP_REACHED" });
        if (balance < 1000) return json(402, { error: "Insufficient credits", code: "INSUFFICIENT_CREDITS" });
        ai.modelCalls += 1;
        const day = new Date().toISOString().slice(0, 10);
        fake.exec(dbName, "UPDATE credit_wallets SET balance_milli = balance_milli - 1000 WHERE workspace_id = ?", [ws]);
        fake.exec(
          dbName,
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES (?, ?, ?, 'deduction', -1000, ?, 'AI generation (reserved)', ?)",
          [randomBytes(6).toString("hex"), ws, user, balance - 1000, `ai:ail_${randomBytes(6).toString("hex")}`],
        );
        for (const scope of ["global", `ws:${ws}`])
          fake.exec(
            dbName,
            "INSERT INTO ai_daily_call_counters (scope, day, calls) VALUES (?, ?, 1) ON CONFLICT (scope, day) DO UPDATE SET calls = calls + 1",
            [scope, day],
          );
        fake.exec(
          dbName,
          "INSERT INTO ai_generation_logs (id, workspace_id, user_id, provider, model, cost_credits, billing_status) VALUES (?, ?, ?, 'workers-ai', '@cf/ibm-granite/granite-4.0-h-micro', 1, 'charged')",
          [`ail_${randomBytes(6).toString("hex")}`, ws, user],
        );
        return json(200, {
          result: { text: "ready", provider: "workers-ai", model: "@cf/ibm-granite/granite-4.0-h-micro", billed: true, costCredits: 1, completionTokens: 2 },
        });
      }
      const body = request.method === "GET" ? {} : ((await request.json().catch(() => ({}))) as { email?: string; password?: string; name?: string });
      const signIn = (email: string) => {
        const token = randomBytes(12).toString("hex");
        sessions.set(token, email);
        return json(
          200,
          { token, user: { id: `u_${email}`, email } },
          { "set-cookie": `better-auth.session_token=${token}; Path=/; HttpOnly; Secure; SameSite=Lax` },
        );
      };
      // Story 6.17: core-auth's "free" auth profile: passwords refused, sign-up and sign-in by emailed code.
      if (url.pathname === "/api/auth/methods")
        return json(200, { profile: "free", passwords: false, emailOtp: true, magicLink: true, passkeys: false, social: [] });
      if (["/api/auth/sign-up/email", "/api/auth/sign-in/email", "/api/auth/request-password-reset", "/api/auth/reset-password"].includes(url.pathname))
        return json(403, { error: { code: "PASSWORDS_DISABLED", message: "Passwords are off for this app", methods: "/api/auth/methods" } });
      if (url.pathname === "/api/auth/email-otp/send-verification-otp") {
        const code = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
        otpCodes.set(body.email!, code);
        outbox.push({ kind: "email-otp", recipient: body.email!, body: `Your sign-in code is ${code}` });
        return json(200, { success: true });
      }
      if (url.pathname === "/api/auth/sign-in/email-otp") {
        const otp = (body as { otp?: string }).otp;
        if (!otp || otpCodes.get(body.email!) !== otp) return json(400, { code: "INVALID_OTP" });
        otpCodes.delete(body.email!);
        users.set(body.email!, "");
        return signIn(body.email!);
      }
      if (url.pathname === "/api/auth/sign-out") {
        if (cookie) sessions.delete(cookie);
        return json(200, { success: true }, { "set-cookie": "better-auth.session_token=; Max-Age=0; Path=/" });
      }
      if (url.pathname === "/api/message-outbox") {
        if (request.headers.get(KEY_HEADER) !== fake.secretOf(script, "POC_ACCESS_KEY")) return json(404, {});
        const recipient = url.searchParams.get("recipient");
        return json(200, { messages: outbox.filter((m) => m.recipient === recipient).reverse() });
      }
      if (url.pathname === "/api/auth/sign-in/magic-link") {
        if (users.has(body.email!)) {
          const token = randomBytes(12).toString("hex");
          linkTokens.set(token, body.email!);
          outbox.push({ kind: "magic-link", recipient: body.email!, body: `Sign in: ${url.origin}/#magic-token=${token}` });
        }
        return json(200, { status: true });
      }
      if (url.pathname === "/api/auth/magic-link/confirm") {
        if (["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "")) return json(403, { error: { code: "CROSS_SITE_REFUSED" } });
        const token = (body as { token?: string }).token ?? "";
        const owner = linkTokens.get(token);
        if (!owner) return json(400, { error: { code: "INVALID_TOKEN" } });
        linkTokens.delete(token);
        const session = randomBytes(12).toString("hex");
        sessions.set(session, owner);
        return json(
          200,
          { ok: true, user: { email: owner } },
          { "set-cookie": `better-auth.session_token=${session}; Path=/; HttpOnly; Secure; SameSite=Lax` },
        );
      }
      // Story 6.18: passkeys.
      if (url.pathname.startsWith("/api/auth/passkey/")) {
        const challengeCookie = /better-auth\.better-auth-passkey=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
        const issue = (options: Record<string, unknown>, owner?: string) => {
          const id = randomBytes(8).toString("hex");
          const challenge = randomBytes(16).toString("base64url");
          passkeyChallenges.set(id, { challenge, ...(owner ? { user: owner } : {}) });
          return json(200, { ...options, challenge }, { "set-cookie": `better-auth.better-auth-passkey=${id}; Path=/; HttpOnly; Secure; Max-Age=300` });
        };
        const consume = (type: string) => {
          const entry = challengeCookie ? passkeyChallenges.get(challengeCookie) : undefined;
          if (challengeCookie) passkeyChallenges.delete(challengeCookie);
          const response = (body as { response?: { id?: string; response?: { clientDataJSON?: string } } }).response;
          const client = JSON.parse(Buffer.from(response?.response?.clientDataJSON ?? "", "base64url").toString() || "{}") as Record<string, unknown>;
          const ok = entry && client.type === type && client.challenge === entry.challenge && client.origin === url.origin;
          return ok ? { entry, id: response!.id! } : null;
        };
        if (url.pathname === "/api/auth/passkey/generate-register-options") {
          if (!user) return json(401, { code: "UNAUTHORIZED" });
          return issue({ rp: { id: url.hostname, name: url.hostname }, user: { id: randomBytes(8).toString("base64url"), name: user } }, user);
        }
        if (url.pathname === "/api/auth/passkey/verify-registration") {
          if (!user) return json(401, { code: "UNAUTHORIZED" });
          const done = consume("webauthn.create");
          if (!done || done.entry.user !== user) return json(400, { code: "CHALLENGE_NOT_FOUND" });
          passkeys.set(done.id, user);
          return json(200, { id: `pk_${done.id}`, userId: `u_${user}`, credentialID: done.id });
        }
        if (url.pathname === "/api/auth/passkey/generate-authenticate-options") return issue({ rpId: url.hostname, userVerification: "required" });
        if (url.pathname === "/api/auth/passkey/verify-authentication") {
          const done = consume("webauthn.get");
          if (!done) return json(400, { code: "CHALLENGE_NOT_FOUND" });
          const owner = passkeys.get(done.id);
          if (!owner) return json(401, { code: "PASSKEY_NOT_FOUND" });
          return signIn(owner);
        }
        return json(404, {});
      } // Story 3.7: subscription-plans as the reference app runs it (free plan 100 credits on the first read, a priced
      // plan only through checkout and the verified webhook), on the fake's own preview D1.
      if (["/api/subscriptions/current", "/api/subscriptions/change", "/api/subscriptions/checkout"].includes(url.pathname)) {
        if (!user) return json(401, { error: { code: "UNAUTHORIZED" } });
        const dbName = `${script}-db`;
        const ws = request.headers.get("x-workspace-id") ?? "";
        if (!/^[0-9a-f-]{36}$/.test(ws)) return json(400, { error: { code: "MISSING_WORKSPACE_CONTEXT" } });
        if (fake.rows(dbName, `SELECT plan_id FROM sub_subscriptions WHERE workspace_id = '${ws}'`).length === 0) {
          fake.exec(dbName, "INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('free', 'Free', 0, 'month')", []);
          fake.exec(dbName, "INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('pro', 'Pro', 100, 'month')", []);
          fake.exec(
            dbName,
            "INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES (?, 'free', 'active', '2036-01-01T00:00:00.000Z')",
            [ws],
          );
          // The free plan's credits as the build running now grants them: the template's 100, or 150 once the scripted
          // change-live-app step's build (the preview Worker's second upload) is live.
          const uploads = fake.requests.filter(
            (r) =>
              (r.method === "PUT" && r.path.endsWith(`/workers/scripts/${script}`)) ||
              (r.method === "POST" && r.path.endsWith(`/workers/scripts/${script}/versions`)),
          ).length;
          const free = uploads >= 2 ? 150_000 : 100_000;
          fake.exec(dbName, "INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES (?, ?) ON CONFLICT(workspace_id) DO NOTHING", [ws, free]);
          fake.exec(
            dbName,
            "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES (?, ?, 'system', 'topup', ?, ?, 'plan credits', 'plan-credits:free:0')",
            [randomBytes(6).toString("hex"), ws, free, free],
          );
        }
        const planId = () => String(fake.rows(dbName, `SELECT plan_id FROM sub_subscriptions WHERE workspace_id = '${ws}'`)[0]!.plan_id);
        if (url.pathname === "/api/subscriptions/current") return json(200, { subscription: { workspace_id: ws, plan_id: planId(), status: "active" } });
        if (url.pathname === "/api/subscriptions/change") {
          if (pay.directUpgrade) {
            fake.exec(dbName, "UPDATE sub_subscriptions SET plan_id = 'pro' WHERE workspace_id = ?", [ws]);
            return json(200, { subscription: { plan_id: "pro" } });
          }
          return json(402, { error: { code: "PAYMENT_REQUIRED", message: "needs a payment" }, code: "PAYMENT_REQUIRED" });
        }
        if (!fake.secretOf(script, "PX_PAYMENT_KEY_ID") || !fake.secretOf(script, "PX_PAYMENT_SECRET_KEY"))
          return json(503, { error: { code: "NOT_CONFIGURED" } });
        if ((body as { customerPhone?: string }).customerPhone === undefined) return json(400, { error: { code: "CUSTOMER_DETAILS_REQUIRED" } });
        const orderId = `plan_${randomBytes(12).toString("hex")}`;
        const sessionId = `session_${randomBytes(12).toString("hex")}`;
        fake.exec(
          dbName,
          "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, status) VALUES (?, ?, ?, 'pro', 100, 'INR', 'pending')",
          [orderId, ws, user],
        );
        pay.orders.set(orderId, { ws, user, amount: 1, sessionId, paid: false, script, origin: url.origin, webhookPath: "/api/plans/webhook" });
        pay.ordersCreated += 1;
        return json(201, {
          order: { orderId, planId: "pro", amountMinor: 100, currency: "INR", status: "pending" },
          order_id: orderId,
          payment_session_id: sessionId,
        });
      }
      // Story 3.6: the wallet balance and credit-wallet's payment routes (Cashfree's sandbox, the provider the test deploy
      // is configured with), on the fake's own preview D1.
      if (["/api/wallet", "/api/payments/create-order", "/api/payments/verify"].includes(url.pathname)) {
        if (!user) return json(401, { error: "Unauthorized" });
        const dbName = `${script}-db`;
        const ws = request.headers.get("x-workspace-id") ?? "";
        if (url.pathname === "/api/payments/verify") {
          const orderId = (body as { order_id?: string }).order_id ?? "";
          const row = fake.rows(dbName, `SELECT processed FROM credit_orders WHERE order_id = '${orderId}'`)[0];
          if (!row) return json(404, { error: "Order not found" });
          return json(200, { status: Number(row.processed) === 1 ? "PAID" : "pending", credited: false, processed: Number(row.processed) === 1 });
        }
        if (!/^[0-9a-f-]{36}$/.test(ws)) return json(400, { error: "Missing workspace context" });
        fake.exec(dbName, "INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES (?, 0) ON CONFLICT(workspace_id) DO NOTHING", [ws]);
        if (url.pathname === "/api/wallet")
          return json(200, {
            currentBalanceMilli: Number(fake.rows(dbName, `SELECT balance_milli FROM credit_wallets WHERE workspace_id = '${ws}'`)[0]!.balance_milli),
          });
        if (!fake.secretOf(script, "PX_PAYMENT_KEY_ID") || !fake.secretOf(script, "PX_PAYMENT_SECRET_KEY")) return json(503, { code: "NOT_CONFIGURED" });
        const amount = (body as { amount?: number }).amount ?? 0;
        if ((body as { customerPhone?: string }).customerPhone === undefined) return json(400, { code: "CUSTOMER_DETAILS_REQUIRED" });
        const orderId = `order_${randomBytes(8).toString("hex")}`;
        const sessionId = `session_${randomBytes(12).toString("hex")}`;
        fake.exec(dbName, "INSERT INTO credit_orders (order_id, workspace_id, user_id, amount, processed) VALUES (?, ?, ?, ?, 0)", [orderId, ws, user, amount]);
        pay.orders.set(orderId, { ws, user, amount, sessionId, paid: false, script, origin: url.origin });
        pay.ordersCreated += 1;
        return json(200, { payment_session_id: sessionId, order_id: orderId });
      }
      if (!["/api/auth/me", "/api/workspaces", "/api/api-keys", "/api/audit/events"].includes(url.pathname)) return json(404, {});
      if (!user) return json(401, { error: { code: "UNAUTHORIZED" } });
      if (url.pathname === "/api/api-keys" && request.method === "POST") {
        const rawKey = `sk_live_${randomBytes(24).toString("hex")}`;
        const id = `key_${randomBytes(6).toString("hex")}`;
        apiKeys.set(rawKey, { id, scopes: (body as { scopes?: string[] }).scopes ?? ["*"] });
        // A row that only looks like the app's (not written through the capability): the proof must not count it.
        auditEvents.push({ action: "mcp.tool_call", target_id: "forged", metadata: { phase: "outcome", status: 200, keyId: id }, via_capability: false });
        return json(201, { rawKey, key: { id } });
      }
      if (url.pathname === "/api/audit/events") return json(200, { events: auditEvents.filter((e) => e.action === url.searchParams.get("action")) });
      if (url.pathname === "/api/auth/me") return json(200, { user: { id: `u_${user}`, email: user } });
      if (url.pathname === "/api/workspaces" && request.method === "POST") {
        workspaces.set(user, [...(workspaces.get(user) ?? []), body.name!]);
        return json(201, { workspace: { id: crypto.randomUUID(), name: body.name } });
      }
      if (url.pathname === "/api/workspaces") return json(200, { workspaces: (workspaces.get(user) ?? []).map((name) => ({ name, role: "owner" })) });
      return json(404, {});
    };
    return handle;
  }
  /**
   * Story 3.6: Cashfree's sandbox as the payment step reaches it (POST /pg/orders/sessions, the order pay API). Paying an
   * order marks it paid and delivers the signed webhook to the app twice (Cashfree may deliver more than once), signed
   * with the key Studio bound to the Worker. Every request's URL is recorded; nothing leaves the process.
   */
  function fakeCashfree(pay: PaymentWorld, app: (request: Request) => Promise<Response>, fake: FakeCloudflare) {
    return async (request: Request): Promise<Response> => {
      pay.cashfreeUrls.push(request.url);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const url = new URL(request.url);
      if (url.pathname !== "/pg/orders/sessions" || request.method !== "POST") return json(404, { code: "not_found" });
      if (request.headers.get("x-api-version") !== "2023-08-01") return json(400, { code: "api_version_missing" });
      const sent = (await request.json()) as { payment_session_id?: string; payment_method?: { upi?: { channel?: string; upi_id?: string } } };
      const entry = [...pay.orders.entries()].find(([, o]) => o.sessionId === sent.payment_session_id);
      if (!entry || sent.payment_method?.upi?.upi_id !== "testsuccess@gocash") return json(400, { code: "payment_failed" });
      const [orderId, order] = entry;
      if (pay.payFails) return json(400, { code: "request_failed", message: `echo ${orderId}` });
      order.paid = true;
      const deliver = async () => {
        const body = JSON.stringify({
          type: "PAYMENT_SUCCESS_WEBHOOK",
          data: { order: { order_id: orderId, order_amount: order.amount, order_currency: "INR" } },
        });
        const ts = String(Date.now());
        const signature = createHmac("sha256", fake.secretOf(order.script, "PX_PAYMENT_SECRET_KEY") ?? "")
          .update(ts + body)
          .digest("base64");
        await app(
          new Request(`${order.origin}${order.webhookPath ?? "/api/payments/webhook"}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-webhook-timestamp": ts, "x-webhook-signature": signature },
            body,
          }),
        );
      };
      if (!pay.noWebhook) {
        await deliver();
        await deliver();
      }
      return json(200, { cf_payment_id: 7845123001, payment_method: "upi", channel: "collect", action: "custom" });
    };
  }
  const assetBundle = async (input: { project: string; envName: string; files: Record<string, string> }) => ({
    // Story 3.7: the entry's digest, so a changed app (the change-live-app step) uploads a new script, as a real bundle does.
    code: `import { randomBytes } from "node:crypto";\n// bundled ${input.project} ${input.envName}\n// entry ${createHash("sha256")
      .update(input.files["src/index.ts"] ?? "")
      .digest("hex")}\nexport class GraphRunner {}\nexport default { fetch() { return new Response(String(randomBytes(1).length)); } };`,
    compatibilityFlags: ["nodejs_compat"],
  });

  // Story 6.18: the live run's GET /app.js answered as missing right after the landing page was served (a new app.js is a
  // new asset hash, which can appear later than the page). The proof asks again, as it does for "/", instead of failing.
  test(
    "story 6.18: an asset that is not served yet on the first try is asked for again until it is; one never served stops the proof",
    { timeout: 180_000 },
    async () => {
      for (const missingFor of [2, Number.POSITIVE_INFINITY]) {
        const { fake, lines, deps } = world();
        const app = referenceWorker(fake);
        let scriptAsks = 0;
        const result = await runLiveStudioDeploy({
          ...deps,
          blueprint: "reference-ai-saas",
          bundle: assetBundle,
          workerFetch: async (request) => {
            if (new URL(request.url).pathname === "/app.js" && (scriptAsks += 1) <= missingFor)
              return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
            return app(request);
          },
        });
        const steps = result.steps as Record<string, Record<string, unknown>>;
        if (missingFor === 2) {
          expect(result.stoppedBecause, lines.join("\n")).toBeNull();
          expect(steps.publicClient!.script).toMatchObject({ status: 200, attempts: 3, firstStatus: 404 });
        } else {
          expect(result.completed).toBe(false);
          expect(result.stoppedBecause).toMatch(/GET \/app.js serves the page's script/);
        }
        expect(result.teardown!.leftBehind).toEqual([]);
      }
    },
  );

  test(
    "a no-key cookie client loads the landing page, is refused a password, signs up and in by emailed code, creates a workspace, is refused a password reset and signs in by a sign-in link once; unchanged redeploy writes nothing; a changed page is served; teardown leaves nothing",
    { timeout: 180_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      let generated: string | null = null;
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        bundle: assetBundle,
        workerFetch: referenceWorker(fake),
        readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const steps = result.steps as Record<string, Record<string, unknown>>;
      expect(steps.deploy_preview).toMatchObject({ healthzWithoutKey: 200 });
      expect(steps.publicClient).toMatchObject({
        accessKeySent: false,
        landing: { status: 200, isTemplatePage: true, securityHeaders: { xContentTypeOptions: "nosniff" } },
        noSessionWorkspaces: 401,
        authMethods: { status: 200, profile: "free", passwords: false, emailOtp: true },
        passwordSignUp: { status: 403, code: "PASSWORDS_DISABLED" },
        codeMails: { signUp: true, signIn: true },
        signUp: 200,
        signIn: 200,
        sessionCookie: true,
        me: { status: 200, sameUser: true },
        workspaceCreated: { status: 201 },
        workspaceListed: true,
        workflowTriggerWithoutKey: 401,
        readyzWithoutKey: 401,
      });
      expect(steps.email).toMatchObject({
        accessKeySentByClient: false,
        passwordReset: { requestKnown: 403, requestUnknown: 403, code: "PASSWORDS_DISABLED", sameAnswerForUnknownEmail: true, resetMailsInOutbox: 0 },
        outbox: { readWithoutKey: 404, withoutKeyLikeMissingPath: true, readWithKey: 200 },
        magicLink: {
          request: 200,
          mailFound: true,
          linkToAppPage: true,
          tokenOnlyInFragment: true,
          crossSiteConfirm: 403,
          firstUse: { status: 200, sessionCookie: true },
          meByLink: { status: 200, sameUser: true },
          secondUse: { status: 400, refused: true },
          codeSignInAfterLink: 200,
          tokenInAnyAnswer: false,
        },
      });
      // Story 3.8: a second agent through the app's MCP server, with scoped keys only.
      expect(steps.mcp).toMatchObject({
        accessKeySent: false,
        keysCreated: { full: 201, read: 201 },
        withoutKey: 401,
        cookieOnly: 401,
        benchmarkLine12: { outcome: "pass" },
        agent: {
          protocolVersion: "2025-11-25",
          entity: "sample_usage_entries",
          create: { tool: "create_sample_usage_entries", status: 201 },
          read: { tool: "get_sample_usage_entries", status: 200, sameRow: true },
          readOnlyKey: { writeToolsListed: 0, writeRefusedStatus: 403, writeRefusedCode: "API_KEY_SCOPE" },
        },
        sameAnswerOverHttp: true,
        audit: {
          status: 200,
          attemptRows: 3,
          outcomeRows: 3,
          everyAttemptHasOutcome: true,
          rowsNameToolStatusAndKey: true,
          fullKeyOutcomeRows: 2,
          argumentsOrKeysInRows: false,
        },
        // Story 3.9: pnpm app:audit, with each key, lists exactly that key's calls.
        auditCli: {
          benchmarkLine11: { outcome: "pass" },
          keys: [
            { label: "full key", exitCode: 0, listed: ["create_sample_usage_entries 201", "get_sample_usage_entries 200"], match: true, error: null },
            { label: "read-only key", exitCode: 0, listed: ["create_sample_usage_entries 403"], match: true, error: null },
          ],
        },
      });
      expect(steps.redeployUnchanged).toMatchObject({ action: "noop", writeCalls: 0 });
      expect(steps.pageChange).toMatchObject({ newPageServed: true });
      expect(fake.assetUploads().length).toBeGreaterThanOrEqual(4); // three files, then the changed page only
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);

      const resultText = readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_CALLS_FILE), "utf8");
      expect(JSON.parse(resultText).blueprint).toBe("reference-ai-saas");
      expect(callsText).toContain("/assets-upload-session");
      expect(callsText).toContain("/workers/assets/upload");
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, generated!]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
      }
      expect(callsText).not.toMatch(/fake-asset-(upload|completion)-/);
    },
  );

  /** Story 6.1: the drill's releases in memory: A is this catalog, B a patch of the drill brick, the major a major over B. */
  const drillReleases = (patch: Partial<DrillReleases> = {}): DrillReleases => {
    const brick = UPGRADE_DRILL_BRICK;
    const aVersion = catalog.bricks[brick]!.manifest.version;
    const bVersion = bumpVersion(aVersion, "patch");
    const bCatalog = catalogWithVersion(catalog, brick, bVersion);
    return {
      brick,
      a: { tag: "v0.90.0", catalog, brickVersion: aVersion, snapshot: { catalogVersion: catalog.catalogVersion ?? "" } },
      b: { tag: "v0.90.1", catalog: bCatalog, brickVersion: bVersion, snapshot: { catalogVersion: bCatalog.catalogVersion ?? "" } },
      major: { catalog: catalogWithVersion(bCatalog, brick, bumpVersion(bVersion, "major")), brickVersion: bumpVersion(bVersion, "major"), simulated: true },
      snapshotDiff: [{ id: brick, from: aVersion, to: bVersion, sourceChanged: true }],
      ...patch,
    };
  };
  /** Story 6.17: a stand-in for the tail's WebSocket; `emit` delivers one trace event while it is open. */
  function fakeTailSocket() {
    const listeners: Record<string, Array<(event: { data: unknown }) => void>> = {};
    let open = false;
    const urls: string[] = [];
    const socket = {
      addEventListener(type: string, listener: (event: { data: unknown }) => void) {
        (listeners[type] ??= []).push(listener);
        if (type === "open")
          queueMicrotask(() => {
            open = true;
            listener({ data: null });
          });
      },
      close() {
        open = false;
      },
    };
    return {
      connect: (url: string) => {
        urls.push(url);
        return socket as unknown as TailSocket;
      },
      emit(event: Record<string, unknown>) {
        if (open) for (const listener of listeners.message ?? []) listener({ data: JSON.stringify(event) });
      },
      urls,
      isOpen: () => open,
    };
  }

  // Story 6.18: a code sign-in that fails with a 500 is explained from the tail: the refusal and the evidence carry the
  // exception (scrubbed: no code, token or email), and the run still tears down.
  test("story 6.18 --auth-profile-check: a 500 on the code sign-in carries the tail's exception, scrubbed", { timeout: 180_000 }, async () => {
    const { fake, deps } = world();
    const tail = fakeTailSocket();
    const app = referenceWorker(fake);
    let codeSignIns = 0;
    const result = await runLiveStudioDeploy({
      ...deps,
      blueprint: "reference-ai-saas",
      authProfileCheck: true,
      connectTail: tail.connect,
      bundle: assetBundle,
      workerFetch: async (request) => {
        const path = new URL(request.url).pathname;
        const failing = path === "/api/auth/sign-in/email-otp" && (codeSignIns += 1) === 2;
        const body = failing ? ((await request.clone().json()) as { email: string; otp: string }) : null;
        const answer = failing ? new Response("Internal Server Error", { status: 500 }) : await app(request);
        tail.emit({
          outcome: failing ? "exception" : "ok",
          ...(failing
            ? { exceptions: [{ name: "Error", message: `D1_ERROR: boom for ${body!.email} with ${body!.otp}`, stack: "Error: boom\n    at x (worker.js:1)" }] }
            : {}),
          event: { request: { url: request.url, method: request.method }, response: { status: answer.status } },
        });
        return answer;
      },
    });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/sign-in by emailed code without the key, with a session cookie failed/);
    expect(result.stoppedBecause).toMatch(/D1_ERROR: boom for \[email\] with \[(code|secret)\]/);
    expect(result.stoppedBecause).not.toMatch(/@tangebricks\.test|\b\d{6}\b/);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  for (const overCpu of [false, true]) {
    test(
      `story 6.17 --auth-profile-check: the tail opens before the auth traffic and the redeploy; ${overCpu ? "an exceededCpu on a code sign-in stops the proof" : "no auth route over its CPU limit passes"}; the tail is deleted and everything torn down`,
      { timeout: 180_000 },
      async () => {
        const { fake, lines, deps } = world();
        const tail = fakeTailSocket();
        const app = referenceWorker(fake);
        const result = await runLiveStudioDeploy({
          ...deps,
          blueprint: "reference-ai-saas",
          authProfileCheck: true,
          connectTail: tail.connect,
          bundle: assetBundle,
          workerFetch: async (request) => {
            const answer = await app(request);
            const path = new URL(request.url).pathname;
            tail.emit({
              outcome: overCpu && path === "/api/auth/sign-in/email-otp" ? "exceededCpu" : "ok",
              event: { request: { url: request.url, method: request.method } },
            });
            return answer;
          },
        });
        const steps = result.steps as Record<string, Record<string, unknown>>;
        expect(tail.urls).toHaveLength(1);
        expect(steps.cpuTail).toMatchObject({ opened: true });
        // the tail was asked for this run's own preview Worker, and deleted again
        const tailCalls = fake.requests.filter((r) => /\/tails(\/|$)/.test(r.path));
        expect(tailCalls.map((r) => r.method)).toEqual(["POST", "DELETE"]);
        expect(tailCalls[0]!.path).toMatch(/\/workers\/scripts\/px-tangebricks-test-[0-9a-f]{8}-preview\/tails$/);
        expect(tail.isOpen()).toBe(false);
        if (overCpu) {
          expect(result.completed).toBe(false);
          expect(result.stoppedBecause, lines.join("\n")).toMatch(/no exceededCpu \/ 1102 on any auth route in the tail/);
        } else {
          expect(result.stoppedBecause, lines.join("\n")).toBeNull();
          expect(result.completed).toBe(true);
          expect(steps.cpuTail).toMatchObject({ exceededCpu: [], codeSignInAfterRedeploy: 200, passwordSignInAfterRedeploy: 403, tailDeleted: true });
          // Story 6.18: a passkey registered on the code session signs the same user in after sign-out; its replay is refused.
          expect(steps.cpuTail!.passkey).toEqual({
            registerOptions: 200,
            registered: 200,
            registeredToUser: true,
            signOut: 200,
            signedOutMe: 401,
            authOptions: 200,
            signIn: 200,
            sameUser: true,
            me: 200,
            replay: 400,
          });
          const passkeyPaths = lines.join("\n");
          expect(passkeyPaths).toMatch(/7\. passkey: registered 200, passkey sign-in 200 \(same user: true\), replay 400/);
          expect(Number(steps.cpuTail!.authEvents)).toBeGreaterThanOrEqual(4);
        }
        expect(result.teardown!.leftBehind).toEqual([]);
      },
    );
  }

  /** Story 6.12: the position of the tail's DELETE and of the teardown's first Worker DELETE in the fake's requests. */
  const tailDeleteBeforeTeardown = (fake: FakeCloudflare) => {
    const tailDelete = fake.requests.findIndex((r) => r.method === "DELETE" && /\/tails\/[^/]+$/.test(r.path));
    const scriptDelete = fake.requests.findIndex((r) => r.method === "DELETE" && /\/workers\/scripts\/[^/]+$/.test(r.path));
    return { tailDelete, scriptDelete };
  };

  test(
    "story 6.12: a default reference run (no --auth-profile-check) tails its preview Worker; a 500 the tail saw is recorded, scrubbed, the verdict unchanged, the tail deleted before the teardown",
    { timeout: 180_000 },
    async () => {
      const { fake, lines, deps } = world();
      const tail = fakeTailSocket();
      const app = referenceWorker(fake);
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        connectTail: tail.connect,
        bundle: assetBundle,
        workerFetch: async (request) => {
          const answer = await app(request);
          const path = new URL(request.url).pathname;
          // the tail reports a 500 on /api/workspaces that the client never saw (the intermittent case)
          const failing = path === "/api/workspaces" && request.method === "POST";
          tail.emit({
            outcome: failing ? "exception" : "ok",
            ...(failing ? { exceptions: [{ name: "Error", message: `boom with ${TOKEN} for user-1@tangebricks.test`, stack: "Error: boom" }] } : {}),
            event: { request: { url: `${request.url}?k=${TOKEN}`, method: request.method }, response: { status: failing ? 500 : answer.status } },
          });
          return answer;
        },
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const steps = result.steps as Record<string, Record<string, unknown>>;
      expect(steps.cpuTail).toBeUndefined();
      const recorded = steps.tail as unknown as { opened: boolean; events: number; failures: Array<Record<string, unknown>> };
      expect(recorded.opened).toBe(true);
      expect(recorded.events).toBeGreaterThan(5);
      expect(recorded.failures).toHaveLength(1);
      expect(recorded.failures[0]).toMatchObject({ method: "POST", path: "/api/workspaces", status: 500, outcome: "exception" });
      const text = JSON.stringify(recorded);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("@tangebricks.test");
      expect(text).toMatch(/boom with \[[^\]]+\] for \[email\]/);
      // the tail is this run's own preview Worker's, closed and deleted before the teardown
      const tailCalls = fake.requests.filter((r) => /\/tails(\/|$)/.test(r.path));
      expect(tailCalls.map((r) => r.method)).toEqual(["POST", "DELETE"]);
      expect(tailCalls[0]!.path).toMatch(/\/workers\/scripts\/px-tangebricks-test-[0-9a-f]{8}-preview\/tails$/);
      expect(tail.isOpen()).toBe(false);
      const order = tailDeleteBeforeTeardown(fake);
      expect(order.tailDelete).toBeGreaterThan(-1);
      expect(order.tailDelete).toBeLessThan(order.scriptDelete);
      expect(result.teardown!.leftBehind).toEqual([]);
    },
  );

  test("story 6.12: a tail that cannot open (403) is recorded and the reference run still completes", { timeout: 180_000 }, async () => {
    const { fake, lines, deps } = world();
    fake.fail({
      when: (m, p) => m === "POST" && p.endsWith("/tails"),
      respond: { status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } },
    });
    const result = await runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", bundle: assetBundle, workerFetch: referenceWorker(fake) });
    expect(result.stoppedBecause, lines.join("\n")).toBeNull();
    expect(result.completed).toBe(true);
    const recorded = (result.steps as Record<string, Record<string, unknown>>).tail!;
    expect(recorded.opened).toBe(false);
    expect(String(recorded.error)).toMatch(/could not open a tail .*HTTP 403/);
    expect(JSON.stringify(recorded)).not.toContain(TOKEN);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  test(
    "story 6.12: a reference run refused after the tail opened still records the tail's failures, then closes and deletes it before the teardown",
    { timeout: 180_000 },
    async () => {
      const { fake, deps } = world();
      const tail = fakeTailSocket();
      const app = referenceWorker(fake);
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        connectTail: tail.connect,
        bundle: assetBundle,
        workerFetch: async (request) => {
          const path = new URL(request.url).pathname;
          const failing = path === "/api/workspaces" && request.method === "POST";
          const answer = failing ? new Response("Internal Server Error", { status: 500 }) : await app(request);
          tail.emit({
            outcome: failing ? "exception" : "ok",
            ...(failing ? { exceptions: [{ name: "Error", message: "D1_ERROR: no such table", stack: "Error: D1_ERROR" }] } : {}),
            event: { request: { url: request.url, method: request.method }, response: { status: answer.status } },
          });
          return answer;
        },
      });
      expect(result.completed).toBe(false);
      const recorded = (result.steps as Record<string, Record<string, unknown>>).tail as unknown as {
        opened: boolean;
        failures: Array<Record<string, unknown>>;
      };
      expect(recorded.opened).toBe(true);
      expect(recorded.failures[0]).toMatchObject({ path: "/api/workspaces", status: 500 });
      expect(JSON.stringify(recorded.failures[0])).toContain("D1_ERROR: no such table");
      expect(tail.isOpen()).toBe(false);
      const order = tailDeleteBeforeTeardown(fake);
      expect(order.tailDelete).toBeGreaterThan(-1);
      expect(order.tailDelete).toBeLessThan(order.scriptDelete);
      expect(result.teardown!.leftBehind).toEqual([]);
    },
  );

  test("story 6.17 --auth-profile-check is refused outside the reference proof and beside the other drills, before anything is sent", async () => {
    const { deps } = world();
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "core-auth", authProfileCheck: true })).rejects.toThrow(
      /--auth-profile-check runs only with --blueprint reference-ai-saas/,
    );
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", authProfileCheck: true, ejectCheck: true })).rejects.toThrow(
      /cannot run with --upgrade-check, --rollback-check or --eject-check/,
    );
  });

  /** The version of the drill brick in the lock a bundle is asked to build. */
  const lockedVersion = (files: Record<string, string>) =>
    (JSON.parse(files["project.json"] ?? "{}") as { bricks?: Array<{ id: string; version: string }> }).bricks?.find((b) => b.id === UPGRADE_DRILL_BRICK)
      ?.version;

  test(
    "story 6.1 --upgrade-check: A deployed and checked, upgrade available (patch), proposed by the agent and accepted, preview then production on B with only generated files changed, a major refused with nothing written, rollback to A with the data intact; torn down",
    { timeout: 240_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      const releases = drillReleases();
      const bundledVersions: Array<string | undefined> = [];
      let generated: string | null = null;
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        upgradeCheck: true,
        upgradeReleases: releases,
        bundleSources: releaseBundleSources([releases.a, releases.b]),
        bundle: async (input) => {
          bundledVersions.push(lockedVersion(input.files));
          return assetBundle(input);
        },
        workerFetch: referenceWorker(fake),
        readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const upgrade = (result.steps as Record<string, Record<string, unknown>>).upgrade!;
      const [a, b] = [releases.a.brickVersion, releases.b.brickVersion];
      expect(upgrade).toMatchObject({
        ran: true,
        brick: UPGRADE_DRILL_BRICK,
        releases: { a: { tag: "v0.90.0", brickVersion: a }, b: { tag: "v0.90.1", brickVersion: b }, major: { simulated: true } },
        atA: { lockVersion: a, signUp: 200, workspaceCreated: 201, checks: { healthz: 200, landing: 200, signIn: 200, workspaceFromAStillThere: true } },
        available: { status: 200, upgradeAvailable: true, highest: "patch", bricks: [{ id: UPGRADE_DRILL_BRICK, from: a, to: b, kind: "patch" }] },
        proposal: { agentSawUpgrade: { isError: false, highest: "patch" }, proposed: true, accepted: 200 },
        upgraded: { lockVersion: b, lockChanged: true, bundleChanged: true, handMerged: [], checks: { signIn: 200, workspaceFromAStillThere: true } },
        major: {
          simulated: true,
          available: { highest: "major", requiresAcknowledgement: [`${UPGRADE_DRILL_BRICK}@${releases.major.brickVersion.split(".")[0]}`] },
          agentDeploy: { isError: true, code: "UPGRADE_MAJOR_REQUIRES_ACK" },
          ownerDeploy: { status: 422, code: "UPGRADE_MAJOR_REQUIRES_ACK" },
          nothingDeployed: true,
          cloudflareWrites: 0,
        },
        rollback: {
          lockVersion: a,
          sameBuildAsA: true,
          sameCodeAsA: true,
          dataRestored: false,
          upgradeAvailableAgain: { highest: "patch", upgradeAvailable: true },
          checks: { healthz: 200, landing: 200, signIn: 200, workspaceFromAStillThere: true },
        },
      });
      // only the lock and generated files changed between A's build and B's
      const changed = (upgrade.upgraded as { changedFiles: Array<{ path: string; class: string }> }).changedFiles;
      expect(changed.map((c) => c.path)).toContain("project.json");
      expect(changed.every((c) => c.class === "lock" || c.class === "generated")).toBe(true);
      // every build was bundled from its own release: A twice (preview, production), B twice, A again on the rollback; the
      // major was never bundled
      expect(bundledVersions).toEqual([a, a, b, b, a]);
      // no model call is possible and nothing was paid for
      expect(result.steps).not.toHaveProperty("payment");
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);

      const resultText = readFileSync(join(root, "evidence", "deployed", UPGRADE_DRILL_RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", UPGRADE_DRILL_CALLS_FILE), "utf8");
      expect(JSON.parse(resultText)).toMatchObject({ blueprint: "reference-ai-saas", upgradeCheck: true, completed: true });
      expect(resultText).toContain(UPGRADE_DRILL_MECHANISM.slice(0, 40));
      expect(resultText).not.toContain("fake-subdomain");
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, generated!]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
      const integrity = JSON.parse(readFileSync(join(root, "evidence", "deployed", "integrity.json"), "utf8")) as { files: Record<string, unknown> };
      expect(integrity.files[`evidence/deployed/${UPGRADE_DRILL_RESULT_FILE}`]).toBeDefined();
    },
  );

  test(
    "story 6.1 --upgrade-check: an upgrade that breaks the app stops the drill at the checks after B, and it still tears down",
    { timeout: 240_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      const releases = drillReleases();
      let brokenFrom = Number.POSITIVE_INFINITY;
      let bundles = 0;
      const app = referenceWorker(fake);
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        upgradeCheck: true,
        upgradeReleases: releases,
        bundleSources: releaseBundleSources([releases.a, releases.b]),
        bundle: async (input) => {
          bundles += 1;
          // from B's production build on, the session check (GET /api/auth/me) fails
          if (input.envName === "production" && lockedVersion(input.files) === releases.b.brickVersion) brokenFrom = bundles;
          return assetBundle(input);
        },
        workerFetch: async (request) =>
          bundles >= brokenFrom && new URL(request.url).pathname === "/api/auth/me"
            ? new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Missing required secret BETTER_AUTH_SECRET" } }), {
                status: 500,
                headers: { "content-type": "application/json", "cf-ray": "8f00drill0000-SIN" },
              })
            : app(request),
      });
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(/the checks at B/);
      // the failing answer is on record: its status, Cloudflare's ray id and the app's own error
      expect(result.stoppedBecause).toContain('"signInAnswer":{"status":500,"cfRay":"8f00drill0000-SIN"');
      expect(result.stoppedBecause).toContain("Missing required secret BETTER_AUTH_SECRET");
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);
      expect(readdirSync(join(root, "evidence", "deployed", "attempts")).some((f) => f.endsWith(UPGRADE_DRILL_RESULT_FILE))).toBe(true);
    },
  );

  test(
    "story 6.1 --upgrade-check: a bundler that only has the current release's bricks is refused at the rollback (BUILD_SOURCE_MISMATCH), so A's build never ships with B's code; it still tears down",
    { timeout: 240_000 },
    async () => {
      const { fake, lines, deps } = world();
      const releases = drillReleases();
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        upgradeCheck: true,
        upgradeReleases: releases,
        // no bundleSources: Studio assumes its bundler builds the bricks of the catalog it serves (B by the rollback)
        bundle: assetBundle,
        workerFetch: referenceWorker(fake),
      });
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(/rolling production back to A failed.*BUILD_SOURCE_MISMATCH/);
      const upgrade = (result.steps as Record<string, Record<string, unknown>>).upgrade!;
      expect(upgrade.upgraded).toMatchObject({ lockVersion: releases.b.brickVersion });
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
    },
  );

  test(
    "story 6.1 --upgrade-check: release B must patch exactly the drill brick; otherwise the drill stops before it deploys anything",
    { timeout: 120_000 },
    async () => {
      const { fake, lines, deps } = world();
      const releases = drillReleases();
      const twoBricks = drillReleases({ snapshotDiff: [...releases.snapshotDiff, { id: "core-auth", from: "2.2.0", to: "2.2.1", sourceChanged: true }] });
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        upgradeCheck: true,
        upgradeReleases: twoBricks,
        bundle: assetBundle,
        workerFetch: referenceWorker(fake),
      });
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(/release B moves exactly the drill brick/);
      expect(fake.state().scripts).toEqual([]);
      expect(result.teardown!.leftBehind).toEqual([]);
    },
  );

  test("story 6.1 --upgrade-check is refused before anything is sent: another blueprint, with a model call or a payment step, or without releases", async () => {
    const { fake, deps } = world();
    const releases = drillReleases();
    const refusals = [
      { ...deps, blueprint: "invoice-flow" as const, upgradeCheck: true, upgradeReleases: releases },
      { ...deps, blueprint: "reference-ai-saas" as const, upgradeCheck: true, upgradeReleases: releases, llmCheck: true },
      {
        ...deps,
        blueprint: "reference-ai-saas" as const,
        upgradeCheck: true,
        upgradeReleases: releases,
        paymentCheck: true,
        paymentKeys: { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY },
        cashfreeFetch: async () => new Response("{}"),
      },
      { ...deps, blueprint: "reference-ai-saas" as const, upgradeCheck: true },
    ];
    for (const run of refusals) await expect(runLiveStudioDeploy(run)).rejects.toThrow(LiveProofRefusal);
    expect(fake.requests).toEqual([]);
  });

  /** Story 6.4: the rollback drill's releases in memory: A is this catalog, B a minor of the drill brick with its migration. */
  const rollbackReleases = (): DrillReleases => {
    const brick = UPGRADE_DRILL_BRICK;
    const aVersion = catalog.bricks[brick]!.manifest.version;
    const bVersion = bumpVersion(aVersion, "minor");
    const migration = rollbackDrillMigration(catalog.bricks[brick]!.manifest.migrations.length + 1);
    const bCatalog = catalogWithMigration(catalog, brick, bVersion, migration);
    return {
      brick,
      migration,
      a: { tag: "v0.91.0", catalog, brickVersion: aVersion, snapshot: { catalogVersion: catalog.catalogVersion ?? "" } },
      b: { tag: "v0.91.1", catalog: bCatalog, brickVersion: bVersion, snapshot: { catalogVersion: bCatalog.catalogVersion ?? "" } },
      major: { catalog: catalogWithVersion(bCatalog, brick, bumpVersion(bVersion, "major")), brickVersion: bumpVersion(bVersion, "major"), simulated: true },
      snapshotDiff: [{ id: brick, from: aVersion, to: bVersion, sourceChanged: true }],
    };
  };
  /**
   * The reference stand-in with its workspaces in the fake's own D1 (multi-workspace's mw_workspaces), as the deployed app
   * keeps them: a Time Travel restore then takes a workspace written after the bookmark away, as it would live.
   */
  const d1WorkspacesWorker = (fake: FakeCloudflare) => {
    const app = referenceWorker(fake);
    return async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/workspaces") return app(request);
      const me = await app(new Request(`${url.origin}/api/auth/me`, { headers: { cookie: request.headers.get("cookie") ?? "" } }));
      if (me.status !== 200) return me;
      const user = ((await me.json()) as { user: { email: string } }).user.email;
      const dbName = `${url.hostname.split(".")[0]}-db`;
      if (request.method === "POST") {
        const { name } = (await request.json()) as { name: string };
        fake.exec(dbName, "INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)", [randomBytes(8).toString("hex"), name, user]);
        return new Response(JSON.stringify({ workspace: { name } }), { status: 201, headers: { "content-type": "application/json" } });
      }
      const names = fake.rows(dbName, `SELECT name FROM mw_workspaces WHERE owner_id = '${user.replace(/'/g, "''")}' ORDER BY created_at`);
      return new Response(JSON.stringify({ workspaces: names.map((r) => ({ name: r.name, role: "owner" })) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  };

  test(
    "story 6.4 --rollback-check: A, a row, B with an additive migration, a row; (a) the code rollback keeps both rows and the column; an agent's restore waits for approval with the loss window; (b) the owner's confirmed data restore takes the row after the bookmark away; torn down",
    { timeout: 240_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      const releases = rollbackReleases();
      const bundledVersions: Array<string | undefined> = [];
      let generated: string | null = null;
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        rollbackCheck: true,
        rollbackReleases: releases,
        bundleSources: releaseBundleSources([releases.a, releases.b]),
        bundle: async (input) => {
          bundledVersions.push(lockedVersion(input.files));
          return assetBundle(input);
        },
        workerFetch: d1WorkspacesWorker(fake),
        readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const drill = (result.steps as Record<string, Record<string, unknown>>).rollback!;
      const [a, b] = [releases.a.brickVersion, releases.b.brickVersion];
      expect(drill).toMatchObject({
        ran: true,
        brick: UPGRADE_DRILL_BRICK,
        releases: { migration: { file: releases.migration!.file, table: "audit_events", column: "rollback_drill_note" } },
        atA: { lockVersion: a, signUp: 200, rowBefore: 201, columnPresent: false },
        atB: { lockVersion: b, columnPresent: true, rowAfter: 201, checks: { present: { before: true, after: true } } },
        codeRollback: {
          plan: { kind: "code", dataKept: true },
          lockVersion: a,
          sameBuildAsA: true,
          sameCodeAsA: true,
          restoreCalls: 0,
          columnStillPresent: true,
          checks: { healthz: 200, landing: 200, signIn: 200, present: { before: true, after: true } },
        },
        agentRestore: { isError: true, code: "APPROVAL_REQUIRED", statesLossWindow: true, writes: 0 },
        dataRestore: {
          plan: { kind: "code_and_data", dataKept: false },
          unconfirmed: { status: 422, code: "DATA_RESTORE_CONFIRMATION_REQUIRED" },
          restored: true,
          restoreCalls: 1,
          lockVersion: a,
          columnGone: true,
          checks: { healthz: 200, signIn: 200, present: { before: true }, absent: { after: true } },
        },
      });
      expect((drill.codeRollback as { plan: { note: string } }).plan.note).toContain("older code runs on the current schema");
      expect((drill.dataRestore as { plan: { lossWindow: string } }).plan.lossWindow).toMatch(LOSS_WINDOW_PATTERN);
      // story 6.4 review: a forward deploy after each rollback; a rollback back to B after the restore is refused
      expect(drill).toMatchObject({
        forwardAfterCodeRollback: { status: 200, lockVersion: b, columnPresent: true, checks: { present: { before: true, after: true } } },
        rollForwardRefused: { status: 422, code: "ROLLBACK_TARGET_NEEDS_MIGRATIONS", writes: 0 },
        forwardAfterRestore: { status: 200, lockVersion: b, columnPresent: true, checks: { present: { before: true }, absent: { after: true } } },
      });
      // A on preview and production, B on preview and production, then A (code rollback), B (forward), A (restore), B
      // (forward); the restore went to production
      expect(bundledVersions).toEqual([a, a, b, b, a, b, a, b]);
      expect(fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/time_travel/restore"))).toHaveLength(1);
      expect(result.steps).not.toHaveProperty("payment");
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);

      const resultText = readFileSync(join(root, "evidence", "deployed", ROLLBACK_DRILL_RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", ROLLBACK_DRILL_CALLS_FILE), "utf8");
      expect(JSON.parse(resultText)).toMatchObject({ blueprint: "reference-ai-saas", rollbackCheck: true, completed: true });
      expect(resultText).toContain(ROLLBACK_DRILL_MECHANISM.slice(0, 40));
      expect(callsText).toContain("/time_travel/restore");
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, generated!]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
    },
  );

  test("story 6.4 --rollback-check is refused before anything is sent: another blueprint, with another drill or check, or without B's migration", async () => {
    const { fake, deps } = world();
    const releases = rollbackReleases();
    const { migration: _migration, ...noMigration } = releases;
    const refusals = [
      { ...deps, blueprint: "invoice-flow" as const, rollbackCheck: true, rollbackReleases: releases },
      { ...deps, blueprint: "reference-ai-saas" as const, rollbackCheck: true, rollbackReleases: releases, upgradeCheck: true, upgradeReleases: releases },
      { ...deps, blueprint: "reference-ai-saas" as const, rollbackCheck: true, rollbackReleases: releases, llmCheck: true },
      { ...deps, blueprint: "reference-ai-saas" as const, rollbackCheck: true, rollbackReleases: noMigration },
      { ...deps, blueprint: "reference-ai-saas" as const, rollbackCheck: true },
    ];
    for (const run of refusals) await expect(runLiveStudioDeploy(run)).rejects.toThrow(LiveProofRefusal);
    expect(fake.requests).toEqual([]);
  });

  test(
    "story 3.5: without --llm-check the test deploy runs llm-gateway with dailyCallCap 0, and the Worker gets the AI binding",
    { timeout: 180_000 },
    async () => {
      const { fake, lines, deps } = world();
      const ai = { modelCalls: 0, uploadBindings: [] as unknown[] };
      const result = await runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", bundle: assetBundle, workerFetch: referenceWorker(fake, ai) });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect((result.steps as Record<string, unknown>).llm).toEqual({ ran: false, deployedDailyCallCap: 0 });
      // Read back from the build Studio deployed: generation is off.
      expect((result.steps as Record<string, unknown>).deployedLlmCaps).toMatchObject({ dailyCallCap: 0 });
      expect(ai.modelCalls).toBe(0);
      expect(referenceLlmCapsOps(false)).toEqual([{ opId: "llm-live-caps", type: "configure_brick", brickId: "llm-gateway", config: { dailyCallCap: 0 } }]);
    },
  );

  test(
    "story 3.5 --llm-check: an empty wallet gets 402, the funded wallet pays one Workers AI call once, the next is over the cap (429); at most 5 requests; evidence holds no prompt or text",
    { timeout: 180_000 },
    async () => {
      const { fake, root, lines, deps } = world();
      const ai = { modelCalls: 0, uploadBindings: [] as unknown[] };
      const result = await runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        llmCheck: true,
        bundle: assetBundle,
        workerFetch: referenceWorker(fake, ai),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const llm = (result.steps as Record<string, Record<string, unknown>>).llm!;
      expect(llm).toMatchObject({
        ran: true,
        deployedCaps: { dailyCallCap: 2, workspaceDailyCallCap: 1, maxTokens: 64 },
        generateRequestsSent: 3,
        modelCallsUsed: 1,
        insufficientCredit: { status: 402, code: "INSUFFICIENT_CREDITS", after: { workspaceCalls: 0, generationRows: 0, aiLedgerRows: 0 } },
        charged: {
          status: 200,
          provider: "workers-ai",
          model: "@cf/ibm-granite/granite-4.0-h-micro",
          billed: true,
          costCredits: 1,
          fundedMilli: LIVE_LLM_FUNDED_MILLI,
          after: { balanceMilli: LIVE_LLM_FUNDED_MILLI - 1000, aiLedgerRows: 1, aiLedgerMilli: -1000, workspaceCalls: 1 },
        },
        overCap: { status: 429, code: "DAILY_CAP_REACHED", after: { balanceMilli: LIVE_LLM_FUNDED_MILLI - 1000, aiLedgerRows: 1, workspaceCalls: 1 } },
      });
      expect(ai.modelCalls).toBe(1);
      // The caps were read back from the build Studio deployed, before any generate request.
      expect((result.steps as Record<string, unknown>).deployedLlmCaps).toEqual({ dailyCallCap: 2, workspaceDailyCallCap: 1, maxTokens: 64 });
      // The uploaded Worker carried the Workers AI binding (Studio read it from the assembled wrangler.jsonc).
      expect(ai.uploadBindings).toContainEqual({ type: "ai", name: "AI" });
      expect(lines.join("\n")).toMatch(/4-llm\. Workers AI: no credit 402, charged 200 .* over the cap 429; 3 requests sent, 1 reached the model/);
      expect(result.teardown!.leftBehind).toEqual([]);
      const resultText = readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_RESULT_FILE), "utf8");
      expect(resultText).toContain('"modelCallsUsed": 1');
      expect(resultText).not.toContain("Reply with the single word");
      expect(resultText).not.toContain('"ready"');
      expect(LIVE_LLM_MAX_GENERATE_REQUESTS).toBe(5);
      expect(LIVE_LLM_REQUEST_MAX_TOKENS).toBeLessThanOrEqual(64);
      expect(referenceLlmCapsOps(true)[0]!.config).toEqual({ dailyCallCap: 2, workspaceDailyCallCap: 1, maxTokens: 64 });
    },
  );

  test("story 3.5 --llm-check: a charged call that does not debit the wallet stops the proof, and it still tears down", { timeout: 180_000 }, async () => {
    const { fake, lines, deps } = world();
    const ai = { modelCalls: 0, uploadBindings: [] as unknown[] };
    const worker = referenceWorker(fake, ai);
    // An app that answers 200 but charges nothing: the proof must refuse it.
    const freeLunch = async (request: Request) => {
      if (new URL(request.url).pathname === "/api/ai/generate" && request.method === "POST") {
        const res = await worker(request);
        if (res.status !== 200) return res;
        const dbName = `${new URL(request.url).hostname.split(".")[0]}-db`;
        fake.exec(dbName, "UPDATE credit_wallets SET balance_milli = ?", [LIVE_LLM_FUNDED_MILLI]);
        fake.exec(dbName, "DELETE FROM credit_ledger");
        return res;
      }
      return worker(request);
    };
    const result = await runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", llmCheck: true, bundle: assetBundle, workerFetch: freeLunch });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause, lines.join("\n")).toMatch(/debited exactly once/);
    expect(result.teardown!.leftBehind).toEqual([]);
    expect(fake.state().scripts).toEqual([]);
  });

  test(
    "story 3.5 --llm-check: a deployed build without the configured caps stops the proof before any generate request, and it tears down",
    { timeout: 180_000 },
    async () => {
      const { fake, lines, deps } = world();
      const ai = { modelCalls: 0, uploadBindings: [] as unknown[] };
      let generateRequests = 0;
      const worker = referenceWorker(fake, ai);
      const counting = async (request: Request) => {
        if (new URL(request.url).pathname === "/api/ai/generate") generateRequests += 1;
        return worker(request);
      };
      for (const entry of [
        'app.route("/api", createAiRoutes({ provider: "workers-ai", maxTokens: 256, dailyCallCap: 200, workspaceDailyCallCap: 50 }));',
        "// no llm-gateway here",
      ]) {
        const result = await runLiveStudioDeploy({
          ...deps,
          ledgerStore: memoryStore(),
          blueprint: "reference-ai-saas",
          llmCheck: true,
          bundle: assetBundle,
          workerFetch: counting,
          readDeployedEntry: async () => entry,
        });
        expect(result.completed).toBe(false);
        expect(result.stoppedBecause, lines.join("\n")).toMatch(/the deployed build runs llm-gateway with the caps this run configured/);
        expect(result.teardown!.leftBehind).toEqual([]);
      }
      expect(generateRequests).toBe(0);
      expect(ai.modelCalls).toBe(0);
      expect(fake.state().scripts).toEqual([]);
    },
  );

  test("story 3.5: llmCapsFromEntry reads the caps an assembled entry bakes into createAiRoutes", () => {
    expect(
      llmCapsFromEntry(
        'x\napp.route("/api", createAiRoutes({ provider: "workers-ai", maxTokens: 64, charger: walletCharger, dailyCallCap: 2, workspaceDailyCallCap: 1 }));',
      ),
    ).toEqual({ dailyCallCap: 2, workspaceDailyCallCap: 1, maxTokens: 64 });
    expect(llmCapsFromEntry("createAiRoutes({ maxTokens: 64, workspaceDailyCallCap: 1 })")).toBeNull();
    expect(llmCapsFromEntry("no routes")).toBeNull();
    const assembledReference = assemble(referencePreset, catalog);
    if (!assembledReference.ok) throw new Error(assembledReference.errors.join("; "));
    expect(llmCapsFromEntry(assembledReference.files["src/index.ts"]!)).toEqual({ dailyCallCap: 200, workspaceDailyCallCap: 50, maxTokens: 256 });
  });

  test("story 3.5: SIGINT or SIGTERM runs the teardown once, then exits; the handlers can be removed", async () => {
    const handlers = new Map<string, () => void>();
    const proc = {
      once: (signal: "SIGINT" | "SIGTERM", handler: () => void) => handlers.set(signal, handler),
      removeListener: (signal: "SIGINT" | "SIGTERM") => handlers.delete(signal),
    };
    let teardowns = 0;
    const exits: number[] = [];
    const logged: string[] = [];
    const remove = installSignalTeardown(
      proc,
      async () => (teardowns += 1),
      (code) => exits.push(code),
      (line) => logged.push(line),
    );
    expect([...handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    handlers.get("SIGINT")!();
    handlers.get("SIGTERM")!(); // a second signal while tearing down is ignored
    await new Promise((r) => setTimeout(r, 0));
    expect(teardowns).toBe(1);
    expect(exits).toEqual([130]);
    expect(logged[0]).toMatch(/SIGINT: tearing down/);
    remove();
    expect(handlers.size).toBe(0);

    // A teardown that fails says so and exits non-zero.
    const failing = installSignalTeardown(
      proc,
      async () => Promise.reject(new Error("API down")),
      (code) => exits.push(code),
      (line) => logged.push(line),
    );
    handlers.get("SIGTERM")!();
    await new Promise((r) => setTimeout(r, 0));
    expect(exits).toEqual([130, 1]);
    expect(logged.join("\n")).toMatch(/teardown after SIGTERM failed: API down/);
    failing();
  });

  test("story 3.5: --llm-check is refused for any blueprint but reference-ai-saas, before anything is sent", async () => {
    const { fake, deps } = world();
    const before = fake.requests.length;
    await expect(runLiveStudioDeploy({ ...deps, llmCheck: true })).rejects.toThrow(/--llm-check runs only with --blueprint reference-ai-saas/);
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "core-auth", llmCheck: true })).rejects.toThrow(/reference-ai-saas/);
    expect(fake.requests.length).toBe(before);
  });

  /** Story 3.6: a --payment-check run against the fake Cloudflare, the fake reference app and the fake Cashfree sandbox. */
  function paymentRun(patch: Partial<PaymentWorld> = {}) {
    const { fake, root, lines, deps } = world();
    const pay = paymentWorld(patch);
    const app = referenceWorker(fake, undefined, pay);
    const cashfree = fakeCashfree(pay, app, fake);
    const run = (extra: Partial<Parameters<typeof runLiveStudioDeploy>[0]> = {}) =>
      runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        bundle: assetBundle,
        workerFetch: app,
        paymentCheck: true,
        paymentKeys: { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY },
        cashfreeFetch: cashfree,
        paymentTimeoutMs: 2_000,
        ...extra,
      });
    return { fake, root, lines, pay, run };
  }

  test(
    "story 3.6 --payment-check: a fresh workspace's sandbox order is credited exactly once by the verified webhook; forged and unsigned webhooks are refused; the client path never credits; keys and ids stay out of the evidence",
    { timeout: 180_000 },
    async () => {
      const { fake, root, lines, pay, run } = paymentRun();
      const result = await run();
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const steps = result.steps as Record<string, Record<string, unknown>>;
      // Read back from the build Studio deployed, before any order.
      expect(steps.deployedPayment).toEqual({ provider: "cashfree", environment: "sandbox", currency: "INR", resolver: true });
      expect(steps.payment).toMatchObject({
        ran: true,
        amount: 1,
        currency: "INR",
        host: "sandbox.cashfree.com",
        ordersCreated: 1,
        walletBefore: { status: 200, milli: 0 },
        createOrder: { status: 200, orderIdIsWalletFormat: true, paymentSession: true },
        beforePayment: {
          clientVerify: { status: 200, reported: "pending", credited: false },
          forgedWebhook: 401,
          unsignedWebhook: 401,
          after: { balanceMilli: 0, orderLedgerRows: 0, orderProcessed: false },
        },
        pay: { status: 200, action: "custom", paymentMethod: "upi" },
        afterPayment: {
          credited: { balanceMilli: LIVE_PAYMENT_CREDITED_MILLI, orderLedgerRows: 1, orderLedgerMilli: LIVE_PAYMENT_CREDITED_MILLI, orderProcessed: true },
          settled: { balanceMilli: LIVE_PAYMENT_CREDITED_MILLI, orderLedgerRows: 1 },
          forgedWebhookAfterCredit: 401,
          clientVerify: { status: 200, reported: "PAID", credited: false },
        },
      });
      // Studio bound the sandbox keys to the Worker as secrets; the app's own webhook was reached by Cashfree twice.
      expect(pay.ordersCreated).toBe(1);
      expect(pay.webhooks).toBe(2 + 3); // forged, unsigned, two deliveries, forged after
      expect(pay.cashfreeUrls).toEqual(["https://sandbox.cashfree.com/pg/orders/sessions"]);
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      const [orderId] = [...pay.orders.keys()];
      const evidence = [
        readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_RESULT_FILE), "utf8"),
        readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_CALLS_FILE), "utf8"),
        lines.join("\n"),
      ];
      for (const text of evidence)
        for (const secret of [CASHFREE_APP_ID, CASHFREE_SECRET_KEY, orderId!, pay.orders.get(orderId!)!.sessionId, "7845123001"])
          expect(text).not.toContain(secret);
      expect(lines.join("\n")).toMatch(/4-pay\. Cashfree sandbox: 1 order\(s\); forged 401, unsigned 401; paid 200; credited 1000 milli-credits/);
    },
  );

  test(
    "story 3.6 --payment-check: a webhook that never arrives stops the proof after the bounded wait, and it still tears down",
    { timeout: 180_000 },
    async () => {
      const { lines, run } = paymentRun({ noWebhook: true });
      const result = await run();
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(/the verified webhook credits the wallet within the timeout/);
      expect(result.teardown!.leftBehind).toEqual([]);
    },
  );

  test("story 3.6 --payment-check: an app that credits the wrong amount stops the proof", { timeout: 180_000 }, async () => {
    const { lines, run } = paymentRun({ creditMilli: 2 * LIVE_PAYMENT_CREDITED_MILLI });
    const result = await run();
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause, lines.join("\n")).toMatch(/the verified webhook credits the wallet within the timeout|credited exactly once/);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  test(
    "story 3.6 --payment-check: a refused sandbox payment stops the proof; Cashfree's message (which may echo ids) is not kept",
    { timeout: 180_000 },
    async () => {
      const { root, lines, pay, run } = paymentRun({ payFails: true });
      const result = await run();
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(/Cashfree's sandbox accepts the UPI collect payment/);
      const attempts = readdirSync(join(root, "evidence", "deployed", "attempts"));
      const [orderId] = [...pay.orders.keys()];
      for (const name of attempts) expect(readFileSync(join(root, "evidence", "deployed", "attempts", name), "utf8")).not.toContain(orderId!);
      expect(result.teardown!.leftBehind).toEqual([]);
    },
  );

  test(
    "story 3.6 --payment-check: without the flag the deployed build has no payment provider and no Cashfree request is made",
    { timeout: 180_000 },
    async () => {
      const { lines, pay, run } = paymentRun();
      const result = await run({ paymentCheck: false });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      const steps = result.steps as Record<string, unknown>;
      expect(steps.payment).toEqual({ ran: false });
      expect(steps.deployedPayment).toEqual({ provider: null, environment: null, currency: "", resolver: false });
      expect(pay.cashfreeUrls).toEqual([]);
      expect(referencePaymentOps(false)).toEqual([]);
    },
  );

  test("story 3.6 --payment-check: refused before anything is sent for another blueprint or without the sandbox keys", async () => {
    const { fake, deps } = world();
    const before = fake.requests.length;
    const keys = { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY };
    const cashfreeFetch = async () => new Response("{}");
    await expect(runLiveStudioDeploy({ ...deps, paymentCheck: true, paymentKeys: keys, cashfreeFetch })).rejects.toThrow(
      /--payment-check runs only with --blueprint reference-ai-saas/,
    );
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", paymentCheck: true, cashfreeFetch })).rejects.toThrow(
      /CASHFREE_SANDBOX_APP_ID and CASHFREE_SANDBOX_SECRET_KEY/,
    );
    await expect(
      runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", paymentCheck: true, paymentKeys: { appId: "", secretKey: "" }, cashfreeFetch }),
    ).rejects.toThrow(/CASHFREE_SANDBOX_APP_ID/);
    expect(fake.requests.length).toBe(before);
  });

  /** Story 3.7: a --plan-check run (optionally with --payment-check) against the fake Cloudflare, app and Cashfree sandbox. */
  function planRun(patch: Partial<PaymentWorld> = {}) {
    const { fake, root, lines, deps } = world();
    const pay = paymentWorld(patch);
    const app = referenceWorker(fake, undefined, pay);
    const cashfree = fakeCashfree(pay, app, fake);
    const run = (extra: Partial<Parameters<typeof runLiveStudioDeploy>[0]> = {}) =>
      runLiveStudioDeploy({
        ...deps,
        blueprint: "reference-ai-saas",
        bundle: assetBundle,
        workerFetch: app,
        planCheck: true,
        paymentKeys: { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY },
        cashfreeFetch: cashfree,
        paymentTimeoutMs: 2_000,
        ...extra,
      });
    return { fake, root, lines, pay, run };
  }

  test(
    "story 3.7 --plan-check: a free workspace has 100 credits; the upgrade waits for the verified webhook, which switches the plan and refills once; forged, unsigned and direct changes are refused; a signed replay changes nothing; change-live-app goes live through Studio's MCP; ids stay out of the evidence",
    { timeout: 240_000 },
    async () => {
      const { fake, root, lines, pay, run } = planRun();
      const result = await run();
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const steps = result.steps as Record<string, Record<string, unknown>>;
      // Read back from the build Studio deployed, before any order: plans take Cashfree sandbox payments in INR.
      expect(steps.deployedPlans).toEqual({
        provider: "cashfree",
        environment: "sandbox",
        currency: "INR",
        resolver: true,
        planCatalog: "free:0:month,pro:100:month",
        planCredits: "free:100,pro:1000",
      });
      // The wallet top-up step did not run (no --payment-check), but credit-wallet holds the same sandbox keys.
      expect(steps.payment).toEqual({ ran: false });
      expect(steps.plan).toMatchObject({
        ran: true,
        plan: "pro",
        priceMinor: 100,
        currency: "INR",
        freePlan: { wallet: { status: 200, milli: LIVE_FREE_PLAN_MILLI } },
        checkout: { status: 201, orderIdIsPlanFormat: true, paymentSession: true, amountMinor: 100, currency: "INR", orderStatus: "pending", ordersInRun: 1 },
        beforePayment: {
          forgedWebhook: 401,
          unsignedWebhook: 401,
          directChange: { status: 402, code: "PAYMENT_REQUIRED" },
          plan: { status: 200, plan: "free" },
          wallet: { milli: LIVE_FREE_PLAN_MILLI },
          state: { plan: "free", ledgerRows: 1, paidPeriodRows: 0, order: "pending", upgradeAudits: 0 },
        },
        pay: { status: 200, action: "custom", paymentMethod: "upi" },
        afterPayment: {
          planPolled: { status: 200, plan: "pro" },
          applied: {
            plan: "pro",
            paidPeriodRows: 1,
            ledgerRows: 2,
            ledgerMilli: LIVE_FREE_PLAN_MILLI + LIVE_PAID_PLAN_MILLI,
            order: "applied",
            refilled: true,
            upgradeAudits: 1,
          },
          signedReplay: { status: 200, answer: "already_processed" },
          forgedWebhookAfter: 401,
          settled: { plan: "pro", paidPeriodRows: 1, ledgerRows: 2, upgradeAudits: 1 },
          walletSettled: { milli: LIVE_FREE_PLAN_MILLI + LIVE_PAID_PLAN_MILLI },
        },
      });
      // Cashfree delivered twice (the second is a repeat), then the signed replay: one applied, the rest already processed.
      expect(pay.planWebhooks!.map((w) => w.status)).toEqual([401, 401, 200, 200, 200, 401]);
      expect(pay.planWebhooks!.filter((w) => w.answer === "applied")).toHaveLength(1);
      expect(pay.ordersCreated).toBe(1);
      expect(pay.cashfreeUrls).toEqual(["https://sandbox.cashfree.com/pg/orders/sessions"]);
      // change-live-app, scripted through Studio's MCP server: proposed, accepted, deployed, checked on the preview.
      expect(steps.changeLiveApp).toMatchObject({
        ran: true,
        through: "studio-mcp",
        applyOps: { isError: false, proposal: true },
        accepted: 200,
        deploy: { isError: false },
        result: {
          reportsWorkflowWithDebit: ["reports"],
          planCredits: "free:150,pro:1000",
          deployedPlanCredits: "free:150,pro:1000",
          freeWorkspace: { created: 201, plans: ["free", "free"], walletMilli: 150_000 },
        },
      });
      const change = steps.changeLiveApp!.result as { revision: number; previewDeployedRev: number };
      expect(change.previewDeployedRev).toBe(change.revision);
      // Still: an unchanged redeploy after the change writes nothing, and everything is torn down.
      expect(steps.redeployUnchanged).toMatchObject({ action: "noop", writeCalls: 0 });
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      const [orderId] = [...pay.orders.keys()];
      const evidence = [
        readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_RESULT_FILE), "utf8"),
        readFileSync(join(root, "evidence", "deployed", REFERENCE_APP_CALLS_FILE), "utf8"),
        lines.join("\n"),
      ];
      for (const text of evidence)
        for (const secret of [CASHFREE_APP_ID, CASHFREE_SECRET_KEY, orderId!, pay.orders.get(orderId!)!.sessionId, "7845123001"])
          expect(text).not.toContain(secret);
      expect(lines.join("\n")).toMatch(
        /4-plan\. free plan 100000 milli-credits; upgrade started \(1 sandbox order\(s\) in the run\); forged 401, unsigned 401, direct change 402; paid 200; plan pro/,
      );
      expect(lines.join("\n")).toMatch(/4-change\. change-live-app through Studio's MCP: proposal accepted 200/);
    },
  );

  test("story 3.7 --plan-check with --payment-check: both steps run, and the run creates at most 2 sandbox orders in all", { timeout: 240_000 }, async () => {
    const { lines, pay, run } = planRun();
    const result = await run({ paymentCheck: true });
    expect(result.stoppedBecause, lines.join("\n")).toBeNull();
    const steps = result.steps as Record<string, Record<string, unknown>>;
    expect(steps.payment).toMatchObject({ ran: true, ordersCreated: 1 });
    expect(steps.plan).toMatchObject({ ran: true, checkout: { ordersInRun: 2 } });
    expect(pay.ordersCreated).toBe(2);
    expect(pay.ordersCreated).toBeLessThanOrEqual(LIVE_PAYMENT_MAX_ORDERS);
  });

  for (const [name, patch, reason] of [
    [
      "an app that upgrades on a direct change",
      { directUpgrade: true },
      /before payment: forged and unsigned webhooks are 401, a direct paid-plan change is 402/,
    ],
    ["an app that refills the wrong amount", { planRefillMilli: 2 * LIVE_PAID_PLAN_MILLI }, /the plan's credits are added exactly once/],
    [
      "an app that applies a repeated delivery again",
      { planNotIdempotent: true },
      /the plan's credits are added exactly once|a replayed, correctly signed webhook/,
    ],
    ["a webhook that never arrives", { noWebhook: true }, /the verified webhook switches the plan within the timeout/],
    ["a refused sandbox payment", { payFails: true }, /Cashfree's sandbox accepts the UPI collect payment for the plan/],
  ] as const) {
    test(`story 3.7 --plan-check: ${name} stops the proof, and it still tears down`, { timeout: 240_000 }, async () => {
      const { lines, run } = planRun(patch);
      const result = await run();
      expect(result.completed).toBe(false);
      expect(result.stoppedBecause, lines.join("\n")).toMatch(reason);
      expect(result.teardown!.leftBehind).toEqual([]);
    });
  }

  test("story 3.7 --plan-check: refused before anything is sent for another blueprint or without the sandbox keys; without it, plans take no payment", async () => {
    const { fake, deps } = world();
    const before = fake.requests.length;
    const keys = { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY };
    const cashfreeFetch = async () => new Response("{}");
    await expect(runLiveStudioDeploy({ ...deps, planCheck: true, paymentKeys: keys, cashfreeFetch })).rejects.toThrow(
      /--plan-check runs only with --blueprint reference-ai-saas/,
    );
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "core-auth", planCheck: true, paymentKeys: keys, cashfreeFetch })).rejects.toThrow(
      /reference-ai-saas/,
    );
    await expect(runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", planCheck: true, cashfreeFetch })).rejects.toThrow(
      /CASHFREE_SANDBOX_APP_ID and CASHFREE_SANDBOX_SECRET_KEY/,
    );
    expect(fake.requests.length).toBe(before);
    expect(referencePlanOps(false)).toEqual([]);
    expect(referencePlanOps(true)).toEqual([
      {
        opId: "plan-live-sandbox",
        type: "configure_brick",
        brickId: "subscription-plans",
        config: { paymentProvider: "cashfree", paymentEnvironment: "sandbox", paymentCurrency: "INR" },
      },
    ]);
  });

  test("story 3.7: the plan step's constants are the reference template's, and the helpers read and sign as the app does", () => {
    const plans = (referencePreset.bricks as Array<string | { id: string; config?: Record<string, string> }>).find(
      (b) => typeof b === "object" && b.id === "subscription-plans",
    ) as { config: Record<string, string> };
    expect(plans.config.planCatalog!.split(",")).toContain(`${LIVE_PLAN_ID}:${LIVE_PLAN_PRICE_MINOR}:month`);
    expect(plans.config.planCredits!.split(",")).toEqual([`free:${LIVE_FREE_PLAN_MILLI / 1000}`, `${LIVE_PLAN_ID}:${LIVE_PAID_PLAN_MILLI / 1000}`]);
    expect(planConfigFromEntry("no plans here")).toBeNull();
    expect(
      planConfigFromEntry(
        'app.route("/api", createPlanRoutes({ defaultTier: "free", planCredits: "free:100", planCatalog: "pro:100:month", currency: "INR", paymentProvider: "cashfree", paymentEnvironment: "sandbox", gatewayResolver: resolvePaymentGateway, publicOrigin: "" }));',
      ),
    ).toEqual({ provider: "cashfree", environment: "sandbox", currency: "INR", resolver: true, planCatalog: "pro:100:month", planCredits: "free:100" });
    // Cashfree's own scheme: base64 HMAC-SHA256 of timestamp + body with the secret key.
    expect(cashfreeWebhookSignature("k", "1700000000000", "{}")).toBe(createHmac("sha256", "k").update("1700000000000{}").digest("base64"));
    // change-live-app: the reports debit and the free plan at 150, the paid plan's entry kept.
    const ops = changeLiveAppOps("free:5,pro:1000");
    expect(ops[0]).toMatchObject({
      type: "add_workflow",
      workflow: { id: "reports", nodes: [{ type: "trigger.manual" }, { type: "credit-wallet.debit", data: { amount: CHANGE_LIVE_APP_DEBIT } }] },
    });
    expect(ops[1]).toEqual({
      opId: "change-free-plan-credits",
      type: "configure_brick",
      brickId: "subscription-plans",
      config: { planCredits: "free:150,pro:1000" },
    });
    expect((changeLiveAppOps("")[1] as { config: unknown }).config).toEqual({ planCredits: "free:150" });
  });

  test("story 3.6: only https://sandbox.cashfree.com is ever reached; the production host and anything else are refused before sending", async () => {
    const sent: string[] = [];
    const guarded = createCashfreeSandboxFetch(async (request) => {
      sent.push(request.url);
      return new Response("{}");
    });
    await guarded(new Request("https://sandbox.cashfree.com/pg/orders/sessions", { method: "POST", body: "{}" }));
    for (const url of [
      "https://api.cashfree.com/pg/orders/sessions",
      "http://sandbox.cashfree.com/pg/orders/sessions",
      "https://sandbox.cashfree.com.evil.test/pg",
      "https://sandbox.cashfree.com:8443/pg",
    ]) {
      await expect(guarded(new Request(url))).rejects.toBeInstanceOf(LiveProofRefusal);
      expect(() => assertCashfreeSandboxUrl(url)).toThrow(/only https:\/\/sandbox\.cashfree\.com is allowed|nothing was sent/);
    }
    // A URL with credentials cannot even be made into a Request; the check refuses it on its own too.
    expect(() => assertCashfreeSandboxUrl("https://user:pw@sandbox.cashfree.com/pg")).toThrow(LiveProofRefusal);
    expect(sent).toEqual(["https://sandbox.cashfree.com/pg/orders/sessions"]);
  });

  test("story 3.6: the deployed build's payment configuration is read from its createWalletRoutes options; at most 2 orders a run", () => {
    expect(
      paymentConfigFromEntry(
        'app.route("/api", createWalletRoutes({ creditsPerUnit: 1, currency: "INR", paymentProvider: "cashfree", paymentEnvironment: "sandbox", gatewayResolver: resolvePaymentGateway }));',
      ),
    ).toEqual({ provider: "cashfree", environment: "sandbox", currency: "INR", resolver: true });
    expect(paymentConfigFromEntry('createWalletRoutes({ paymentProvider: "cashfree", paymentEnvironment: "production" })')).toMatchObject({
      environment: "production",
      resolver: false,
    });
    expect(paymentConfigFromEntry("no wallet")).toBeNull();
    const configured = assemble(
      {
        ...referencePreset,
        bricks: referencePreset.bricks.map((b) => (b === "credit-wallet" ? { id: "credit-wallet", config: referencePaymentOps(true)[0]!.config } : b)),
      },
      catalog,
    );
    if (!configured.ok) throw new Error(configured.errors.join("; "));
    expect(paymentConfigFromEntry(configured.files["src/index.ts"]!)).toEqual({
      provider: "cashfree",
      environment: "sandbox",
      currency: "INR",
      resolver: true,
    });
    expect(LIVE_PAYMENT_MAX_ORDERS).toBe(2);
  });

  test("--foreign-ledger accepts only another run's ledger: suffix, own-prefixed names, not this run's suffix", () => {
    const ledger = (suffix: string, names: string[]) =>
      JSON.stringify({ suffix, entries: names.map((name, i) => ({ kind: "worker_script", name, status: i === 0 ? "created" : "removed" })) });
    expect(readForeignLedger(ledger("e9e33e6d", ["px-tangebricks-test-e9e33e6d-studio", "px-tangebricks-test-e9e33e6d-old"]), "0a1b2c3d")).toEqual([
      { kind: "worker_script", name: "px-tangebricks-test-e9e33e6d-studio" },
    ]);
    expect(() => readForeignLedger("not json")).toThrow(/not JSON/);
    expect(() => readForeignLedger(JSON.stringify({ entries: [] }))).toThrow(/suffix/);
    expect(() => readForeignLedger(JSON.stringify({ suffix: "e9e33e6d" }))).toThrow(/entries/);
    expect(() => readForeignLedger(ledger("e9e33e6d", ["px-tangebricks-test-ffffffff-studio"]))).toThrow(/does not carry its own prefix/);
    expect(() => readForeignLedger(ledger("e9e33e6d", ["someone-elses-app"]))).toThrow(/does not carry/);
    expect(() => readForeignLedger(ledger("0a1b2c3d", ["px-tangebricks-test-0a1b2c3d-studio"]), "0a1b2c3d")).toThrow(/own ledger/);
  });

  test("another run's ledgered resources (--foreign-ledger) are left alone: the run goes ahead and never touches them", { timeout: 180_000 }, async () => {
    const { fake, deps } = world();
    fake.seedScript("px-tangebricks-test-ffffffff-studio");
    const refused = await runLiveStudioDeploy({ ...deps, blueprint: "reference-ai-saas", bundle: assetBundle, workerFetch: referenceWorker(fake) }).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(LiveProofRefusal);
    const result = await runLiveStudioDeploy({
      ...deps,
      blueprint: "reference-ai-saas",
      bundle: assetBundle,
      workerFetch: referenceWorker(fake),
      foreignResources: [{ kind: "worker_script", name: "px-tangebricks-test-ffffffff-studio" }],
    });
    expect(result.completed).toBe(true);
    expect(result.teardown!.leftBehind).toEqual([]);
    expect(fake.state().scripts.map((s) => s.name)).toEqual(["px-tangebricks-test-ffffffff-studio"]);
  });
});
