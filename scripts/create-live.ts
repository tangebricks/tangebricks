#!/usr/bin/env node
/**
 * scripts/create-live.ts (story 4.4): the live drill of `npm create @tangebricks`, on the owner's test account.
 *
 * Publishes the publish list to a local Verdaccio (as `pnpm create:check` does), creates the app with
 * `npm create @tangebricks@latest px-tangebricks-test-<suffix>-create` outside the repository, and lets the app deploy
 * itself with its own `npm run deploy`, staging then production (story 4.30), each twice, through the run's wrangler proxy
 * and guard (scripts/lib/create-live.ts):
 * /readyz must answer 200 on workers.dev and the landing page must be served. Everything is torn down in `finally`; the
 * redacted evidence goes to evidence/deployed/create-live-result.json.
 *
 * The credentials come from an env file outside the repository (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID); no child
 * process (npm, wrangler) ever sees the API token or anything else from it.
 *
 * Story 4.5: with `--from-npm <version>` nothing is published locally: the app is created from the real npm registry with
 * `npm create @tangebricks@<version>` (the post-publish drill, pinned to the version just published: a release candidate
 * is under `next`, and `latest` names it too only while it is the package's first publish), and everything else is the
 * same. Its evidence goes to evidence/deployed/create-live-npm-result.json; the 4.4 drill's create-live-result.json is
 * never replaced by it. Since story 4.30 the drill deploys staging and production, so --from-npm needs a version of
 * @tangebricks/create whose apps have both envs (one released after that story).
 *
 * Usage:
 *   node scripts/create-live.ts --env-file <outside the repo>/.env --state-dir <outside the repo>/create-4.4
 *   node scripts/create-live.ts --env-file <same> --state-dir <same folder> --from-npm 0.6.0-rc.1
 *   node scripts/create-live.ts --env-file <same> --state-dir <same folder> --teardown
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialsError, fileStore, findSecrets, loadCredentials } from "../packages/deploy/src/provisioner/index.ts";
import { npmCreate } from "./create-check.ts";
import { CREATE_DRILL_SUFFIX, runCreateLive } from "./lib/create-live.ts";
import type { CreateLiveResult } from "./lib/create-live.ts";
import { childEnv } from "./lib/eject-drill-run.ts";
import { stampEvidence, writeEvidence } from "./lib/evidence-stamp.ts";
import { recordLiveIntegrity } from "./lib/live-evidence.ts";
import { accountSubdomainOf, redactWorkersDevSubdomains } from "./lib/redact-subdomain.ts";
import { runRegistryTeardown } from "./lib/registry-live.ts";
import type { ToolRun } from "./lib/registry-live.ts";
import { NPM_REGISTRY } from "./lib/npm-publish.ts";
import { isInside } from "./lib/registry-tracer.ts";
import { NPM_CACHE_DIR, publishLocally } from "./registry-check.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const RESULT_FILE = "create-live-result.json";
/** Story 4.5: the post-publish drill's own evidence file (--from-npm), beside the 4.4 drill's. */
const NPM_RESULT_FILE = "create-live-npm-result.json";

/** The evidence file a run writes: the 4.4 drill's, or with --from-npm the post-publish drill's own. */
export function resultFileFor(fromNpm: string | undefined): string {
  return fromNpm ? NPM_RESULT_FILE : RESULT_FILE;
}

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function stateFolder(argv: string[]): string {
  const arg = flag(argv, "--state-dir");
  if (!arg) throw new Error("--state-dir <folder outside the repository> is required: the ledger is kept there");
  const dir = resolve(arg);
  if (isInside(dir, repoRoot)) throw new Error("the state folder must be outside the repository");
  return dir;
}

/**
 * Runs `npm run deploy` in the app (asynchronously: the proxy it talks to lives in this process), echoing it redacted:
 * staging with no arguments, production with `-- --env production` (story 4.30).
 */
function npmRunDeploy(folder: string, env: NodeJS.ProcessEnv, redact: (text: string) => string, appEnv: "staging" | "production"): Promise<ToolRun> {
  const args = ["run", "deploy", ...(appEnv === "production" ? ["--", "--env", "production"] : [])];
  console.log(`$ npm ${args.join(" ")}`);
  return new Promise((done) => {
    const child =
      process.platform === "win32"
        ? spawn(`npm ${args.join(" ")}`, { cwd: folder, env, shell: true, stdio: ["ignore", "pipe", "pipe"] })
        : spawn("npm", args, { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const take = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      out += text;
      process.stdout.write(redact(text));
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    child.on("error", (error) => done({ status: null, out: `${out}\n${error.message}` }));
    child.on("close", (status) => done({ status, out }));
  });
}

/** `--from-npm <version>`: a published version of @tangebricks/create (x.y.z or x.y.z-pre), else undefined. */
export function fromNpmVersion(argv: string[]): string | undefined {
  const at = argv.indexOf("--from-npm");
  if (at < 0) return undefined;
  const version = argv[at + 1];
  if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("--from-npm needs a version, for example --from-npm 0.6.0-rc.1");
  return version;
}

const FROM_NPM_MECHANISM =
  "npm create @tangebricks@<version> <name> from the real npm registry (story 4.5: nothing published locally), outside the repository, no terminal (writes the reference-ai-saas app, npm install) -> the app's own npm run deploy for staging, then npm run deploy -- --env production, each twice, with wrangler going through a local proxy into the run's guard (creates the env's D1 database and writes its id into that env's block, applies the migrations remotely, sets the generated secret, deploys; the second run reuses the database, keeps the secret and prints a Time Travel bookmark taken before the migrations) -> two different databases; /readyz on both Workers and the landing page on workers.dev -> teardown from the ledger.";

/** The live result as committed evidence: redacted, checked for every secret, then written and recorded. */
function writeLiveEvidence(result: CreateLiveResult, packages: Array<{ name: string; version: string }>, fromNpm?: string): string {
  const subdomain = result.url ? accountSubdomainOf(result.url) : undefined;
  const body = redactWorkersDevSubdomains({
    story: fromNpm ? "4.5" : "4.4",
    commandStartedAt: result.commandStartedAt,
    completed: result.completed,
    ...(result.stoppedBecause ? { stoppedBecause: result.stoppedBecause } : {}),
    ...(fromNpm ? { registry: NPM_REGISTRY } : {}),
    mechanism: fromNpm
      ? FROM_NPM_MECHANISM
      : "publish list packed (create's prepack bakes its templates from tangebricks eject) -> local Verdaccio -> npm create @tangebricks@latest <name> outside the repository, no terminal (writes the reference-ai-saas app, npm install) -> the app's own npm run deploy for staging, then npm run deploy -- --env production, each twice, with wrangler going through a local proxy into the run's guard (creates the env's D1 database and writes its id into that env's block, applies the migrations remotely, sets the generated secret, deploys; the second run reuses the database, keeps the secret and prints a Time Travel bookmark taken before the migrations) -> two different databases; /readyz on both Workers and the landing page on workers.dev -> teardown from the ledger.",
    packages: packages.filter((p) => p.name === "@tangebricks/create").map((p) => ({ name: p.name, version: p.version })),
    names: result.names,
    url: result.url ?? null,
    stagingUrl: result.stagingUrl ?? null,
    checks: result.checks,
    proxy: { forwarded: result.proxy.forwarded, refusals: result.proxy.refusals },
    calls: result.calls.map((c) => ({ phase: c.phase, method: c.method, path: c.path, status: c.status, write: c.write })),
    teardown: result.teardown,
  });
  const text = JSON.stringify(body);
  const hits = findSecrets(text, result.secrets);
  if (hits.length > 0) throw new Error(`refusing to write the evidence: it contains ${hits.join(" and ")}`);
  if (subdomain && text.includes(subdomain)) throw new Error("refusing to write the evidence: it contains the account's workers.dev subdomain");
  const dir = join(repoRoot, "evidence", "deployed");
  const stamp = result.commandStartedAt.replace(/[:.]/g, "-");
  const file = resultFileFor(fromNpm);
  const target = result.completed ? join(dir, file) : join(dir, "attempts", `${stamp}-${file}`);
  if (result.completed && existsSync(target)) {
    mkdirSync(join(dir, "attempts"), { recursive: true });
    const previous = JSON.parse(readFileSync(target, "utf8")) as { commandStartedAt?: string };
    renameSync(target, join(dir, "attempts", `${String(previous.commandStartedAt ?? stamp).replace(/[:.]/g, "-")}-${file}`));
  }
  writeEvidence(target, body, stampEvidence("scripts/create-live.ts"));
  const integrity = recordLiveIntegrity(repoRoot);
  if (!integrity.ok) throw new Error(`evidence:record-live refused: ${integrity.errors.join("; ")}`);
  return target;
}

export async function main(argv: string[]): Promise<number> {
  const keep = argv.includes("--keep");
  let credentials: { token: string; accountId: string };
  let ledgerPath: string;
  let fromNpm: string | undefined;
  try {
    fromNpm = fromNpmVersion(argv);
    const envFile = flag(argv, "--env-file");
    if (envFile) {
      if (isInside(resolve(envFile), repoRoot)) throw new Error("the env file must be outside the repository");
      process.loadEnvFile(envFile);
    }
    credentials = loadCredentials(process.env);
    ledgerPath = join(stateFolder(argv), "ledger.json");
  } catch (error) {
    console.error(error instanceof CredentialsError ? error.message : `create live drill refused: ${(error as Error).message}`);
    return 2;
  }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  if (argv.includes("--teardown")) {
    const { removed, leftBehind } = await runRegistryTeardown({
      credentials,
      cloudflareFetch: (r) => fetch(r),
      ledgerStore: fileStore(ledgerPath),
      sleep,
      ownSuffix: CREATE_DRILL_SUFFIX,
    });
    console.log(removed.length === 0 ? "nothing to remove" : `removed ${removed.join(", ")}`);
    if (leftBehind.length === 0) return 0;
    console.error(`teardown left: ${leftBehind.join(", ")}`);
    return 1;
  }

  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-create-live-")));
  try {
    if (isInside(work, repoRoot) || isInside(repoRoot, work)) throw new Error(`${work} must be outside the repository (${repoRoot})`);
    // --from-npm: the real registry, nothing published; otherwise the publish list on a local Verdaccio.
    const local = fromNpm ? undefined : await publishLocally(join(work, "registry-work"), repoRoot);
    const registryUrl = local ? local.registry.url : NPM_REGISTRY;
    const packages = local ? local.packages : [{ name: "@tangebricks/create", version: fromNpm! }];
    const createSpec = fromNpm ? `@tangebricks@${fromNpm}` : "@tangebricks@latest";
    try {
      // Children get only what finds programs (childEnv), the local registry and a throwaway npm cache: never the env file.
      const base: NodeJS.ProcessEnv = { ...childEnv(process.env), npm_config_cache: join(work, NPM_CACHE_DIR), CI: "1", WRANGLER_SEND_METRICS: "false" };
      const apps = join(work, "apps");
      mkdirSync(apps, { recursive: true });
      // A finished ledger is kept beside the new one, and the new run gets a new suffix.
      const store = fileStore(ledgerPath);
      const previous = store.read();
      if (previous && previous.entries.every((e) => e.status === "removed"))
        renameSync(ledgerPath, `${ledgerPath}.${new Date().toISOString().replace(/[:.]/g, "-")}.done`);
      const hideAccount = (text: string) => redactWorkersDevSubdomains(text.split(credentials.accountId).join("[account]"));
      const result = await runCreateLive({
        credentials,
        cloudflareFetch: (request) => fetch(request),
        workerFetch: (request) => fetch(new Request(request, { signal: AbortSignal.timeout(20_000) })),
        ledgerStore: store,
        createApp: async (name) => {
          const created = npmCreate(apps, [name], { ...base, npm_config_registry: registryUrl, npm_config_yes: "true" }, createSpec);
          return { folder: join(apps, name), ...created };
        },
        runDeploy: (folder, env, appEnv) => npmRunDeploy(folder, { ...base, ...env }, hideAccount, appEnv),
        randomHex: (bytes) => randomBytes(bytes).toString("hex"),
        sleep,
        pollTimeoutMs: 120_000,
        pollIntervalMs: 3_000,
        log: (line) => console.log(redactWorkersDevSubdomains(line)),
        createSpec,
      });
      const written = writeLiveEvidence(result, packages, fromNpm);
      console.log(
        `evidence: ${written
          .slice(repoRoot.length + 1)
          .split("\\")
          .join("/")}`,
      );
      console.log(
        result.completed
          ? "create live drill PASS: teardown left nothing"
          : `create live drill FAILED: ${redactWorkersDevSubdomains(result.stoppedBecause ?? "")}`,
      );
      return result.completed ? 0 : 1;
    } finally {
      await local?.registry.stop();
    }
  } catch (error) {
    console.error(`create live drill failed: ${(error as Error).message}`);
    return 1;
  } finally {
    rmSync(join(work, NPM_CACHE_DIR), { recursive: true, force: true });
    rmSync(join(work, "registry-work", NPM_CACHE_DIR), { recursive: true, force: true });
    if (keep) console.log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
