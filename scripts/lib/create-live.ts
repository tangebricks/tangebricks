// Story 4.4, the live drill of `npm create @tangebricks` (scripts/create-live.ts): an app created from the local registry
// deploys itself with its own `npm run deploy` to workers.dev on the owner's test account, is checked, and is torn down.
// Story 4.30: it deploys both of the app's environments, staging first.
//
//   1. `npm create @tangebricks@latest px-tangebricks-test-<suffix>-create` (the caller's createApp): production's Worker
//      and D1 database take that name, staging's `<name>-staging`.
//   2. For staging (`npm run deploy`), then production (`npm run deploy -- --env production`): the first run creates the
//      env's database, writes its id into that env's block of wrangler.jsonc, applies the migrations remotely, sets the
//      generated secret and deploys. Run again, it reuses the database, keeps the secret and prints a Time Travel bookmark
//      taken before the migrations, which must be a bookmark of that database (DEPLOY_RERUN).
//   3. The two Workers bind different D1 databases; GET /readyz answers 200 on both, and GET / serves the landing page.
//   4. Teardown runs in `finally`, from the ledger; then the account is read: anything of this run left over fails it.
//
// Every wrangler request goes through a local proxy into the run's guard (scripts/lib/wrangler-proxy.ts): wrangler holds a
// one-run proxy token, never the API token; it can write only this run's own resources (and read Time Travel only of
// them), and every create is written to the ledger before it is sent. No R2, no payment, no model call.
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

/** The drill's own name after the run prefix: production's Worker and D1 database are `px-<project>-create`. */
export const CREATE_DRILL_SUFFIX = "create";
/** The app's environments, in the order the drill deploys them. */
const DRILL_ENVS = ["staging", "production"] as const;
type DrillEnv = (typeof DRILL_ENVS)[number];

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
  /**
   * Runs the app's own `npm run deploy` in `folder` with this environment (the proxy's settings) added: for staging with
   * no arguments, for production with `-- --env production`.
   */
  runDeploy: (folder: string, env: Record<string, string>, appEnv: DrillEnv) => Promise<ToolRun>;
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
  /** Production's Worker and database (the app's own name), and staging's. */
  names: { worker: string; database: string; staging: { worker: string; database: string } };
  checks: Record<string, unknown>;
  calls: CallLine[];
  proxy: { forwarded: number; refusals: string[] };
  teardown: { removed: string[]; alreadyGone: string[]; leftBehind: string[] };
  /** Values that must never reach the evidence or the console (the evidence writer checks for each). */
  secrets: Record<string, string>;
  /** Production's deployed address (the caller redacts the account's subdomain before writing it anywhere). */
  url?: string;
  /** Staging's deployed address (the same subdomain). */
  stagingUrl?: string;
}

const WORKERS_DEV_URL = /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/;
/** The bookmark the app's deploy prints (deploy-env.mjs restoreLines). */
const PRINTED_BOOKMARK = /--bookmark=([A-Za-z0-9_-]+)/;
/** A D1 Time Travel bookmark as Cloudflare writes them (developers.cloudflare.com/d1/reference/time-travel). */
const CLOUDFLARE_BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;

/** The D1 database id an env's block of the app's wrangler.jsonc names. */
function databaseIdIn(folder: string, env: DrillEnv): string | undefined {
  const config = JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
    env?: Record<string, { d1_databases?: Array<{ database_id?: string }> }>;
  };
  return config.env?.[env]?.d1_databases?.[0]?.database_id;
}

export async function runCreateLive(deps: CreateLiveDeps): Promise<CreateLiveResult> {
  const now = deps.now ?? (() => new Date());
  const commandStartedAt = now().toISOString();
  const existing = deps.ledgerStore.read();
  const live = existing?.entries.filter((e) => e.status !== "removed") ?? [];
  if (live.length > 0)
    throw new Error(`the ledger lists ${live.length} resource(s) not yet removed (${live.map((e) => e.name).join(", ")}): run with --teardown first`);
  const ledger = openLedger(deps.ledgerStore, () => deps.randomHex(4), now, STUDIO_TEST_NAME_POLICY, deps.credentials.accountId);
  const runPrefix = `px-${studioTestProject(ledger.suffix)}-`;
  const appName = `${runPrefix}${CREATE_DRILL_SUFFIX}`;
  // The app names production's Worker and database after its folder, and staging's after that with -staging.
  const names = { worker: appName, database: appName, staging: { worker: `${appName}-staging`, database: `${appName}-staging` } };
  const envNames = (env: DrillEnv) => (env === "staging" ? names.staging : names);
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

    const urls: Partial<Record<DrillEnv, string>> = {};
    const ids: Partial<Record<DrillEnv, string>> = {};
    for (const appEnv of DRILL_ENVS) {
      const own = envNames(appEnv);
      phase = `deploy-${appEnv}`;
      const first = await deps.runDeploy(folder, env, appEnv);
      must(`the app's npm run deploy (${appEnv})`, first.status === 0, { status: first.status, out: first.out.slice(-2000) });
      const dbEntry = ledger.entries().find((e) => e.kind === "d1_database" && e.name === own.database && e.status === "created");
      must(`the guard ledgered the database npm run deploy created (${appEnv})`, Boolean(dbEntry?.id), { ledgered: Boolean(dbEntry) });
      const workerEntry = ledger.entries().find((e) => e.kind === "worker_script" && e.name === own.worker && e.status === "created");
      must(`the guard ledgered the Worker npm run deploy uploaded (${appEnv})`, Boolean(workerEntry), {});
      must(`npm run deploy wrote the database id into env.${appEnv}`, databaseIdIn(folder, appEnv) === dbEntry!.id, {});
      must(`npm run deploy set the generated secret (${appEnv})`, first.out.includes("setting new random values for: BETTER_AUTH_SECRET"), {
        out: first.out.slice(-800),
      });
      must(`a database the run created gets no bookmark (${appEnv})`, first.out.includes("no restore point") && !PRINTED_BOOKMARK.test(first.out), {});
      const url = WORKERS_DEV_URL.exec(first.out)?.[0];
      must(`wrangler printed ${own.worker}'s workers.dev address`, url !== undefined && new URL(url).hostname.startsWith(`${own.worker}.`), {});
      urls[appEnv] = url;
      ids[appEnv] = dbEntry!.id;

      phase = `redeploy-${appEnv}`;
      const second = await deps.runDeploy(folder, env, appEnv);
      must(`npm run deploy, run again (${appEnv})`, second.status === 0, { status: second.status, out: second.out.slice(-2000) });
      const databases = ledger.entries().filter((e) => e.kind === "d1_database" && e.name === own.database);
      must(`the second deploy reused the database (${appEnv})`, databases.length === 1 && databaseIdIn(folder, appEnv) === dbEntry!.id, {
        databases: databases.length,
      });
      must(
        `the second deploy kept the secret (${appEnv})`,
        second.out.includes("secrets already set, kept: BETTER_AUTH_SECRET") && !second.out.includes("setting new random values"),
        { out: second.out.slice(-800) },
      );
      const bookmark = PRINTED_BOOKMARK.exec(second.out)?.[1];
      const restore = `npx wrangler d1 time-travel restore ${own.database} --env ${appEnv} --bookmark=${bookmark}`;
      must(`the second deploy printed a bookmark and its restore command (${appEnv})`, bookmark !== undefined && second.out.includes(restore), {
        out: second.out.slice(-800),
      });
      // A sanity check, not proof of ownership: Cloudflare gives a bookmark of the same form for this database now, and
      // bookmarks sort in time order, so the printed one is no later than that.
      const current = await rest.getD1Bookmark(dbEntry!.id!);
      const cloudflareForm = (b: string) => CLOUDFLARE_BOOKMARK.test(b);
      must(
        `the printed bookmark has the form of ${own.database}'s bookmarks and is no later than its current one`,
        cloudflareForm(bookmark!) === cloudflareForm(current) && (!cloudflareForm(current) || bookmark! <= current),
        { bookmark, current },
      );
      checks[appEnv] = {
        worker: own.worker,
        database: own.database,
        firstDeploy: { databaseCreated: true, databaseIdWritten: true, secretsPut: ["BETTER_AUTH_SECRET"], bookmark: false },
        secondDeploy: { databaseReused: true, secretsKept: ["BETTER_AUTH_SECRET"], bookmarkPrinted: true, restoreCommand: true },
      };
    }
    must("staging and production bind different D1 databases", Boolean(ids.staging) && ids.staging !== ids.production, {});
    result.url = urls.production;
    result.stagingUrl = urls.staging;

    phase = "checks";
    const get = async (base: string, path: string) => {
      const res = await deps.workerFetch(new Request(`${base}${path}`, { redirect: "manual" })).catch(() => null);
      return res ? { status: res.status, text: await res.text() } : { status: 0, text: "" };
    };
    for (const appEnv of DRILL_ENVS) {
      let ready = { status: 0, text: "" };
      for (const started = Date.now(); Date.now() - started < deps.pollTimeoutMs; await deps.sleep(deps.pollIntervalMs)) {
        ready = await get(urls[appEnv]!, "/readyz");
        if (ready.status === 200) break;
      }
      let readyBody: { ok?: unknown } = {};
      try {
        readyBody = JSON.parse(ready.text) as { ok?: unknown };
      } catch {
        // not JSON: the check below fails
      }
      checks[`readyz_${appEnv}`] = { status: ready.status, ok: readyBody.ok ?? null };
      must(`GET /readyz answers 200 (${appEnv})`, ready.status === 200 && readyBody.ok === true, { status: ready.status, body: ready.text.slice(0, 300) });
    }
    const landing = await get(urls.production!, "/");
    checks.landing = { status: landing.status, html: /<html/i.test(landing.text) };
    must("GET / serves the landing page", landing.status === 200 && /<html/i.test(landing.text), { status: landing.status });
    result.proxy = { forwarded: proxy.forwarded(), refusals: [...proxy.refusals] };
    must("the guard refused no wrangler request", proxy.refusals.length === 0, { refusals: proxy.refusals });
    say(
      "staging and production deployed by the app's own npm run deploy (each twice: its own database reused, the secret kept, a restore point printed); /readyz 200 on both; the landing page served",
    );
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
