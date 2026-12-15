// Story 6.6, --eject-check: the live drill of the escape hatch. An app that runs on Tangebricks is ejected and takes
// over its own data, on the owner's test account:
//
//   1. The reference app is deployed to preview through Studio (llm-gateway with dailyCallCap 0, checked in the deployed
//      build: no model call can happen). A user signs up and creates a workspace: the data before.
//   2. The project is exported from Studio and ejected (`tangebricks eject`'s own code) to a folder outside the repository;
//      its migrations must be byte for byte the ones the preview deploy ran. `npm ci` installs it.
//   3. wrangler.jsonc is pointed at the preview's own D1 database (its id and name) and given a Worker name of this run
//      (px-tangebricks-test-<suffix>-ejected). Wrangler first lists every migration as pending (the gap the hand-over
//      closes); the folder's hand-over check fails; `npm run adopt-database -- --remote` records the migrations that ran;
//      a second run writes nothing; the check passes; wrangler lists nothing pending.
//   4. The ejected Worker is deployed with the folder's own wrangler (`wrangler deploy --secrets-file`, with a generated
//      value for each secret the app requires), on the same D1.
//   5. On the ejected Worker: /readyz answers 200, the landing page is served, the earlier user signs in and their
//      workspace is listed, a new user signs up and creates a workspace, and Studio's preview Worker sees that new
//      workspace too (one database). `wrangler d1 migrations list` and `apply` find nothing to apply; nothing ran twice.
//   6. The caller tears everything down from the ledger (the ejected Worker included: the guard ledgers it).
//
// Every wrangler request goes through a local proxy into the run's guard (scripts/lib/wrangler-proxy.ts): wrangler can
// write only this run's own resources, and never holds the API token. No model call, no payment, no R2; one D1 database.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Catalog } from "../../packages/assembler/src/index.ts";
import { ADOPT_SCRIPT, planEject, runNpm, writeEject, writeLockfile } from "../../packages/cli/src/index.ts";
import { blueprintFromInput } from "../../packages/cli/src/bin.ts";
import { buildImportOps } from "../../packages/blueprint/src/index.ts";
import { instantiateStarterTemplateForProject } from "../../apps/studio-api/src/templates.ts";
import type { CallLine, StudioCall } from "./live-studio.ts";
import type { CookieClient, EnvironmentBuild } from "./upgrade-drill-run.ts";
import { failedAnswer } from "./upgrade-drill-run.ts";
import { startWranglerProxy } from "./wrangler-proxy.ts";
import { KEY_HEADER } from "../../packages/deploy/src/worker/gate.ts";
import { signInByEmailCode } from "./auth-profile-drill.ts";

/** How the drill reaches Cloudflare and what it ejects with, as recorded in its evidence. */
export const EJECT_DRILL_MECHANISM =
  "The reference app deployed to preview through Studio; the project exported from Studio and ejected with tangebricks eject's own code to a folder outside the repository, installed with npm ci; the folder's own wrangler and hand-over script run against the preview's D1 through a local proxy into the run's guard (wrangler holds a one-run proxy token, never the API token); the ejected Worker deployed with wrangler under this run's prefix.";

/** The ejected Worker's name: this run's prefix plus this. */
const EJECTED_WORKER_SUFFIX = "ejected";
/** The deployed app's environment as the ejected Worker sees it (PX_ENVIRONMENT). */
const EJECTED_ENVIRONMENT = "preview";

export interface ToolRun {
  status: number | null;
  out: string;
}

/** How the drill runs the ejected folder's own tools. The live run spawns them; the offline test stands in for them. */
export interface EjectDrillTools {
  /** An empty folder outside the repository; the app is ejected under it. The caller removes it afterwards. */
  workDir: string;
  /** Writes package-lock.json and installs with npm ci; a string is the problem. */
  install(folder: string): Promise<string | undefined>;
  /** Runs the folder's wrangler, or its hand-over script (`adopt`: node scripts/adopt-database.mjs), with this environment. */
  run(folder: string, tool: "wrangler" | "adopt", args: string[], env: Record<string, string>): Promise<ToolRun>;
}

export interface EjectDrillParams {
  call: StudioCall;
  session: string;
  orgId: string;
  project: string;
  /** This run's own prefix (px-<project>-): the ejected Worker's name starts with it. */
  ownPrefix: string;
  accountId: string;
  /** The real API token: only the proxy holds it. */
  token: string;
  /** The run's guard around the way to Cloudflare. */
  guardedFetch: (request: Request) => Promise<Response>;
  steps: Record<string, unknown>;
  secrets: Record<string, string>;
  say: (line: string) => void;
  must: (what: string, ok: boolean, detail: unknown) => void;
  setPhase: (phase: string) => void;
  calls: CallLine[];
  workerFetch: (request: Request) => Promise<Response>;
  createCookieClient: (workerFetch: (request: Request) => Promise<Response>, origin: string) => CookieClient;
  randomHex: (bytes: number) => string;
  sleep: (ms: number) => Promise<void>;
  pollTimeoutMs: number;
  pollIntervalMs: number;
  readGeneratedSecret: () => Promise<string | null>;
  readEnvBuild: (envName: string) => Promise<EnvironmentBuild | null>;
  /**
   * Story 6.17: the preview's access key. The reference app runs core-auth's "free" auth profile, so users sign up and in
   * by emailed code; every code (asked for on either Worker) lands in the one shared database's outbox, read through the
   * preview Worker with this key. The users' clients never send it.
   */
  previewAccessKey: string;
  /** The preview's D1 database (this run's own), found by name through the guard. */
  previewDatabase: () => Promise<{ uuid: string; name: string }>;
  /** Read-only SELECTs on the preview database, through the guard. */
  queryPreviewDatabase: (statements: Array<{ sql: string; params?: unknown[] }>) => Promise<Array<{ results: Array<Record<string, unknown>> }>>;
  /** The llm-gateway caps the template is deployed with (dailyCallCap 0: no model call can happen). */
  llmCapsOps: Array<Record<string, unknown>>;
  llmCapsFromEntry: (entry: string) => { dailyCallCap: number } | null;
  repoRoot: string;
  catalog: Catalog;
  tools: EjectDrillTools;
}

/**
 * The only variables of this process's environment the drill's child processes (npm, wrangler, the hand-over) get:
 * enough to find programs, a home and temporary folders. Nothing else from the env file reaches them; the drill adds the
 * proxy's settings itself. Matched without case (Windows spells PATH as Path).
 */
export const CHILD_ENV_ALLOWLIST = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"] as const;

/** The allowlisted variables of an environment, under the names it spells them with. */
export function childEnv(parentEnv: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = new Set(CHILD_ENV_ALLOWLIST.map((name) => name.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parentEnv)) if (value !== undefined && allowed.has(name.toLowerCase())) out[name] = value;
  return out;
}

/**
 * The live tools: npm writes the lockfile and installs (as `pnpm eject:check` does); wrangler and the hand-over script run
 * as child processes of node, without a shell. Every child gets only the allowlisted variables (CHILD_ENV_ALLOWLIST: the
 * API token and the rest of the env file never reach them), and wrangler and the hand-over get the proxy's settings
 * added. They run asynchronously: the proxy they talk to lives in this process.
 */
export function nodeEjectTools(workDir: string, parentEnv: NodeJS.ProcessEnv = process.env): EjectDrillTools {
  const base = childEnv(parentEnv);
  return {
    workDir,
    async install(folder) {
      const env = { ...base, CI: "1" };
      const lockProblem = writeLockfile(folder, "inherit", env);
      if (lockProblem) return lockProblem;
      // As the ejected deploy workflow installs: no install scripts.
      const ci = runNpm("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], folder, "inherit", env);
      return ci.error || ci.status !== 0 ? `npm ci ${ci.error ? `could not run (${ci.error.message})` : `exited ${ci.status}`}` : undefined;
    },
    run(folder, tool, args, env) {
      const entry = tool === "wrangler" ? join(folder, "node_modules", "wrangler", "bin", "wrangler.js") : join(folder, ADOPT_SCRIPT);
      return new Promise((resolveRun) => {
        const child = spawn(process.execPath, [entry, ...args], { cwd: folder, env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.on("error", (error) => resolveRun({ status: null, out: `${out}\n${error.message}` }));
        child.on("close", (status) => resolveRun({ status, out }));
      });
    },
  };
}

/** The secrets a folder's .dev.vars.example marks as required and generated (`# <brick>: required; generate one ...`). */
export function requiredSecrets(devVarsExample: string): { generated: string[]; missing: string[] } {
  const generated: string[] = [];
  const missing: string[] = [];
  const lines = devVarsExample.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Z][A-Z0-9_]*)=$/.exec(lines[i]!);
    if (!m) continue;
    const note = lines[i - 1] ?? "";
    if (/:\s*required; generate one/.test(note)) generated.push(m[1]!);
    else if (/:\s*required\s*$/.test(note)) missing.push(m[1]!);
  }
  return { generated, missing };
}

/** The ejected wrangler.jsonc pointed at an existing database and given this run's Worker name and vars. */
export function pointWranglerConfig(text: string, target: { worker: string; databaseName: string; databaseId: string; vars: Record<string, string> }): string {
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown> & { d1_databases?: Array<Record<string, unknown>> };
  const db = config.d1_databases?.[0];
  if (!db) throw new Error("wrangler.jsonc declares no D1 database");
  db.database_name = target.databaseName;
  db.database_id = target.databaseId;
  config.name = target.worker;
  config.vars = { ...(config.vars as Record<string, string> | undefined), ...target.vars };
  return `// Pointed at the database of the app deployed with Tangebricks (the eject drill).\n${JSON.stringify(config, null, 2)}\n`;
}

const noneToApply = (out: string) => out.includes("No migrations to apply");

export async function runEjectDrill(p: EjectDrillParams): Promise<void> {
  const { call, session, orgId, project, must, say } = p;
  const drill: Record<string, unknown> = { ran: true, mechanism: EJECT_DRILL_MECHANISM };
  p.steps.eject = drill;
  const writesIn = (phase: string) => p.calls.filter((c) => c.phase === phase && c.write).length;
  const waitFor = async (origin: string, path: string) => {
    let status = 0;
    for (const started = Date.now(); Date.now() - started < p.pollTimeoutMs; await p.sleep(p.pollIntervalMs)) {
      status = await p
        .workerFetch(new Request(`${origin}${path}`, { redirect: "manual" }))
        .then((r) => r.status)
        .catch(() => 0);
      if (status === 200) break;
    }
    return status;
  };
  const keepCookies = (client: CookieClient, label: string) => {
    for (const [name, value] of client.jar) p.secrets[`eject_cookie_${label}_${name}`] = value;
  };

  // ---- 1. the reference app on preview (generation off), and the data before
  p.setPhase("blueprint");
  const template = instantiateStarterTemplateForProject("reference-ai-saas", project);
  must("the reference-ai-saas template exists", template !== null, {});
  const opsRes = await call(
    "POST",
    `/api/projects/${project}/ops`,
    { summary: "Live eject drill (story 6.6)", ops: [...buildImportOps(template!.state, undefined, "reference"), ...p.llmCapsOps] },
    session,
    orgId,
  );
  must("applying the reference-ai-saas template", opsRes.status === 200, opsRes);

  p.setPhase("deploy-preview");
  const dep = await call("POST", `/api/projects/${project}/environments/preview/deploy`, {}, session, orgId);
  const generated = await p.readGeneratedSecret();
  if (generated) p.secrets.generatedBetterAuthSecret = generated;
  must("deploying the reference app to preview", dep.status === 200 && dep.body.ok === true, dep);
  const previewUrl = String((dep.body.deployment as { url?: string } | undefined)?.url ?? "");
  must("the preview deploy gave a workers.dev address", /^https:\/\/[^/]+\.workers\.dev/.test(previewUrl), { url: previewUrl });
  const previewOrigin = new URL(previewUrl).origin;
  const build = await p.readEnvBuild("preview");
  const caps = p.llmCapsFromEntry(build?.files["src/index.ts"] ?? "");
  must("the deployed build runs llm-gateway with dailyCallCap 0 (no model call can happen)", caps?.dailyCallCap === 0, { caps });
  must("preview /healthz", (await waitFor(previewOrigin, "/healthz")) === 200, {});

  p.setPhase("data-before");
  const email = `eject-${p.randomHex(4)}@tangebricks.test`;
  /** Story 6.17: a sign-up or sign-in by emailed code on either Worker; the code is read from the shared outbox via preview. */
  let codes = 0;
  const byCode = async (client: CookieClient, address: string, name?: string) => {
    const done = await signInByEmailCode({
      workerFetch: p.workerFetch,
      origin: previewOrigin,
      accessKey: p.previewAccessKey,
      keyHeader: KEY_HEADER,
      sleep: p.sleep,
      pollTimeoutMs: p.pollTimeoutMs,
      pollIntervalMs: p.pollIntervalMs,
      client,
      email: address,
      ...(name ? { name } : {}),
    });
    if (done.code) p.secrets[`ejectCode_${codes++}`] = done.code;
    return done.signIn;
  };
  const owner = p.createCookieClient(p.workerFetch, previewOrigin);
  const signUp = await byCode(owner, email, "Eject Drill User");
  if (typeof signUp.json.token === "string" && signUp.json.token) p.secrets.ejectSignUpToken = signUp.json.token;
  must("signing up on the Tangebricks deploy", signUp.status === 200, failedAnswer(signUp));
  const before = `Before eject ${p.randomHex(2)}`;
  const created = await owner.request("POST", "/api/workspaces", { name: before });
  keepCookies(owner, "before");
  must("creating a workspace on the Tangebricks deploy (the data before)", created.status === 201, failedAnswer(created));
  drill.before = { signUp: signUp.status, workspace: created.status };
  say(`1e. the reference app on preview; a user and a workspace written there (generation off: dailyCallCap 0)`);

  // ---- 2. export from Studio, eject, install
  p.setPhase("eject");
  const exported = await call("GET", `/api/projects/${project}/export`, undefined, session, orgId);
  must("exporting the project from Studio", exported.status === 200 && typeof exported.body.exportedRevision === "object", { status: exported.status });
  const plan = planEject({
    blueprint: blueprintFromInput(exported.body),
    catalog: p.catalog,
    repoRoot: p.repoRoot,
    date: new Date().toISOString().slice(0, 10),
    // Story 4.3: the drill installs with npm ci from public packages only; the Tangebricks packages are vendored.
    mode: "vendor",
  });
  must("ejecting the exported project", plan.ok, plan.ok ? {} : { errors: plan.errors });
  if (!plan.ok) return;
  const deployedMigrations = Object.entries(build?.files ?? {}).filter(([path]) => /^migrations\/[^/]+\.sql$/.test(path));
  const sameMigrations =
    deployedMigrations.length > 0 &&
    deployedMigrations.length === Object.keys(plan.files).filter((path) => /^migrations\/[^/]+\.sql$/.test(path)).length &&
    deployedMigrations.every(([path, sql]) => plan.files[path] === sql);
  must("the ejected migrations are byte for byte the ones the preview deploy ran", sameMigrations, { deployed: deployedMigrations.map(([path]) => path) });
  const ejectedCaps = p.llmCapsFromEntry(plan.files["src/index.ts"] ?? "");
  must("the ejected app runs llm-gateway with dailyCallCap 0", ejectedCaps?.dailyCallCap === 0, { caps: ejectedCaps });
  const folder = join(p.tools.workDir, "app");
  p.secrets.ejectWorkDir = p.tools.workDir;
  const written = writeEject(folder, plan.files, { repoRoot: p.repoRoot });
  must("writing the ejected folder (its self-check passes)", written.length === 0, { problems: written });
  const installProblem = await p.tools.install(folder);
  must("installing the ejected app (npm ci)", installProblem === undefined, { problem: installProblem });
  drill.ejected = { files: Object.keys(plan.files).length, vendored: plan.vendored.length, migrations: deployedMigrations.length, sameMigrations };
  say(
    `2e. exported from Studio and ejected: ${Object.keys(plan.files).length} files, ${deployedMigrations.length} migrations byte for byte as deployed; installed`,
  );

  // ---- 3. point the folder at the same D1, and hand the migrations over
  p.setPhase("hand-over");
  const database = await p.previewDatabase();
  const worker = `${p.ownPrefix}${EJECTED_WORKER_SUFFIX}`;
  const ejectedOrigin = `https://${worker}.${new URL(previewOrigin).hostname.split(".").slice(1).join(".")}`;
  writeFileSync(
    join(folder, "wrangler.jsonc"),
    pointWranglerConfig(readFileSync(join(folder, "wrangler.jsonc"), "utf8"), {
      worker,
      databaseName: database.name,
      databaseId: database.uuid,
      vars: { PX_APP_BASE_URL: ejectedOrigin, PX_ENVIRONMENT: EJECTED_ENVIRONMENT },
    }),
  );
  const proxy = await startWranglerProxy({ guardedFetch: p.guardedFetch, token: p.token });
  p.secrets.wranglerProxyToken = proxy.proxyToken;
  const env = {
    CLOUDFLARE_API_BASE_URL: proxy.baseUrl,
    CLOUDFLARE_API_TOKEN: proxy.proxyToken,
    CLOUDFLARE_ACCOUNT_ID: p.accountId,
    WRANGLER_SEND_METRICS: "false",
    CI: "1",
  };
  const secretsFile = join(p.tools.workDir, "worker-secrets.json");
  try {
    const wrangler = (args: string[]) => p.tools.run(folder, "wrangler", args, env);
    const adopt = (args: string[]) => p.tools.run(folder, "adopt", args, env);
    const migrationCount = deployedMigrations.length;
    const pipelineRows = async () =>
      Number((await p.queryPreviewDatabase([{ sql: "SELECT COUNT(*) AS n FROM _projectx_migrations" }]))[0]?.results[0]?.n ?? -1);
    const pipelineBefore = await pipelineRows();
    must("the preview database recorded every migration it ran (_projectx_migrations)", pipelineBefore === migrationCount, { pipelineBefore, migrationCount });

    const listedBefore = await wrangler(["d1", "migrations", "list", database.name, "--remote"]);
    must("before the hand-over, wrangler lists the migrations as pending", listedBefore.status === 0 && !noneToApply(listedBefore.out), {
      status: listedBefore.status,
      out: listedBefore.out.slice(-800),
    });
    const due = await adopt(["--remote", "--check"]);
    must("before the hand-over, the folder's check says it is due", due.status === 1 && due.out.includes("hand-over is due"), {
      status: due.status,
      out: due.out.slice(-800),
    });
    const first = await adopt(["--remote"]);
    must("the hand-over records the migrations that ran", first.status === 0 && first.out.includes(`handed over ${migrationCount} migration(s)`), {
      status: first.status,
      out: first.out.slice(-1200),
    });
    const second = await adopt(["--remote"]);
    must("a second hand-over writes nothing", second.status === 0 && second.out.includes("nothing to write"), {
      status: second.status,
      out: second.out.slice(-800),
    });
    const check = await adopt(["--remote", "--check"]);
    must("after the hand-over, the folder's check passes", check.status === 0, { status: check.status, out: check.out.slice(-800) });
    const listedAfter = await wrangler(["d1", "migrations", "list", database.name, "--remote"]);
    must("after the hand-over, wrangler lists nothing pending", listedAfter.status === 0 && noneToApply(listedAfter.out), {
      status: listedAfter.status,
      out: listedAfter.out.slice(-800),
    });
    const recorded = ((await p.queryPreviewDatabase([{ sql: "SELECT name FROM d1_migrations ORDER BY id" }]))[0]?.results ?? []).map((r) => String(r.name));
    const files = deployedMigrations.map(([path]) => path.slice("migrations/".length)).sort();
    must("wrangler's table lists exactly the migration files", recorded.join(",") === files.join(","), { recorded: recorded.length, files: files.length });
    drill.handOver = {
      pendingBefore: !noneToApply(listedBefore.out),
      checkBefore: due.status,
      recorded: recorded.length,
      secondRunWrites: second.out.includes("nothing to write") ? 0 : null,
      checkAfter: check.status,
      pendingAfter: !noneToApply(listedAfter.out),
    };
    say(`3e. hand-over: ${recorded.length} migrations recorded for wrangler; a second run wrote nothing; wrangler lists nothing pending`);

    // ---- 4. deploy the ejected Worker with wrangler, on the same D1
    p.setPhase("deploy-ejected");
    const devVars = readFileSync(join(folder, ".dev.vars.example"), "utf8");
    const needed = requiredSecrets(devVars);
    must("every secret the app requires can be generated", needed.missing.length === 0 && needed.generated.length > 0, needed);
    const values = Object.fromEntries(needed.generated.map((name) => [name, randomBytes(32).toString("hex")]));
    for (const [name, value] of Object.entries(values)) p.secrets[`ejected_${name}`] = value;
    writeFileSync(secretsFile, JSON.stringify(values));
    const deployed = await wrangler(["deploy", "--secrets-file", secretsFile]);
    rmSync(secretsFile, { force: true });
    must("deploying the ejected Worker with wrangler", deployed.status === 0, { status: deployed.status, out: deployed.out.slice(-1500) });
    const health = await waitFor(ejectedOrigin, "/healthz");
    must("the ejected Worker's /healthz", health === 200, { health });
    drill.deploy = { worker: "<prefix>ejected", secretsGenerated: needed.generated, healthz: health, writes: writesIn("deploy-ejected") };
    say(`4e. the ejected Worker deployed with wrangler on the same D1 (${needed.generated.length} generated secret(s))`);

    // ---- 5. the reference checks on the ejected Worker
    p.setPhase("checks-ejected");
    let readyStatus = 0;
    let readyBody: Record<string, unknown> = {};
    for (const started = Date.now(); Date.now() - started < p.pollTimeoutMs; await p.sleep(p.pollIntervalMs)) {
      const res = await p.workerFetch(new Request(`${ejectedOrigin}/readyz`)).catch(() => null);
      readyStatus = res?.status ?? 0;
      readyBody = res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
      if (readyStatus === 200) break;
    }
    must("the ejected Worker's /readyz answers 200 on the handed-over database", readyStatus === 200 && readyBody.ok === true, { readyStatus, readyBody });
    const visitor = p.createCookieClient(p.workerFetch, ejectedOrigin);
    const landing = await visitor.request("GET", "/");
    must("the ejected Worker serves the landing page", landing.status === 200 && /<html/i.test(landing.text), failedAnswer(landing));
    const earlier = p.createCookieClient(p.workerFetch, ejectedOrigin);
    const signIn = await byCode(earlier, email);
    if (typeof signIn.json.token === "string" && signIn.json.token) p.secrets.ejectSignInToken = signIn.json.token;
    must("the earlier user signs in on the ejected Worker", signIn.status === 200, failedAnswer(signIn));
    const listed = await earlier.request("GET", "/api/workspaces");
    keepCookies(earlier, "earlier");
    const names = ((listed.json.workspaces as Array<{ name?: string }> | undefined) ?? []).map((w) => String(w.name));
    must("their workspace is listed on the ejected Worker", listed.status === 200 && names.includes(before), { status: listed.status, listed: names.length });
    const newEmail = `eject-new-${p.randomHex(4)}@tangebricks.test`;
    const newcomer = p.createCookieClient(p.workerFetch, ejectedOrigin);
    const newSignUp = await byCode(newcomer, newEmail, "Ejected App User");
    if (typeof newSignUp.json.token === "string" && newSignUp.json.token) p.secrets.ejectNewSignUpToken = newSignUp.json.token;
    must("a new user signs up on the ejected Worker", newSignUp.status === 200, failedAnswer(newSignUp));
    const after = `After eject ${p.randomHex(2)}`;
    const createdAfter = await newcomer.request("POST", "/api/workspaces", { name: after });
    keepCookies(newcomer, "newcomer");
    must("the new user creates a workspace on the ejected Worker", createdAfter.status === 201, failedAnswer(createdAfter));
    // One database: the Tangebricks deploy sees what the ejected Worker wrote.
    const across = p.createCookieClient(p.workerFetch, previewOrigin);
    const acrossSignIn = await byCode(across, newEmail);
    if (typeof acrossSignIn.json.token === "string" && acrossSignIn.json.token) p.secrets.ejectAcrossToken = acrossSignIn.json.token;
    const acrossListed = await across.request("GET", "/api/workspaces");
    keepCookies(across, "across");
    const acrossNames = ((acrossListed.json.workspaces as Array<{ name?: string }> | undefined) ?? []).map((w) => String(w.name));
    must(
      "the Tangebricks deploy sees the user and workspace the ejected Worker wrote (one database)",
      acrossSignIn.status === 200 && acrossNames.includes(after),
      {
        signIn: acrossSignIn.status,
        listed: acrossNames.length,
      },
    );
    const listedFinal = await wrangler(["d1", "migrations", "list", database.name, "--remote"]);
    const applied = await wrangler(["d1", "migrations", "apply", database.name, "--remote"]);
    must(
      "wrangler finds nothing to apply after the ejected deploy (list and apply)",
      listedFinal.status === 0 && noneToApply(listedFinal.out) && applied.status === 0 && noneToApply(applied.out),
      {
        list: listedFinal.out.slice(-600),
        apply: applied.out.slice(-600),
      },
    );
    const pipelineAfter = await pipelineRows();
    const recordedAfter = Number((await p.queryPreviewDatabase([{ sql: "SELECT COUNT(*) AS n FROM d1_migrations" }]))[0]?.results[0]?.n ?? -1);
    must("no migration ran twice (both tables still list each migration once)", pipelineAfter === migrationCount && recordedAfter === migrationCount, {
      pipelineAfter,
      recordedAfter,
      migrationCount,
    });
    drill.checks = {
      readyz: readyStatus,
      landing: landing.status,
      earlierSignIn: signIn.status,
      earlierWorkspaceListed: names.includes(before),
      newSignUp: newSignUp.status,
      newWorkspace: createdAfter.status,
      seenByTangebricksDeploy: acrossNames.includes(after),
      pendingAfterDeploy: !noneToApply(listedFinal.out),
      appliedAgain: !noneToApply(applied.out),
      migrationRows: { pipeline: pipelineAfter, wrangler: recordedAfter },
    };
    drill.proxy = { forwarded: proxy.forwarded(), refusals: proxy.refusals.length };
    must("the guard refused no wrangler request", proxy.refusals.length === 0, { refusals: proxy.refusals });
    say(
      `5e. ejected Worker: /readyz 200, landing page, the earlier user signs in and sees their workspace, a new sign-up works and the Tangebricks deploy sees it; nothing pending, nothing ran twice`,
    );
  } finally {
    if (existsSync(secretsFile)) rmSync(secretsFile, { force: true });
    await proxy.close();
  }
}
