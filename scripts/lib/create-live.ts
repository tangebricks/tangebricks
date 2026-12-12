// Story 4.4, the live drill of `npm create @tangebricks` (scripts/create-live.ts): an app created from the local registry
// deploys itself with its own `npm run deploy` to a workers.dev preview on the owner's test account, is checked, and is
// torn down.
//
//   1. `npm create @tangebricks@latest px-tangebricks-test-<suffix>-create` (the caller's createApp): the Worker and its
//      D1 database take that name.
//   2. The app's own `npm run deploy` (scripts/deploy.mjs) creates the database, writes its id into wrangler.jsonc,
//      applies the migrations remotely, sets the generated secret and deploys. Run again, it reuses the database and keeps
//      the secret (DEPLOY_RERUN).
//   3. GET /readyz answers 200 and GET / serves the landing page on workers.dev.
//   4. Teardown runs in `finally`, from the ledger; then the account is read: anything of this run left over fails it.
//
// Every wrangler request goes through a local proxy into the run's guard (scripts/lib/wrangler-proxy.ts): wrangler holds a
// one-run proxy token, never the API token; it can write only this run's own resources, and every create is written to
// the ledger before it is sent. No R2, no payment, no model call.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  STUDIO_TEST_NAME_POLICY,
  createClient,
  createRedactor,
  findUnledgered,
  openLedger,
  studioTestProject,
  teardown,
} from "../../packages/deploy/src/provisioner/index.ts";
import type { LedgerStore } from "../../packages/deploy/src/provisioner/index.ts";
import { createGuardedFetch } from "./live-studio.ts";
import type { CallLine } from "./live-studio.ts";
import type { ToolRun } from "./registry-live.ts";
import { startWranglerProxy } from "./wrangler-proxy.ts";

/** The drill's own name after the run prefix: the Worker and its D1 database are `px-<project>-create`. */
export const CREATE_DRILL_SUFFIX = "create";

export interface CreateLiveDeps {
  credentials: { token: string; accountId: string };
  /** The way to Cloudflare's API (the guard wraps it). */
  cloudflareFetch: (request: Request) => Promise<Response>;
  /** The way to the deployed Worker's workers.dev address. */
  workerFetch: (request: Request) => Promise<Response>;
  /** Where the ledger lives (a state folder outside the repository); it must hold nothing still in the account. */
  ledgerStore: LedgerStore;
  /** Creates the app in a folder named `name` (npm create from the local registry, or npm's); returns the folder. */
  createApp: (name: string) => Promise<{ folder: string; out: string; status: number | null }>;
  /** Runs the app's own `npm run deploy` in `folder` with this environment (the proxy's settings) added. */
  runDeploy: (folder: string, env: Record<string, string>) => Promise<ToolRun>;
  randomHex: (bytes: number) => string;
  sleep: (ms: number) => Promise<void>;
  pollTimeoutMs: number;
  pollIntervalMs: number;
  log: (line: string) => void;
  now?: () => Date;
  /** What createApp runs `npm create` with (for the log): `@tangebricks@latest` by default, `@tangebricks@<version>` with --from-npm. */
  createSpec?: string;
}

export interface CreateLiveResult {
  commandStartedAt: string;
  completed: boolean;
  stoppedBecause?: string;
  names: { worker: string; database: string };
  checks: Record<string, unknown>;
  calls: CallLine[];
  proxy: { forwarded: number; refusals: string[] };
  teardown: { removed: string[]; alreadyGone: string[]; leftBehind: string[] };
  /** Values that must never reach the evidence or the console (the evidence writer checks for each). */
  secrets: Record<string, string>;
  /** The deployed address (the caller redacts the account's subdomain before writing it anywhere). */
  url?: string;
}

const WORKERS_DEV_URL = /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/;

/** The D1 database id an app's wrangler.jsonc names. */
function databaseIdIn(folder: string): string | undefined {
  const config = JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
    name?: string;
    d1_databases?: Array<{ database_name?: string; database_id?: string }>;
  };
  return config.d1_databases?.[0]?.database_id;
}

export async function runCreateLive(deps: CreateLiveDeps): Promise<CreateLiveResult> {
  const now = deps.now ?? (() => new Date());
  const commandStartedAt = now().toISOString();
  const existing = deps.ledgerStore.read();
  const live = existing?.entries.filter((e) => e.status !== "removed") ?? [];
  if (live.length > 0)
    throw new Error(`the ledger lists ${live.length} resource(s) not yet removed (${live.map((e) => e.name).join(", ")}): run with --teardown first`);
  const ledger = openLedger(deps.ledgerStore, () => deps.randomHex(4), now, STUDIO_TEST_NAME_POLICY);
  const runPrefix = `px-${studioTestProject(ledger.suffix)}-`;
  const appName = `${runPrefix}${CREATE_DRILL_SUFFIX}`;
  // The app names its Worker and its database after its folder.
  const names = { worker: appName, database: appName };
  const secrets: Record<string, string> = { token: deps.credentials.token, accountId: deps.credentials.accountId };
  const hide = (text: string) => createRedactor(Object.values(secrets))(text);
  const say = (line: string) => deps.log(hide(line));
  const calls: CallLine[] = [];
  let phase = "start";
  const guardedFetch = createGuardedFetch({
    fetch: deps.cloudflareFetch,
    accountId: deps.credentials.accountId,
    ownPrefix: appName,
    ledger,
    log: calls,
    phase: () => phase,
  });
  const rest = createClient({ credentials: deps.credentials, fetch: guardedFetch, sleep: deps.sleep });
  const checks: Record<string, unknown> = {};
  const result: CreateLiveResult = {
    commandStartedAt,
    completed: false,
    names,
    checks,
    calls,
    proxy: { forwarded: 0, refusals: [] },
    teardown: { removed: [], alreadyGone: [], leftBehind: [] },
    secrets,
  };
  const must = (what: string, ok: boolean, detail: unknown) => {
    if (!ok) throw new Error(`${what} failed: ${hide(JSON.stringify(detail)).slice(0, 1500)}`);
  };

  const proxy = await startWranglerProxy({ guardedFetch, token: deps.credentials.token });
  secrets.proxyToken = proxy.proxyToken;
  const env = {
    CLOUDFLARE_API_BASE_URL: proxy.baseUrl,
    CLOUDFLARE_API_TOKEN: proxy.proxyToken,
    CLOUDFLARE_ACCOUNT_ID: deps.credentials.accountId,
    WRANGLER_SEND_METRICS: "false",
    CI: "1",
  };
  try {
    phase = "create";
    say(`npm create ${deps.createSpec ?? "@tangebricks@latest"} ${appName}`);
    const created = await deps.createApp(appName);
    must("npm create", created.status === 0 && created.out.includes("npm run deploy"), { status: created.status, out: created.out.slice(-1200) });
    const folder = created.folder;
    // The local secrets npm create generated never reach the evidence either.
    const vars = existsSync(join(folder, ".dev.vars")) ? readFileSync(join(folder, ".dev.vars"), "utf8") : "";
    for (const m of vars.matchAll(/^([A-Z][A-Z0-9_]*)=(.+)$/gm)) secrets[`devVars_${m[1]}`] = m[2]!;
    checks.created = true;

    phase = "deploy";
    const first = await deps.runDeploy(folder, env);
    must("the app's npm run deploy", first.status === 0, { status: first.status, out: first.out.slice(-2000) });
    const dbEntry = ledger.entries().find((e) => e.kind === "d1_database" && e.name === names.database && e.status === "created");
    must("the guard ledgered the database npm run deploy created", Boolean(dbEntry?.id), { ledgered: Boolean(dbEntry) });
    const workerEntry = ledger.entries().find((e) => e.kind === "worker_script" && e.name === names.worker && e.status === "created");
    must("the guard ledgered the Worker npm run deploy uploaded", Boolean(workerEntry), {});
    must("npm run deploy wrote the database id into wrangler.jsonc", databaseIdIn(folder) === dbEntry!.id, {});
    must("npm run deploy set the generated secret", first.out.includes("setting new random values for: BETTER_AUTH_SECRET"), { out: first.out.slice(-800) });
    const url = WORKERS_DEV_URL.exec(first.out)?.[0];
    must("wrangler printed the workers.dev address", url !== undefined && new URL(url).hostname.startsWith(`${names.worker}.`), {});
    result.url = url;
    checks.firstDeploy = { databaseCreated: true, databaseIdWritten: true, secretsPut: ["BETTER_AUTH_SECRET"] };

    phase = "redeploy";
    const second = await deps.runDeploy(folder, env);
    must("npm run deploy, run again", second.status === 0, { status: second.status, out: second.out.slice(-2000) });
    const databases = ledger.entries().filter((e) => e.kind === "d1_database");
    must("the second deploy reused the database", databases.length === 1 && databaseIdIn(folder) === dbEntry!.id, { databases: databases.length });
    must(
      "the second deploy kept the secret",
      second.out.includes("secrets already set, kept: BETTER_AUTH_SECRET") && !second.out.includes("setting new random values"),
      {
        out: second.out.slice(-800),
      },
    );
    checks.secondDeploy = { databaseReused: true, secretsKept: ["BETTER_AUTH_SECRET"] };

    phase = "checks";
    const get = async (path: string) => {
      const res = await deps.workerFetch(new Request(`${url}${path}`, { redirect: "manual" })).catch(() => null);
      return res ? { status: res.status, text: await res.text() } : { status: 0, text: "" };
    };
    let ready = { status: 0, text: "" };
    for (const started = Date.now(); Date.now() - started < deps.pollTimeoutMs; await deps.sleep(deps.pollIntervalMs)) {
      ready = await get("/readyz");
      if (ready.status === 200) break;
    }
    let readyBody: { ok?: unknown } = {};
    try {
      readyBody = JSON.parse(ready.text) as { ok?: unknown };
    } catch {
      // not JSON: the check below fails
    }
    const landing = await get("/");
    checks.readyz = { status: ready.status, ok: readyBody.ok ?? null };
    checks.landing = { status: landing.status, html: /<html/i.test(landing.text) };
    must("GET /readyz answers 200", ready.status === 200 && readyBody.ok === true, { status: ready.status, body: ready.text.slice(0, 300) });
    must("GET / serves the landing page", landing.status === 200 && /<html/i.test(landing.text), { status: landing.status });
    result.proxy = { forwarded: proxy.forwarded(), refusals: [...proxy.refusals] };
    must("the guard refused no wrangler request", proxy.refusals.length === 0, { refusals: proxy.refusals });
    say("deployed by its own npm run deploy (twice: the database reused, the secret kept); /readyz 200; the landing page served");
    result.completed = true;
  } catch (error) {
    result.stoppedBecause = hide(error instanceof Error ? error.message : String(error));
    say(`stopped: ${result.stoppedBecause}`);
  } finally {
    result.proxy = { forwarded: proxy.forwarded(), refusals: proxy.refusals.map(hide) };
    await proxy.close();
    phase = "teardown";
    try {
      const removed = await teardown(rest, ledger, STUDIO_TEST_NAME_POLICY);
      const strays = (await findUnledgered(rest, ledger, STUDIO_TEST_NAME_POLICY)).filter((s) => s.name.startsWith(runPrefix));
      const stillListed = ledger.entries().filter((e) => e.status !== "removed");
      result.teardown = {
        removed: removed.removed.map((r) => `${r.kind} ${r.name}`),
        alreadyGone: removed.alreadyGone.map((r) => `${r.kind} ${r.name}`),
        leftBehind: [...strays.map((s) => `${s.kind} ${s.name}`), ...stillListed.map((e) => `${e.kind} ${e.name}`)],
      };
    } catch (error) {
      result.teardown.leftBehind.push(`teardown failed: ${hide(error instanceof Error ? error.message : String(error))} (run again with --teardown)`);
    }
    if (result.teardown.leftBehind.length > 0) {
      result.completed = false;
      result.stoppedBecause = `${result.stoppedBecause ? `${result.stoppedBecause}; ` : ""}teardown left: ${result.teardown.leftBehind.join(", ")}`;
      say(`teardown left: ${result.teardown.leftBehind.join(", ")}`);
    } else say(`teardown: removed ${result.teardown.removed.join(", ") || "nothing"}; nothing of this run is left`);
  }
  return result;
}
