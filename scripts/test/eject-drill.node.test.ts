// Story 6.6, --eject-check, offline. Cloudflare's API is the fake (real SQLite D1); the deployed Workers (Studio's preview
// and the ejected one) are stood in for by a small simulator that keeps its users and workspaces in the D1 database each
// Worker is bound to, so data written on one is seen on the other only when both use the same database. The ejected
// folder is the real one (tangebricks eject's own code from the Studio export) and its hand-over code is the shipped
// .mjs; only npm and wrangler are stood in for. The stand-in wrangler talks HTTP to the run's real proxy with the proxy
// token, so every request it sends goes through the proxy and the run's guard as the real one would. What this proves:
// the drill's logic, the proxy, the guard and the ledger. What it does not: that the real wrangler and the deployed app
// behave the same; the live run settles that.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import type { FakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { STUDIO_TEST_NAME_POLICY, memoryStore, openLedger } from "../../packages/deploy/src/provisioner/index.ts";
import { KEY_HEADER } from "../../packages/deploy/src/worker/gate.ts";
import { ADOPT_LIBRARY } from "../../packages/cli/src/index.ts";
import {
  EJECT_DRILL_CALLS_FILE,
  EJECT_DRILL_RESULT_FILE,
  LiveProofRefusal,
  createGuardedFetch,
  readGeneratedSecretFromVault,
  runLiveStudioDeploy,
} from "../live-studio-deploy.ts";
import type { CallLine } from "../live-studio-deploy.ts";
import { CHILD_ENV_ALLOWLIST, EJECT_DRILL_MECHANISM, childEnv, pointWranglerConfig, requiredSecrets } from "../lib/eject-drill-run.ts";
import type { EjectDrillTools, ToolRun } from "../lib/eject-drill-run.ts";
import { startWranglerProxy } from "../lib/wrangler-proxy.ts";

const TOKEN = "cfut_EjectDrillOfflineToken66aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT_SECRET = "offline-root-secret-6-6-0123456789abcdef";

const roots: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const bundle = async (input: { project: string; envName: string; files: Record<string, string> }) => ({
  code: `import { randomBytes } from "node:crypto";\n// bundled ${input.project} ${input.envName}\n// entry ${createHash("sha256")
    .update(input.files["src/index.ts"] ?? "")
    .digest("hex")}\nexport class GraphRunner {}\nexport default { fetch() { return new Response(String(randomBytes(1).length)); } };`,
  compatibilityFlags: ["nodejs_compat"],
});

/** The D1 database a Worker's upload binds as DB (Studio names it `database_id`, wrangler `id`). */
function boundDatabase(fake: FakeCloudflare, script: string): string | undefined {
  const bindings = (fake.metadataOf(script)?.bindings ?? []) as Array<Record<string, unknown>>;
  const d1 = bindings.find((b) => b.type === "d1");
  const id = String(d1?.database_id ?? d1?.id ?? "");
  return fake.state().databases.find((d) => d.uuid === id)?.name;
}

/**
 * Stands in for the deployed reference app (Studio's preview Worker and the ejected one): its users and workspaces live
 * in the Worker's own D1 database. The ejected Worker is ready only when wrangler's table lists what the pipeline ran.
 */
function appSimulator(fake: FakeCloudflare, seen: { ai: number }) {
  const sessions = new Map<string, string>();
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const script = url.hostname.split(".")[0]!;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    const db = boundDatabase(fake, script);
    if (!db) return new Response("no such Worker", { status: 404 });
    fake.exec(db, "CREATE TABLE IF NOT EXISTS sim_users (email TEXT PRIMARY KEY, password TEXT NOT NULL)");
    fake.exec(db, "CREATE TABLE IF NOT EXISTS sim_workspaces (name TEXT NOT NULL, owner TEXT NOT NULL)");
    if (url.pathname.startsWith("/api/ai")) seen.ai += 1;
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname === "/readyz") {
      const ran = Number(fake.rows(db, "SELECT COUNT(*) AS n FROM _projectx_migrations")[0]!.n);
      const wrangler = script.endsWith("-ejected") ? fake.rows(db, "SELECT name FROM sqlite_master WHERE name = 'd1_migrations'").length : 1;
      const handed = wrangler ? Number(fake.rows(db, "SELECT COUNT(*) AS n FROM d1_migrations")[0]?.n ?? 0) : 0;
      const ok = ran > 0 && (!script.endsWith("-ejected") || handed === ran);
      return json(ok ? 200 : 503, { ok, checks: { migrations: ok ? "ok" : "pending" } });
    }
    if (url.pathname === "/" && request.method === "GET") return new Response("<!doctype html><html><body>landing</body></html>", { status: 200 });
    const user = sessions.get(/sid=([a-z0-9]+)/.exec(request.headers.get("cookie") ?? "")?.[1] ?? "");
    const body = request.method === "POST" ? ((await request.json()) as Record<string, string>) : {};
    const signedIn = (email: string) => {
      const sid = randomBytes(8).toString("hex");
      sessions.set(sid, email);
      return json(200, { token: `tok_${sid}` }, { "set-cookie": `sid=${sid}; Path=/; HttpOnly` });
    };
    // Story 6.17: core-auth's "free" auth profile: no passwords; sign-up and sign-in by emailed code, kept in the one shared
    // database's outbox, which only the preview's access key reads.
    fake.exec(db, "CREATE TABLE IF NOT EXISTS sim_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, code TEXT NOT NULL)");
    if (url.pathname === "/api/auth/sign-up/email" || url.pathname === "/api/auth/sign-in/email") return json(403, { error: { code: "PASSWORDS_DISABLED" } });
    if (url.pathname === "/api/auth/email-otp/send-verification-otp") {
      fake.exec(db, "INSERT INTO sim_outbox (recipient, code) VALUES (?, ?)", [body.email, String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000))]);
      return json(200, { success: true });
    }
    if (url.pathname === "/api/message-outbox") {
      if (script.endsWith("-ejected") || request.headers.get(KEY_HEADER) !== fake.secretOf(script, "POC_ACCESS_KEY")) return json(404, {});
      const recipient = (url.searchParams.get("recipient") ?? "").replace(/'/g, "''");
      const rows = fake.rows(db, `SELECT code FROM sim_outbox WHERE recipient = '${recipient}' ORDER BY seq DESC`);
      return json(200, { messages: rows.map((r) => ({ kind: "email-otp", body: `Your sign-in code is ${String(r.code)}` })) });
    }
    if (url.pathname === "/api/auth/sign-in/email-otp") {
      const email = body.email!.replace(/'/g, "''");
      const latest = fake.rows(db, `SELECT code FROM sim_outbox WHERE recipient = '${email}' ORDER BY seq DESC LIMIT 1`)[0];
      if (!latest || String(latest.code) !== body.otp) return json(400, { code: "INVALID_OTP" });
      fake.exec(db, "INSERT OR IGNORE INTO sim_users (email, password) VALUES (?, '')", [body.email]);
      return signedIn(body.email!);
    }
    if (url.pathname === "/api/workspaces") {
      if (!user) return json(401, { error: { code: "UNAUTHENTICATED" } });
      if (request.method === "POST") {
        fake.exec(db, "INSERT INTO sim_workspaces (name, owner) VALUES (?, ?)", [body.name, user]);
        return json(201, { workspace: { name: body.name } });
      }
      const rows = fake.rows(db, `SELECT name FROM sim_workspaces WHERE owner = '${user.replace(/'/g, "''")}'`);
      return json(200, { workspaces: rows.map((r) => ({ name: r.name })) });
    }
    return json(404, {});
  };
}

/** A wrangler.jsonc the drill wrote (whole-line comments only). */
const readConfig = (folder: string) =>
  JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
    name: string;
    compatibility_date: string;
    vars?: Record<string, string>;
    d1_databases: Array<{ database_id: string; database_name: string; migrations_dir: string }>;
  };

/**
 * Stands in for the ejected folder's npm and wrangler. Its wrangler speaks HTTP to the proxy (CLOUDFLARE_API_BASE_URL,
 * with the proxy token) exactly where the real one would send each request; the hand-over is the shipped code (scripts/adopt-database.lib.mjs), run with
 * that wrangler as its way to the database.
 */
function standInTools(options: { failAdopt?: boolean; foreignWrite?: boolean } = {}) {
  const ran: Array<{ tool: string; args: string[] }> = [];
  const tools: EjectDrillTools = {
    workDir: scratch("px-eject-drill-test-"),
    async install(folder) {
      return existsSync(join(folder, "package.json")) ? undefined : "no package.json";
    },
    async run(folder, tool, args, env): Promise<ToolRun> {
      ran.push({ tool, args });
      const api = async (method: string, path: string, body?: RequestInit["body"], headers: Record<string, string> = {}) => {
        const res = await fetch(`${env.CLOUDFLARE_API_BASE_URL}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
          method,
          headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, ...headers },
          ...(body !== undefined ? { body } : {}),
        });
        return { status: res.status, body: (await res.json()) as { success: boolean; result: unknown; errors?: Array<{ message: string }> } };
      };
      const config = readConfig(folder);
      const db = config.d1_databases[0]!;
      const execute = async (sql: string) => {
        const batch = sql
          .split(/;\s*\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((statement) => ({ sql: statement }));
        const res = await api("POST", `/d1/database/${db.database_id}/query`, JSON.stringify({ batch }), { "content-type": "application/json" });
        if (!res.body.success) throw new Error(`d1 execute: ${res.body.errors?.[0]?.message ?? res.status}`);
        return res.body.result as Array<{ results: Array<Record<string, unknown>> }>;
      };
      if (tool === "adopt") {
        if (options.failAdopt && args.length === 1) return { status: 1, out: "refused, nothing written: simulated" };
        // The shipped code (the command imports it and calls its main); `d1 list` goes through the proxy too.
        const shipped = (await import(pathToFileURL(join(folder, ADOPT_LIBRARY)).href)) as {
          main: (
            argv: string[],
            o: { cwd: string; execute: typeof execute; listDatabases: () => Promise<Array<{ uuid: string; name: string }>>; log: (l: string) => void },
          ) => Promise<number>;
        };
        const listDatabases = async () => {
          const res = await api("GET", "/d1/database?per_page=100");
          return (res.body.result as Array<{ uuid: string; name: string }>).map((d) => ({ uuid: d.uuid, name: d.name }));
        };
        const lines: string[] = [];
        const status = await shipped.main(args, { cwd: folder, execute, listDatabases, log: (l) => lines.push(l) });
        return { status, out: lines.join("\n") };
      }
      const files = readdirSync(join(folder, db.migrations_dir))
        .filter((n) => n.endsWith(".sql"))
        .sort();
      if (args[0] === "d1" && args[1] === "migrations") {
        // as wrangler: its table is created when missing, then compared with the folder's files
        const [, rows] = await execute(
          'CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);\nSELECT name FROM d1_migrations',
        );
        const applied = new Set((rows?.results ?? []).map((r) => String(r.name)));
        const pending = files.filter((f) => !applied.has(f));
        if (pending.length === 0) return { status: 0, out: "✅ No migrations to apply!" };
        if (args[2] === "apply") return { status: 1, out: `would run ${pending.length} migration(s) again` };
        return { status: 0, out: `Migrations to be applied:\n${pending.join("\n")}` };
      }
      if (args[0] === "deploy") {
        const secrets = JSON.parse(readFileSync(args[args.indexOf("--secrets-file") + 1]!, "utf8")) as Record<string, string>;
        const name = options.foreignWrite ? "someone-elses-app" : config.name;
        const metadata = {
          main_module: "index.js",
          compatibility_date: config.compatibility_date,
          compatibility_flags: ["nodejs_compat"],
          bindings: [
            { name: "DB", type: "d1", id: db.database_id },
            { name: "AI", type: "ai" },
            ...Object.entries(config.vars ?? {}).map(([k, v]) => ({ name: k, type: "plain_text", text: v })),
            ...Object.entries(secrets).map(([k, v]) => ({ name: k, type: "secret_text", text: v })),
          ],
        };
        const form = new FormData();
        form.set("metadata", JSON.stringify(metadata));
        form.set(
          "index.js",
          new Blob(["export default { fetch() { return new Response('ejected'); } };"], { type: "application/javascript+module" }),
          "index.js",
        );
        const put = await api("PUT", `/workers/scripts/${name}`, form);
        if (!put.body.success) return { status: 1, out: `upload failed: ${put.body.errors?.[0]?.message}` };
        const sub = await api("POST", `/workers/scripts/${name}/subdomain`, JSON.stringify({ enabled: true }), { "content-type": "application/json" });
        return sub.body.success ? { status: 0, out: `Uploaded ${name}` } : { status: 1, out: "subdomain failed" };
      }
      return { status: 1, out: `the stand-in wrangler does not know ${args.join(" ")}` };
    },
  };
  return { tools, ran };
}

function world() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const root = scratch("live-eject-");
  const lines: string[] = [];
  const seen = { ai: 0 };
  const deps = {
    credentials: { token: TOKEN, accountId: ACCOUNT },
    rootSecret: ROOT_SECRET,
    cloudflareFetch: fake.fetch,
    workerFetch: appSimulator(fake, seen),
    bundle,
    ledgerStore: memoryStore(),
    randomHex: (n: number) => randomBytes(n).toString("hex"),
    root,
    log: (line: string) => lines.push(line),
    sleep: async () => {},
    pollTimeoutMs: 5_000,
    pollIntervalMs: 1,
    blueprint: "reference-ai-saas" as const,
  };
  return { fake, root, lines, deps, seen };
}

describe("scripts/live-studio-deploy.ts --eject-check (story 6.6), offline against the fake Cloudflare", () => {
  test(
    "deploy through Studio, data before, export and eject, hand-over on the same D1, wrangler deploy, the reference checks on the ejected Worker; torn down",
    { timeout: 240_000 },
    async () => {
      const { fake, root, lines, deps, seen } = world();
      const { tools, ran } = standInTools();
      let generated: string | null = null;
      const result = await runLiveStudioDeploy({
        ...deps,
        ejectCheck: true,
        ejectTools: tools,
        readGeneratedSecret: async (studio, project, name) => (generated = await readGeneratedSecretFromVault(studio, project, name)),
      });
      expect(result.stoppedBecause, lines.join("\n")).toBeNull();
      expect(result.completed).toBe(true);
      const drill = (result.steps as Record<string, Record<string, unknown>>).eject!;
      expect(drill).toMatchObject({
        ran: true,
        mechanism: EJECT_DRILL_MECHANISM,
        before: { signUp: 200, workspace: 201 },
        ejected: { sameMigrations: true },
        handOver: { pendingBefore: true, checkBefore: 1, secondRunWrites: 0, checkAfter: 0, pendingAfter: false },
        deploy: { secretsGenerated: ["BETTER_AUTH_SECRET"], healthz: 200 },
        checks: {
          readyz: 200,
          landing: 200,
          earlierSignIn: 200,
          earlierWorkspaceListed: true,
          newSignUp: 200,
          newWorkspace: 201,
          seenByTangebricksDeploy: true,
          pendingAfterDeploy: false,
          appliedAgain: false,
        },
        proxy: { refusals: 0 },
      });
      const migrations = (drill.ejected as { migrations: number }).migrations;
      expect(migrations).toBeGreaterThan(10);
      expect(drill.handOver).toMatchObject({ recorded: migrations });
      expect(drill.checks).toMatchObject({ migrationRows: { pipeline: migrations, wrangler: migrations } });
      // the folder's own tools, in the README's order
      expect(ran.map((r) => `${r.tool} ${r.args.join(" ")}`)).toEqual([
        expect.stringMatching(/^wrangler d1 migrations list px-tangebricks-test-[0-9a-f]{8}-preview-db --remote$/),
        "adopt --remote --check",
        "adopt --remote",
        "adopt --remote",
        "adopt --remote --check",
        expect.stringMatching(/^wrangler d1 migrations list .* --remote$/),
        expect.stringMatching(/^wrangler deploy --secrets-file .*worker-secrets\.json$/),
        expect.stringMatching(/^wrangler d1 migrations list .* --remote$/),
        expect.stringMatching(/^wrangler d1 migrations apply .* --remote$/),
      ]);
      // the ejected Worker went through the guard (ledgered, so torn down); the secrets file is gone; no model call
      expect(fake.requests.some((r) => r.method === "PUT" && /\/workers\/scripts\/px-tangebricks-test-[0-9a-f]{8}-ejected$/.test(r.path))).toBe(true);
      expect(existsSync(join(tools.workDir, "worker-secrets.json"))).toBe(false);
      expect(seen.ai).toBe(0);
      expect(result.teardown!.leftBehind).toEqual([]);
      expect(fake.state().scripts).toEqual([]);
      expect(fake.state().databases).toEqual([]);

      const resultText = readFileSync(join(root, "evidence", "deployed", EJECT_DRILL_RESULT_FILE), "utf8");
      const callsText = readFileSync(join(root, "evidence", "deployed", EJECT_DRILL_CALLS_FILE), "utf8");
      expect(JSON.parse(resultText)).toMatchObject({ blueprint: "reference-ai-saas", ejectCheck: true, completed: true });
      expect(callsText).toContain("-ejected");
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, generated!, tools.workDir]) {
        expect(resultText).not.toContain(secret);
        expect(callsText).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
      }
    },
  );

  test("a refused hand-over stops the drill before anything is deployed from the folder, and it still tears down", { timeout: 240_000 }, async () => {
    const { fake, root, deps } = world();
    const { tools, ran } = standInTools({ failAdopt: true });
    const result = await runLiveStudioDeploy({ ...deps, ejectCheck: true, ejectTools: tools });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toContain("the hand-over records the migrations that ran");
    expect(ran.some((r) => r.tool === "wrangler" && r.args[0] === "deploy")).toBe(false);
    expect(result.teardown!.leftBehind).toEqual([]);
    expect(fake.state().scripts).toEqual([]);
    expect(readdirSync(join(root, "evidence", "deployed", "attempts")).some((f) => f.endsWith(EJECT_DRILL_RESULT_FILE))).toBe(true);
  });

  test("a wrangler write to a Worker that is not this run's is refused by the guard through the proxy, and the drill stops", { timeout: 240_000 }, async () => {
    const { fake, deps } = world();
    const { tools } = standInTools({ foreignWrite: true });
    const result = await runLiveStudioDeploy({ ...deps, ejectCheck: true, ejectTools: tools });
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toContain("deploying the ejected Worker with wrangler");
    expect(result.stoppedBecause).toContain("does not carry");
    expect(fake.requests.some((r) => r.path.includes("someone-elses-app"))).toBe(false);
    expect(result.teardown!.leftBehind).toEqual([]);
  });

  test("is refused before anything is sent: another blueprint, with another drill or check, or without its tools", async () => {
    const { fake, deps } = world();
    const { tools } = standInTools();
    for (const run of [
      { ...deps, blueprint: "invoice-flow" as const, ejectCheck: true, ejectTools: tools },
      { ...deps, ejectCheck: true, ejectTools: tools, llmCheck: true },
      { ...deps, ejectCheck: true, ejectTools: tools, rollbackCheck: true },
      { ...deps, ejectCheck: true },
    ])
      await expect(runLiveStudioDeploy(run)).rejects.toThrow(LiveProofRefusal);
    expect(fake.requests).toEqual([]);
  });
});

describe("the wrangler proxy", () => {
  const OWN = "px-tangebricks-test-0a1b2c3d-";
  const setup = async () => {
    const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
    const ledger = openLedger(
      memoryStore(),
      () => "0a1b2c3d",
      () => new Date(),
      STUDIO_TEST_NAME_POLICY,
    );
    const log: CallLine[] = [];
    const guardedFetch = createGuardedFetch({ fetch: fake.fetch, accountId: ACCOUNT, ownPrefix: OWN, ledger, log, phase: () => "proxy" });
    const proxy = await startWranglerProxy({ guardedFetch, token: TOKEN });
    return { fake, ledger, log, proxy };
  };
  const send = (proxy: { baseUrl: string }, method: string, path: string, token: string, body?: RequestInit["body"]) =>
    fetch(`${proxy.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined ? { body } : {}) });

  test("swaps the one-run proxy token for the real token; a request without it never reaches Cloudflare", async () => {
    const { fake, proxy, log } = await setup();
    try {
      const listed = await send(proxy, "GET", `/accounts/${ACCOUNT}/d1/database`, proxy.proxyToken);
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as { success: boolean }).success).toBe(true);
      expect(log).toHaveLength(1);
      const before = fake.requests.length;
      expect((await send(proxy, "GET", `/accounts/${ACCOUNT}/d1/database`, TOKEN)).status).toBe(401);
      expect((await send(proxy, "GET", `/accounts/${ACCOUNT}/d1/database`, "nope")).status).toBe(401);
      expect((await fetch(`${proxy.baseUrl.replace("/client/v4", "")}/elsewhere`)).status).toBe(404);
      expect(fake.requests.length).toBe(before);
      expect(proxy.refusals).toHaveLength(3);
      expect(proxy.proxyToken).not.toBe(TOKEN);
    } finally {
      await proxy.close();
    }
  });

  test("passes the guard's refusals back as 403s: another account, another Worker, a database this run does not own", async () => {
    const { fake, proxy, ledger } = await setup();
    try {
      const foreignDb = fake.seedDatabase("someone-elses-db");
      const form = new FormData();
      form.set(
        "metadata",
        JSON.stringify({ main_module: "index.js", compatibility_date: "2026-10-01", bindings: [{ name: "DB", type: "d1", id: foreignDb }] }),
      );
      form.set("index.js", new Blob(["export default {}"], { type: "application/javascript+module" }), "index.js");
      const refused = [
        await send(proxy, "PUT", `/accounts/${ACCOUNT}/workers/scripts/someone-elses-app`, proxy.proxyToken, form),
        await send(proxy, "PUT", `/accounts/${ACCOUNT}/workers/scripts/${OWN}ejected`, proxy.proxyToken, form),
        await send(proxy, "GET", `/accounts/ffffffffffffffffffffffffffffffff/workers/scripts`, proxy.proxyToken),
        await send(proxy, "POST", `/accounts/${ACCOUNT}/d1/database/${foreignDb}/query`, proxy.proxyToken, JSON.stringify({ sql: "DELETE FROM t" })),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403]);
      const messages = await Promise.all(refused.map(async (r) => ((await r.json()) as { errors: Array<{ message: string }> }).errors[0]!.message));
      expect(messages[0]).toContain("does not carry");
      expect(messages[1]).toContain("not a database this run ledgered");
      expect(messages[2]).toContain("another account");
      expect(messages[3]).toContain("not one of this run's databases");
      expect(proxy.refusals).toHaveLength(4);
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(ledger.entries().filter((e) => e.status === "created")).toEqual([]);
    } finally {
      await proxy.close();
    }
  });
});

describe("the write guard and wrangler's spelling of a D1 binding", () => {
  test("`id` (wrangler) is accepted for this run's own database; a binding whose `id` and `database_id` differ must have both its own", async () => {
    const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
    const own = "px-tangebricks-test-0a1b2c3d-";
    const ledger = openLedger(
      memoryStore(),
      () => "0a1b2c3d",
      () => new Date(),
      STUDIO_TEST_NAME_POLICY,
    );
    const guarded = createGuardedFetch({ fetch: fake.fetch, accountId: ACCOUNT, ownPrefix: own, ledger, log: [], phase: () => "t" });
    const api = (method: string, path: string, body?: RequestInit["body"], type?: string) =>
      guarded(
        new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
          method,
          headers: { authorization: `Bearer ${TOKEN}`, ...(type ? { "content-type": type } : {}) },
          ...(body !== undefined ? { body } : {}),
        }),
      );
    const made = await api("POST", "/d1/database", JSON.stringify({ name: `${own}preview-db` }), "application/json");
    const mine = ((await made.json()) as { result: { uuid: string } }).result.uuid;
    const theirs = fake.seedDatabase("someone-elses-db");
    const upload = (binding: Record<string, unknown>) => {
      const form = new FormData();
      form.set("metadata", JSON.stringify({ main_module: "index.js", compatibility_date: "2026-10-01", bindings: [{ name: "DB", type: "d1", ...binding }] }));
      form.set("index.js", new Blob(["export default {}"], { type: "application/javascript+module" }), "index.js");
      return api("PUT", `/workers/scripts/${own}ejected`, form);
    };
    expect((await upload({ id: mine })).status).toBe(200);
    await expect(upload({ database_id: mine, id: theirs })).rejects.toThrow(/not a database this run ledgered/);
    await expect(upload({ id: theirs, database_id: mine })).rejects.toThrow(/not a database this run ledgered/);
    await expect(upload({})).rejects.toThrow(/names no D1 database/);
  });
});

describe("the drill's helpers", () => {
  test("its child processes get only the allowlisted environment: nothing from the env file", () => {
    const parent = {
      Path: "C:\\bin",
      HOME: "/h",
      USERPROFILE: "C:\\Users\\u",
      SystemRoot: "C:\\Windows",
      TEMP: "/t",
      TMP: "/t2",
      APPDATA: "/a",
      LOCALAPPDATA: "/la",
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      PX_TELEMETRY_SECRET: ROOT_SECRET,
      CASHFREE_SANDBOX_SECRET_KEY: "x",
      npm_config_registry: "https://elsewhere",
      NODE_OPTIONS: "--require evil.js",
    };
    expect(childEnv(parent)).toEqual({
      Path: "C:\\bin",
      HOME: "/h",
      USERPROFILE: "C:\\Users\\u",
      SystemRoot: "C:\\Windows",
      TEMP: "/t",
      TMP: "/t2",
      APPDATA: "/a",
      LOCALAPPDATA: "/la",
    });
    expect(CHILD_ENV_ALLOWLIST).toHaveLength(8);
  });

  test("requiredSecrets reads the secrets a folder marks as required and generated", () => {
    const text = [
      "# x",
      "",
      "# a-brick: required; generate one: openssl rand -hex 32",
      "GEN=",
      "",
      "# a-brick: optional",
      "OPT=",
      "",
      "# b-brick: required",
      "NEED=",
      "# POC=",
      "",
    ].join("\n");
    expect(requiredSecrets(text)).toEqual({ generated: ["GEN"], missing: ["NEED"] });
  });

  test("pointWranglerConfig points the first database at an existing one and names this run's Worker", () => {
    const text =
      '// header\n{\n  "name": "app",\n  "d1_databases": [{ "binding": "DB", "database_name": "app", "database_id": "REPLACE_AT_DEPLOY", "migrations_dir": "migrations" }]\n}\n';
    const out = pointWranglerConfig(text, {
      worker: "px-x-ejected",
      databaseName: "px-x-preview-db",
      databaseId: "uuid-1",
      vars: { PX_ENVIRONMENT: "preview" },
    });
    const config = JSON.parse(out.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
    expect(config).toMatchObject({
      name: "px-x-ejected",
      vars: { PX_ENVIRONMENT: "preview" },
      d1_databases: [{ binding: "DB", database_name: "px-x-preview-db", database_id: "uuid-1", migrations_dir: "migrations" }],
    });
    expect(() => pointWranglerConfig('{"name":"x"}', { worker: "w", databaseName: "d", databaseId: "i", vars: {} })).toThrow();
  });
});
