// Story 4.1, `pnpm registry:check --live`: the tracer app (built by the dry run from packages installed out of the local
// registry) deployed to a workers.dev preview on the owner's test account, checked, and torn down.
//
//   1. A D1 database px-tangebricks-test-<suffix>-registry-db is created with the app's own wrangler, the credit-wallet
//      migrations (copied from the installed package) are applied to it remotely, and the Worker
//      px-tangebricks-test-<suffix>-registry is deployed with a random bearer secret of this run.
//   2. The Worker answers 401 without the secret (and with a wrong one), and 200 with a zero balance with it.
//   3. Teardown runs in `finally`, from the ledger, then the account is read: anything of this run left over fails it.
//
// Every wrangler request goes through a local proxy into the run's guard (scripts/lib/wrangler-proxy.ts): wrangler holds
// a one-run proxy token, never the API token; it can write only this run's own resources, and every create is written to
// the ledger before it is sent. No R2, no payment, no model call.
import { rmSync, writeFileSync } from "node:fs";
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
import { startWranglerProxy } from "./wrangler-proxy.ts";
import { TRACER_SECRET_NAME, wranglerConfig } from "./registry-tracer.ts";

export interface ToolRun {
  status: number | null;
  out: string;
}

export interface RegistryLiveDeps {
  credentials: { token: string; accountId: string };
  /** The way to Cloudflare's API (the guard wraps it). */
  cloudflareFetch: (request: Request) => Promise<Response>;
  /** The way to the deployed Worker's workers.dev address. */
  workerFetch: (request: Request) => Promise<Response>;
  /** Where the ledger lives (a state folder outside the repository); it must hold nothing still in the account. */
  ledgerStore: LedgerStore;
  /** The tracer app folder the dry run built (its node_modules installed from the local registry). */
  folder: string;
  /** Runs the folder's own wrangler with this environment (the proxy's settings only, plus what finds programs). */
  wrangler: (args: string[], env: Record<string, string>) => Promise<ToolRun>;
  randomHex: (bytes: number) => string;
  sleep: (ms: number) => Promise<void>;
  pollTimeoutMs: number;
  pollIntervalMs: number;
  log: (line: string) => void;
  now?: () => Date;
}

export interface RegistryLiveResult {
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

/** The bearer check of the deployed tracer, as recorded. */
export interface AnswerCheck {
  status: number;
  body?: unknown;
}

const WORKERS_DEV_URL = /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/;

export async function runRegistryLive(deps: RegistryLiveDeps): Promise<RegistryLiveResult> {
  const now = deps.now ?? (() => new Date());
  const commandStartedAt = now().toISOString();
  const existing = deps.ledgerStore.read();
  const live = existing?.entries.filter((e) => e.status !== "removed") ?? [];
  if (live.length > 0)
    throw new Error(`the ledger lists ${live.length} resource(s) not yet removed (${live.map((e) => e.name).join(", ")}): run with --teardown first`);
  const ledger = openLedger(deps.ledgerStore, () => deps.randomHex(4), now, STUDIO_TEST_NAME_POLICY, deps.credentials.accountId);
  const runPrefix = `px-${studioTestProject(ledger.suffix)}-`;
  const names = { worker: `${runPrefix}registry`, database: `${runPrefix}registry-db` };
  const secret = deps.randomHex(32);
  const secrets: Record<string, string> = { token: deps.credentials.token, accountId: deps.credentials.accountId, tracerSecret: secret };
  const hide = (text: string) => createRedactor(Object.values(secrets))(text);
  const say = (line: string) => deps.log(hide(line));
  const calls: CallLine[] = [];
  let phase = "start";
  const guardedFetch = createGuardedFetch({
    fetch: deps.cloudflareFetch,
    accountId: deps.credentials.accountId,
    ownPrefix: names.worker,
    ledger,
    log: calls,
    phase: () => phase,
  });
  const rest = createClient({ credentials: deps.credentials, fetch: guardedFetch, sleep: deps.sleep, alsoHide: [secret] });
  const checks: Record<string, unknown> = {};
  const result: RegistryLiveResult = {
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
  const wrangler = (args: string[]) => deps.wrangler(args, env);
  const secretsFile = join(deps.folder, "..", "tracer-secrets.json");
  try {
    say(`deploying the tracer as ${names.worker} (database ${names.database})`);
    phase = "d1-create";
    const created = await wrangler(["d1", "create", names.database]);
    must("creating the D1 database with wrangler", created.status === 0, { status: created.status, out: created.out.slice(-1200) });
    const entry = ledger.entries().find((e) => e.kind === "d1_database" && e.name === names.database && e.status === "created");
    must("the guard ledgered the database with its id", Boolean(entry?.id), { ledgered: Boolean(entry) });
    // Written in full after the create, so whatever `d1 create` may have added to the config is replaced.
    writeFileSync(join(deps.folder, "wrangler.jsonc"), wranglerConfig({ worker: names.worker, databaseName: names.database, databaseId: entry!.id! }));

    phase = "migrations";
    const migrated = await wrangler(["d1", "migrations", "apply", names.database, "--remote"]);
    must("applying the credit-wallet migrations remotely", migrated.status === 0, { status: migrated.status, out: migrated.out.slice(-1200) });
    const pending = await wrangler(["d1", "migrations", "list", names.database, "--remote"]);
    must("nothing pending after the migrations", pending.status === 0 && pending.out.includes("No migrations to apply"), { out: pending.out.slice(-800) });
    checks.migrationsApplied = true;

    phase = "deploy";
    writeFileSync(secretsFile, JSON.stringify({ [TRACER_SECRET_NAME]: secret }));
    const deployed = await wrangler(["deploy", "--secrets-file", secretsFile]);
    rmSync(secretsFile, { force: true });
    must("deploying the tracer Worker with wrangler", deployed.status === 0, { status: deployed.status, out: deployed.out.slice(-1500) });
    const url = WORKERS_DEV_URL.exec(deployed.out)?.[0];
    must("wrangler printed the workers.dev address", url !== undefined && new URL(url).hostname.startsWith(`${names.worker}.`), {});
    result.url = url;

    phase = "checks";
    const get = async (path: string, bearer?: string): Promise<AnswerCheck> => {
      const res = await deps
        .workerFetch(new Request(`${url}${path}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, redirect: "manual" }))
        .catch(() => null);
      if (!res) return { status: 0 };
      const text = await res.text();
      try {
        return { status: res.status, body: JSON.parse(text) as unknown };
      } catch {
        return { status: res.status };
      }
    };
    // A new workers.dev address takes a few seconds to answer: wait for the authorised read.
    let withSecret: AnswerCheck = { status: 0 };
    for (const started = Date.now(); Date.now() - started < deps.pollTimeoutMs; await deps.sleep(deps.pollIntervalMs)) {
      withSecret = await get("/v1/wallet", secret);
      if (withSecret.status === 200) break;
    }
    const noSecret = await get("/v1/wallet");
    const wrongSecret = await get("/v1/wallet", deps.randomHex(32));
    const tracer = await get("/v1/tracer", secret);
    const balance = withSecret.body as { currentBalance?: unknown; currentBalanceMilli?: unknown } | undefined;
    checks.noSecret = noSecret.status;
    checks.wrongSecret = wrongSecret.status;
    checks.withSecret = {
      status: withSecret.status,
      currentBalance: balance?.currentBalance ?? null,
      currentBalanceMilli: balance?.currentBalanceMilli ?? null,
    };
    checks.tracerRoute = { status: tracer.status, body: tracer.body ?? null };
    must("GET /v1/wallet without the secret answers 401", noSecret.status === 401, noSecret);
    must("GET /v1/wallet with a wrong secret answers 401", wrongSecret.status === 401, wrongSecret);
    must("GET /v1/wallet with the secret answers 200 with a zero balance", withSecret.status === 200 && balance?.currentBalanceMilli === 0, withSecret);
    must("GET /v1/tracer runs each package's built code", tracer.status === 200 && (tracer.body as { sdk?: unknown } | undefined)?.sdk === 1.5, tracer);
    result.proxy = { forwarded: proxy.forwarded(), refusals: [...proxy.refusals] };
    must("the guard refused no wrangler request", proxy.refusals.length === 0, { refusals: proxy.refusals });
    say("401 without the secret and with a wrong one; 200 with a zero balance with it");
    result.completed = true;
  } catch (error) {
    result.stoppedBecause = hide(error instanceof Error ? error.message : String(error));
    say(`stopped: ${result.stoppedBecause}`);
  } finally {
    rmSync(secretsFile, { force: true });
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

/**
 * Only teardown: removes what an interrupted run's ledger lists, through the same guard. `ownSuffix` is the drill's own
 * name after the run prefix ("registry"; story 4.4's create drill passes "create").
 */
export async function runRegistryTeardown(
  deps: Pick<RegistryLiveDeps, "credentials" | "cloudflareFetch" | "ledgerStore" | "sleep"> & { ownSuffix?: string },
): Promise<{ removed: string[]; leftBehind: string[] }> {
  const data = deps.ledgerStore.read();
  if (!data) return { removed: [], leftBehind: [] };
  const ledger = openLedger(deps.ledgerStore, () => data.suffix, undefined, STUDIO_TEST_NAME_POLICY, deps.credentials.accountId);
  const guardedFetch = createGuardedFetch({
    fetch: deps.cloudflareFetch,
    accountId: deps.credentials.accountId,
    ownPrefix: `px-${studioTestProject(ledger.suffix)}-${deps.ownSuffix ?? "registry"}`,
    ledger,
    log: [],
    phase: () => "teardown",
  });
  const rest = createClient({ credentials: deps.credentials, fetch: guardedFetch, sleep: deps.sleep });
  const hide = createRedactor([deps.credentials.token, deps.credentials.accountId]);
  try {
    const removed = await teardown(rest, ledger, STUDIO_TEST_NAME_POLICY);
    // As after a live run: anything of this run still in the account, or still listed in the ledger, is left behind.
    const runPrefix = `px-${studioTestProject(ledger.suffix)}-`;
    const strays = (await findUnledgered(rest, ledger, STUDIO_TEST_NAME_POLICY)).filter((s) => s.name.startsWith(runPrefix));
    const stillListed = ledger.entries().filter((e) => e.status !== "removed");
    return {
      removed: removed.removed.map((r) => `${r.kind} ${r.name}`),
      leftBehind: [...strays.map((s) => `${s.kind} ${s.name}`), ...stillListed.map((e) => `${e.kind} ${e.name}`)],
    };
  } catch (error) {
    return {
      removed: [],
      leftBehind: [`teardown failed: ${hide(error instanceof Error ? error.message : String(error))} (run again with --teardown)`],
    };
  }
}
