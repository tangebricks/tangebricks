#!/usr/bin/env node
/**
 * scripts/create-check.ts (`pnpm create:check`, story 4.4)
 *
 * Proves `npm create @tangebricks` works from a registry, outside this repository. Nothing is deployed and nothing is
 * published to the real npm registry.
 *
 * 1. Every package on the publish list (now with @tangebricks/create) is packed, checked and published to a local
 *    Verdaccio (registry-check.ts's `publishLocally`; create's prepack bakes its templates from `tangebricks eject`). The
 *    create tarball holds only dist/, README, LICENSE, NOTICE, CHANGELOG and package.json, and every @tangebricks
 *    version a template names is the published one.
 * 2. In a folder outside the repository, with the local registry and a throwaway npm cache in the environment only (no
 *    .npmrc) and no terminal, every `npm create @tangebricks@latest ...` line of docs/quick-start.md, exactly as written
 *    but for the folder (story 4.7: the doc is read here, so the two cannot drift; every other line of its `sh` blocks
 *    must be one create:check accounts for, and the lines together must create and install every offered preset; story
 *    4.24: every `$ ` command line of docs/start.txt must be one the quick start has and one create:check accounts for). A line
 *    with `--no-install` must write the app (the checks below that need no install) and install nothing. For every other
 *    line the app is written and installed (npm install ran), the
 *    printed steps name `npm run dev` and `npm run deploy`, it is named after its folder, every @tangebricks package is
 *    a built registry copy (no vendor/, nothing from the repository), no file but package-lock.json names the registry,
 *    `npm run add-entity field_notes ...` adds a table and a second run for the name fails and changes nothing (story
 *    4.18; scripts/lib/create-add-entity.ts), the typed API client knows the new table, refuses a field it does not have and
 *    is reported when older than openapi.json (story 15.11; scripts/lib/create-client.ts), `npx @tangebricks/cli account` adds
 *    the account screens, which type-check, build and are served, and the app builds again without them (story 15.12;
 *    scripts/lib/create-account.ts), `npm run typecheck` and `npm run build` pass (every bundled @tangebricks file from node_modules/<name>/dist/),
 *    `npx wrangler deploy --dry-run --env staging` and `--env production` each list every binding the top level declares
 *    (story 4.30: wrangler does not inherit bindings into an env), `npm test` passes (story 4.26: the app's example tests in the Workers runtime; a failing one fails this check), and
 *    `npm run dev` (local migrations, then wrangler dev) answers GET /readyz 200 and serves the landing page. All of
 *    step 2 runs with no Cloudflare login (empty home and wrangler config, no CLOUDFLARE_* or WRANGLER_*), as on CI.
 *    Story 1.34: each app is then agent-operable on that local `npm run dev` (a random POC_ACCESS_KEY in .dev.vars opens
 *    its dev outbox to this check only, and is never printed): a user signs in by emailed code, creates a workspace and
 *    mints an API key; the added table refuses a request with no credential; an outside agent with only that key creates
 *    a row of the added table (so `npm run dev` applied its migration and it is in tools/list) through the app's own
 *    MCP server (/mcp), the row is listed over REST with the key (GET /api/<entity>), and the key's own audit
 *    (GET /api/audit/events?actor=self) holds the `mcp.tool_call` row of that create.
 * 3. `npm create` into the now non-empty default folder exits 1 and changes nothing.
 *
 * Usage: node scripts/create-check.ts [--keep]
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registryEnv, runNpm } from "../packages/cli/src/index.ts";
import { DEFAULT_PRESET } from "../packages/create/src/index.ts";
import { auditApiKey } from "./app-audit.ts";
import { registryInstallProblems, registryLeaks } from "./eject-build-check.ts";
import { signInByEmailCode } from "./lib/auth-profile-drill.ts";
import { accountPageProblems, accountScreenProblems } from "./lib/create-account.ts";
import { ADDED_TABLE, addEntityProblems } from "./lib/create-add-entity.ts";
import { clientCallProblems, typedClientProblems } from "./lib/create-client.ts";
import { APP_ENVS, envDryRunProblems, readAppWrangler } from "./lib/create-env-check.ts";
import { createCookieClient } from "./lib/cookie-client.ts";
import {
  CREATE_PACKAGE,
  QUICK_START_CREATE,
  agentAccessProblems,
  appTestProblems,
  createTarballProblems,
  createdAppProblems,
  firstPartyPinProblems,
  quickStartCases,
  quickStartCommands,
  quickStartFolders,
  quickStartProblems,
  startTxtProblems,
  stepsProblems,
  templateVersionProblems,
  waitFor200,
  withDevVar,
  withoutCloudflareLogin,
} from "./lib/create-check.ts";
import type { AgentAccessSteps, TemplateList } from "./lib/create-check.ts";
import { secondAgentViaMcp } from "./lib/mcp-second-agent.ts";
import { releaseVersionPackages } from "./lib/npm-publish.ts";
import { appImports, isInside, metafileProblems, readTarball } from "./lib/registry-tracer.ts";
import { NPM_CACHE_DIR, npmEnv, publishLocally } from "./registry-check.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Story 4.7: the guide whose `npm create` lines are the apps created. */
const QUICK_START = "docs/quick-start.md";
/** Story 4.24: the page an agent reads; each of its `$ ` command lines must be one the quick start has and this check runs or accounts for. */
const START_TXT = "docs/start.txt";
/** Story 4.26: the tests the example test file of an offered template has (/readyz, and sign-in to create-and-list). */
const EXAMPLE_TESTS = 2;

function fail(problems: string[], what: string): void {
  if (problems.length === 0) return;
  throw new Error(`${what}:\n  ${problems.join("\n  ")}`);
}

function run(command: "npm" | "npx", args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  console.log(`$ ${command} ${args.join(" ")}`);
  const { status, error } = runNpm(command, args, cwd, "inherit", env);
  if (error || status !== 0) throw new Error(`${command} ${args.join(" ")} ${error ? `could not run (${error.message})` : `exited ${status}`}`);
}

/**
 * `npm create @tangebricks@latest ...` in `cwd`, with no terminal; its status and output (shown too). `spec` names another
 * version (story 4.5's `create:live --from-npm <version>`: `@tangebricks@<version>`).
 */
export function npmCreate(cwd: string, args: string[], env: NodeJS.ProcessEnv, spec = "@tangebricks@latest"): { status: number | null; out: string } {
  const all = ["create", spec, ...args];
  console.log(`$ npm ${all.join(" ")}`);
  const options = { cwd, env, encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
  const result = process.platform === "win32" ? spawnSync(`npm ${all.join(" ")}`, { ...options, shell: true }) : spawnSync("npm", all, options);
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`;
  console.log(out.trim());
  return { status: result.status, out };
}

export async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** Stops a process and everything it started (npm -> shell -> wrangler -> workerd). */
export async function stopTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
}

/** The header the dev outbox reads the access key from (bricks/omnichannel-outbound ACCESS_KEY_HEADER). */
const ACCESS_KEY_HEADER = "x-poc-key";

/**
 * Story 1.34: the agent-access probe of a created app running on `base`. A user signs in by emailed code (read from the
 * dev outbox with `accessKey`), creates a workspace and mints an API key there; an outside agent with only the key (the
 * official MCP client, scripts/lib/mcp-second-agent.ts) creates a row of an entity through /mcp and reads it back; the
 * entity's collection is then listed over REST with the key, and the key's own audit is read with the key. Throws with
 * agentAccessProblems' findings (no secret in them); returns the summary line.
 */
async function agentAccessCheck(folder: string, base: string, template: string, accessKey: string, entity: string): Promise<string> {
  const appFetch = (request: Request) => fetch(request);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const client = createCookieClient(appFetch, base);
  const signed = await signInByEmailCode({
    workerFetch: appFetch,
    origin: base,
    accessKey,
    keyHeader: ACCESS_KEY_HEADER,
    sleep,
    pollTimeoutMs: 30_000,
    pollIntervalMs: 500,
    client,
    email: `agent-owner-${randomBytes(4).toString("hex")}@tangebricks.test`,
    name: "Create Check Owner",
  });
  const steps: AgentAccessSteps = {
    template,
    signIn: { status: signed.signIn.status, mailFound: signed.mailFound },
    workspace: { status: 0 },
    key: { status: 0, minted: false, keyId: null },
    mcp: { connected: false, error: null, tool: null, status: null, id: null },
    rest: null,
    audit: null,
  };
  let key = "";
  let workspaceId: unknown;
  const judge = () => {
    const problems = agentAccessProblems(steps, [accessKey, key, signed.code]);
    if (problems.length > 0) throw new Error(`agent access (${template}):\n  ${problems.join("\n  ")}`);
  };
  if (steps.signIn.status === 200) {
    const workspace = await client.request("POST", "/api/workspaces", { name: `Agent access ${randomBytes(2).toString("hex")}` });
    steps.workspace.status = workspace.status;
    workspaceId = (workspace.json.workspace as { id?: unknown } | undefined)?.id;
    if (workspace.status === 201 && typeof workspaceId === "string") {
      const minted = await client.request("POST", "/api/api-keys", { name: "create-check agent", scopes: ["*"] }, { "x-workspace-id": workspaceId });
      const raw = minted.json.rawKey;
      key = typeof raw === "string" && raw.startsWith("sk_live_") ? raw : "";
      const keyId = (minted.json.key as { id?: unknown } | undefined)?.id;
      steps.key = { status: minted.status, minted: key !== "", keyId: typeof keyId === "string" ? keyId : null };
    }
  }
  if (steps.key.status !== 201 || !steps.key.minted) {
    judge();
    throw new Error(`agent access (${template}): no API key`);
  }

  // The outside agent: nothing but the key, over the app's own MCP server.
  // Story 4.18: the table `npm run add-entity` added: refused with no credential, then created by the agent.
  const anonymous = await appFetch(new Request(`${base}/api/${entity}`, { headers: { accept: "application/json" } }));
  if (anonymous.status !== 401) throw new Error(`agent access (${template}): GET /api/${entity} with no credential answered ${anonymous.status}, not 401`);
  const report = await secondAgentViaMcp({ origin: base, key, fetch: appFetch, clientName: "tangebricks-create-check-agent", entity });
  const created = report.detail.create;
  steps.mcp = {
    connected: report.detail.protocolVersion !== null || report.detail.toolCount > 0,
    error: report.outcome === "fail" ? report.evidence : null,
    tool: created?.tool ?? null,
    status: created?.status ?? null,
    id: created?.id ?? null,
  };
  if (created && created.status === 201 && created.id) {
    // The entity route itself holds the row: its collection, as the app's create tool named it (story 4.17: the entity
    // tools are derived from entities.json when the app starts, so they are not in mcp-tools.json), read with the key.
    const path = created.path;
    if (path) {
      const listed = await appFetch(new Request(`${base}${path}?limit=100`, { headers: { accept: "application/json", authorization: `Bearer ${key}` } }));
      const body = (await listed.json().catch(() => ({}))) as { items?: Array<{ id?: unknown }> };
      steps.rest = { path, status: listed.status, listed: (body.items ?? []).some((item) => item.id === created.id) };
    }
    const audit = await auditApiKey({ baseUrl: base, key, fetch: appFetch });
    steps.audit = audit.ok
      ? { ok: true, actor: audit.actor, calls: audit.calls.map((c) => ({ tool: c.tool, status: c.status, result: c.result })) }
      : { ok: false, status: audit.status, error: audit.error };
  }
  judge();
  // Story 15.11: the app's own typed client, as a server with the key (its workspace comes with it) and as the signed-in user.
  const callers = {
    "an API key": { baseUrl: base, apiKey: key },
    "a session cookie": {
      baseUrl: base,
      workspaceId,
      headers: { cookie: [...client.jar].map(([name, value]) => `${name}=${value}`).join("; "), origin: base },
    },
  };
  const called = await clientCallProblems(folder, entity, callers);
  if (called.length > 0) throw new Error(`typed client (${template}):\n  ${called.join("\n  ")}`);
  return (
    `the typed client created, changed, listed and deleted a row with an API key and with a session; agent access: signed in, a workspace and an API key minted (201); GET /api/${entity} with no credential 401; with only the key, ` +
    `${steps.mcp.tool} over /mcp ${steps.mcp.status}, GET ${steps.rest?.path} lists the row, and the key's own audit holds its mcp.tool_call row (actor apikey:<keyId>)`
  );
}

/**
 * `npm run dev` on a free port: GET /readyz must answer 200 and GET / the landing page; then the agent-access probe
 * (story 1.34). It is stopped at the end.
 */
async function devCheck(folder: string, env: NodeJS.ProcessEnv, template: string, entity: string): Promise<string> {
  // Story 1.34: a random access key opens the app's dev outbox (the sign-in code mails) to this check only. Never printed.
  const accessKey = randomBytes(32).toString("hex");
  const varsPath = join(folder, ".dev.vars");
  writeFileSync(varsPath, withDevVar(existsSync(varsPath) ? readFileSync(varsPath, "utf8") : "", "POC_ACCESS_KEY", accessKey));
  const hide = (text: string) => text.split(accessKey).join("[access key]");
  const port = await freePort();
  const args = ["run", "dev", "--", "--port", String(port), "--ip", "127.0.0.1"];
  console.log(`$ npm ${args.join(" ")}`);
  const child =
    process.platform === "win32"
      ? spawn(`npm ${args.join(" ")}`, { cwd: folder, env, shell: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("npm", args, { cwd: folder, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (c: Buffer) => (out += c.toString("utf8")));
  child.stderr!.on("data", (c: Buffer) => (out += c.toString("utf8")));
  const base = `http://127.0.0.1:${port}`;
  try {
    const ready = await waitFor200(`${base}/readyz`, {
      fetch: (url) => fetch(url, { signal: AbortSignal.timeout(10_000) }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs: 240_000,
      intervalMs: 2_000,
      alive: () => child.exitCode === null,
    });
    if (ready !== 200)
      throw new Error(
        `npm run dev: GET /readyz answered ${ready}, not 200${child.exitCode !== null ? ` (it exited ${child.exitCode})` : ""}:\n${hide(out.slice(-3000))}`,
      );
    const body = (await (await fetch(`${base}/readyz`)).json()) as { ok?: boolean };
    if (body.ok !== true) throw new Error(`npm run dev: /readyz is not ok: ${JSON.stringify(body)}`);
    // A preset with static assets (public/: reference-ai-saas) serves its landing page; one without has none.
    const hasLanding = existsSync(join(folder, "public", "index.html"));
    if (hasLanding) {
      const landing = await fetch(`${base}/`);
      const html = await landing.text();
      if (landing.status !== 200 || !/<html/i.test(html)) throw new Error(`npm run dev: GET / answered ${landing.status}, not the landing page`);
    }
    if (!out.includes("Migrations to be applied") && !out.includes("No migrations to apply") && !/applied|✅/i.test(out))
      throw new Error(`npm run dev did not apply the local migrations first:\n${hide(out.slice(-2000))}`);
    const screens = await accountPageProblems(base);
    if (screens.length > 0) throw new Error(`npm run dev: ${screens.join("; ")}:\n${hide(out.slice(-2000))}`);
    let agent: string;
    try {
      agent = await agentAccessCheck(folder, base, template, accessKey, entity);
    } catch (error) {
      throw new Error(`${hide((error as Error).message)}\nwrangler dev's output:\n${hide(out.slice(-3000))}`);
    }
    return `npm run dev: local migrations applied, GET /readyz 200${hasLanding ? " and GET / the landing page" : ""}, the account screens at /account/, on port ${port}; ${agent}`;
  } finally {
    await stopTree(child);
  }
}

export async function main(argv: string[]): Promise<number> {
  const keep = argv.includes("--keep");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-create-")));
  const passed: string[] = [];
  try {
    if (isInside(work, repoRoot) || isInside(repoRoot, work)) throw new Error(`${work} must be outside the repository (${repoRoot})`);
    // 0. The quick start's commands (story 4.7): each line is run below or accounted for, before anything is published.
    const commands = quickStartCommands(readFileSync(join(repoRoot, QUICK_START), "utf8"));
    fail(
      commands.filter((c) => c.kind === "unknown").map((c) => `${QUICK_START}:${c.line}: \`${c.text}\` is not run or accounted for by create:check`),
      `the commands of ${QUICK_START}`,
    );
    fail(
      startTxtProblems(readFileSync(join(repoRoot, START_TXT), "utf8"), readFileSync(join(repoRoot, QUICK_START), "utf8"), START_TXT, QUICK_START),
      `the commands of ${START_TXT}`,
    );
    // 1. The publish list, with @tangebricks/create, on a local registry.
    const { registry, packages } = await publishLocally(join(work, "registry-work"), repoRoot);
    try {
      const create = packages.find((p) => p.name === CREATE_PACKAGE);
      if (!create) throw new Error(`${CREATE_PACKAGE} is not on the publish list`);
      const tarball = readTarball(readFileSync(create.tarball));
      fail(createTarballProblems(tarball), "the create tarball");
      const published = Object.fromEntries(packages.map((p) => [p.name, p.version]));
      // Story 4.5: once release:prepare stamped the release-version packages, no created app may pin 0.0.0.
      const stamped = releaseVersionPackages(repoRoot).every((p) => p.version !== "0.0.0");
      const templates = JSON.parse(readFileSync(join(create.stage, "dist", "templates", "presets.json"), "utf8")) as TemplateList;
      fail(templateVersionProblems(templates, published), "the templates' versions");
      // The preset a bare `npm create` writes: createApp's own default.
      const defaultPreset = DEFAULT_PRESET;
      fail(
        quickStartProblems(
          commands,
          templates.presets.map((p) => p.name),
          defaultPreset,
          QUICK_START,
        ),
        `the commands of ${QUICK_START} against the offered presets`,
      );
      const cases = quickStartCases(commands, defaultPreset);
      const folders = quickStartFolders(cases);
      passed.push(
        `${CREATE_PACKAGE}@${create.version}: ${tarball.size} files, dist/ and the papers only; ${templates.presets.length} templates on the published versions`,
      );

      // 2. npm create, outside the repository, with the registry in the environment only, no terminal and no Cloudflare
      //    login (an empty home and wrangler config, no CLOUDFLARE_*), as on a CI runner.
      const home = join(work, "home");
      mkdirSync(home, { recursive: true });
      const env = withoutCloudflareLogin({ ...npmEnv(work, registryEnv(registry.url)), npm_config_yes: "true" }, home);
      const apps = join(work, "apps");
      mkdirSync(apps, { recursive: true });
      let firstInstalled: string | undefined;
      for (const [i, k] of cases.entries()) {
        const c = { dir: folders[i]!, preset: k.preset };
        const where = `${QUICK_START}:${k.line} (\`${k.text}\`, run as \`${QUICK_START_CREATE} ${[c.dir, ...k.rest].join(" ")}\`)`;
        const created = npmCreate(apps, [c.dir, ...k.rest], env);
        if (created.status !== 0) throw new Error(`${where} exited ${created.status}`);
        fail(stepsProblems(created.out), where);
        const folder = join(apps, c.dir);
        const preset = templates.presets.find((p) => p.name === c.preset)!;
        if (!k.install) {
          // --no-install: the files are written, nothing is installed, and the printed steps say to install first.
          const problems = createdAppProblems(folder, { name: c.dir, published, generatedSecrets: preset.generatedSecrets });
          if (existsSync(join(folder, "node_modules")) || existsSync(join(folder, "package-lock.json")))
            problems.push("--no-install, but node_modules/ or package-lock.json was written");
          if (!created.out.includes("npm install")) problems.push("--no-install, but the printed next steps do not name npm install");
          // The written app is the preset the line names: its package.json depends on exactly that preset's packages.
          const written = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
          const deps = Object.keys(written.dependencies ?? {}).filter((d) => d.startsWith("@tangebricks/"));
          const expected = Object.keys(preset.packages).filter((d) => d.startsWith("@tangebricks/"));
          if (deps.sort().join(",") !== expected.sort().join(","))
            problems.push(`--no-install: package.json's @tangebricks packages are not those of preset ${c.preset}`);
          fail(problems, `the app ${where} wrote`);
          passed.push(`${QUICK_START}:${k.line} ${c.dir} (${c.preset}, --no-install): written, nothing installed`);
          continue;
        }
        if (!existsSync(join(folder, "node_modules")) || !existsSync(join(folder, "package-lock.json"))) throw new Error(`${where} did not run npm install`);
        firstInstalled ??= c.dir;
        const direct = Object.keys(preset.packages);
        fail(createdAppProblems(folder, { name: c.dir, published, generatedSecrets: preset.generatedSecrets }), `the app ${where} wrote`);
        // Story 4.5: the app pins the SDK and every first-party peer itself (not at 0.0.0 once stamped), and npm installed
        // exactly one copy of each (installProblems fails a missing one or a second copy).
        const pins = firstPartyPinProblems(folder, stamped);
        fail(pins.problems, `the first-party pins (${c.dir})`);
        fail(
          registryInstallProblems(
            folder,
            repoRoot,
            packages.map((p) => p.name),
            [...new Set([...direct, ...pins.required])],
          ),
          `the install (${c.dir})`,
        );
        fail(registryLeaks(folder, registry.url), `the registry address is only for installing (${c.dir})`);
        // Story 4.18: a table added with one command, before the app is type-checked, built and started.
        fail(
          addEntityProblems(folder, (args) => {
            const ran = runNpm("npm", ["run", "add-entity", "--", ...args], folder, "pipe", env);
            return { status: ran.error ? null : ran.status, output: `${ran.output ?? ""}${ran.error?.message ?? ""}` };
          }),
          `npm run add-entity (${c.dir})`,
        );
        fail(
          typedClientProblems(folder, ADDED_TABLE, () => {
            const ran = runNpm("npm", ["run", "typecheck"], folder, "pipe", env);
            return { status: ran.error ? null : ran.status, output: `${ran.output ?? ""}${ran.error?.message ?? ""}` };
          }),
          `the typed client (${c.dir})`,
        );
        run("npm", ["run", "typecheck"], folder, env);
        run("npm", ["run", "build", "--", "--metafile", "dist/meta.json"], folder, env);
        // Story 4.30: each env dry-runs with every binding the top level declares, still with no Cloudflare login.
        for (const appEnv of APP_ENVS) {
          console.log(`$ npx wrangler deploy --dry-run --env ${appEnv}`);
          const dry = runNpm("npx", ["wrangler", "deploy", "--dry-run", "--env", appEnv], folder, "pipe", env);
          const output = `${dry.output ?? ""}${dry.error?.message ?? ""}`;
          fail(envDryRunProblems(appEnv, { status: dry.error ? null : dry.status, output }, readAppWrangler(folder)), `the ${appEnv} env (${c.dir})`);
        }
        // Story 4.26: the app's own tests (the example: /readyz, then sign-in, a key, a 401 and a create-and-list), with no
        // Cloudflare login, as the deploy workflow runs them after Build.
        console.log("$ npm test");
        const tested = runNpm("npm", ["test"], folder, "pipe", env);
        console.log((tested.output ?? "").trim());
        fail(
          appTestProblems({ status: tested.error ? null : tested.status, output: `${tested.output ?? ""}${tested.error?.message ?? ""}` }, EXAMPLE_TESTS),
          `npm test (${c.dir})`,
        );
        const meta = JSON.parse(readFileSync(join(folder, "dist", "meta.json"), "utf8")) as { inputs?: Record<string, unknown> };
        const imported = new Set(appImports(folder));
        fail(
          metafileProblems(
            meta,
            folder,
            repoRoot,
            direct.filter((d) => imported.has(d)),
          ),
          `the build (${c.dir})`,
        );
        // Story 15.12: the account screens, with the packed command. `npm run dev` below builds and serves them.
        fail(
          accountScreenProblems(folder, (command, args) => {
            console.log(`$ ${command} ${args.join(" ")}`);
            const ran = runNpm(command, args, folder, "pipe", env);
            return { status: ran.error ? null : ran.status, output: `${ran.output ?? ""}${ran.error?.message ?? ""}` };
          }),
          `the account screens (${c.dir})`,
        );
        const dev = await devCheck(folder, env, c.preset, ADDED_TABLE);
        passed.push(
          `${QUICK_START}:${k.line} ${c.dir} (${c.preset}): written and installed by npm create, ${direct.length} @tangebricks packages from the registry, type-checked, built, staging and production dry-run with every binding, npm test passed; ${dev}`,
        );
      }

      // 3. A folder that is not empty is refused, and nothing in it changes.
      if (!firstInstalled) throw new Error(`${QUICK_START} has no npm create line that installs`);
      const before = readFileSync(join(apps, firstInstalled, "package.json"), "utf8");
      const again = npmCreate(apps, [firstInstalled], env);
      if (again.status !== 1 || !again.out.includes("is not empty")) throw new Error(`npm create into a non-empty folder exited ${again.status}`);
      if (readFileSync(join(apps, firstInstalled, "package.json"), "utf8") !== before) throw new Error("npm create changed a non-empty folder");
      passed.push("npm create into a non-empty folder: exit 1, nothing written");
      const manual = commands.filter((c) => c.kind === "deploy" || c.kind === "account");
      if (manual.length > 0)
        passed.push(
          `not run here (a Cloudflare account and a person): ${manual.map((c) => `${QUICK_START}:${c.line} \`${c.text}\``).join(", ")}; scripts/create-live.ts proves npm run deploy live`,
        );
    } finally {
      await registry.stop();
    }
    console.log(`create check PASS (local registry, outside the repository, nothing deployed):\n  ${passed.join("\n  ")}`);
    return 0;
  } catch (error) {
    console.error(`create check failed: ${(error as Error).message}`);
    return 1;
  } finally {
    // npm's throwaway caches go even with --keep: only the apps are worth keeping.
    for (const cache of [join(work, NPM_CACHE_DIR), join(work, "registry-work", NPM_CACHE_DIR)]) rmSync(cache, { recursive: true, force: true });
    if (keep) console.log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
