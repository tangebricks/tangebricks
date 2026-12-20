// Story 4.4: what `pnpm create:check` (scripts/create-check.ts) checks, as plain functions the offline tests call.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tarballProblems } from "./registry-tracer.ts";

/** The package whose `npm create @tangebricks` this story publishes. */
export const CREATE_PACKAGE = "@tangebricks/create";

/** The only top-level entries the create tarball may have: its built code and templates, and the package's papers. */
const CREATE_TARBALL_ENTRIES = new Set(["package.json", "README.md", "LICENSE", "NOTICE", "CHANGELOG.md"]);

/** Problems with the create tarball: tarballProblems, plus anything outside dist/ that is not one of the package's papers. */
export function createTarballProblems(files: Map<string, Buffer>): string[] {
  const problems = tarballProblems(CREATE_PACKAGE, files);
  for (const path of files.keys())
    if (!path.startsWith("dist/") && !CREATE_TARBALL_ENTRIES.has(path))
      problems.push(`${CREATE_PACKAGE}: ${path} must not be in the tarball (only dist/ and the papers)`);
  if (!files.has("dist/templates/presets.json"))
    problems.push(`${CREATE_PACKAGE}: the tarball has no dist/templates/presets.json (the templates were not built)`);
  for (const path of ["CHANGELOG.md", "dist/bin.js", "dist/index.js"]) if (!files.has(path)) problems.push(`${CREATE_PACKAGE}: the tarball has no ${path}`);
  return problems;
}

export interface TemplateList {
  presets: Array<{ name: string; packages: Record<string, string>; generatedSecrets: string[] }>;
}

/** Every @tangebricks package a template depends on must be published, at the version published. */
export function templateVersionProblems(templates: TemplateList, published: Record<string, string>): string[] {
  const problems: string[] = [];
  if (templates.presets.length === 0) problems.push("the create package offers no template");
  for (const preset of templates.presets)
    for (const [name, version] of Object.entries(preset.packages)) {
      if (!(name in published)) problems.push(`${preset.name}: ${name} is not on the publish list`);
      else if (published[name] !== version) problems.push(`${preset.name}: ${name}@${version}, but ${published[name]} is published`);
    }
  return problems;
}

/** Problems with the output of `npm create`: the next steps must name `npm run dev` and `npm run deploy`. */
export function stepsProblems(output: string): string[] {
  return ["npm run dev", "npm run deploy"].filter((step) => !output.includes(step)).map((step) => `the printed next steps do not name ${step}`);
}

/**
 * Problems with an app `npm create` wrote: named after its folder (the Worker and its D1 database), depending on the
 * published @tangebricks/* versions (no file: or vendor/), `npm run dev` and `npm run deploy` wired, a random value in
 * .dev.vars for each generated secret, .gitignore covering .dev.vars, and (story 4.25) an AGENTS.md naming only npm
 * scripts the app has, with a CLAUDE.md that imports it.
 */
export function createdAppProblems(folder: string, expected: { name: string; published: Record<string, string>; generatedSecrets: string[] }): string[] {
  const problems: string[] = [];
  const read = (path: string) => (existsSync(join(folder, path)) ? readFileSync(join(folder, path), "utf8") : undefined);
  if (existsSync(join(folder, "vendor"))) problems.push("the app has a vendor/ folder");
  if (existsSync(join(folder, ".tangebricks-eject.json"))) problems.push("the app has eject's marker file");
  const pkg = JSON.parse(read("package.json") ?? "{}") as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string> };
  if (pkg.name !== expected.name) problems.push(`package.json is named ${String(pkg.name)}, not ${expected.name}`);
  if (!/^wrangler d1 migrations apply \S+ --local && wrangler dev --local$/.test(pkg.scripts?.dev ?? "")) problems.push(`npm run dev is "${pkg.scripts?.dev}"`);
  if (pkg.scripts?.deploy !== "node scripts/deploy.mjs" || !read("scripts/deploy.mjs"))
    problems.push(`npm run deploy is "${pkg.scripts?.deploy}" or scripts/deploy.mjs is missing`);
  const first = Object.entries(pkg.dependencies ?? {}).filter(([name]) => name.startsWith("@tangebricks/"));
  if (first.length === 0) problems.push("package.json depends on no @tangebricks package");
  for (const [name, version] of first)
    if (expected.published[name] !== version)
      problems.push(`package.json: ${name}@${version}, not the published ${expected.published[name] ?? "(not published)"}`);
  const wrangler = JSON.parse((read("wrangler.jsonc") ?? "{}").replace(/^\s*\/\/.*$/gm, "")) as {
    name?: string;
    d1_databases?: Array<{ database_name?: string; database_id?: string }>;
  };
  if (wrangler.name !== expected.name) problems.push(`wrangler.jsonc names the Worker ${String(wrangler.name)}, not ${expected.name}`);
  if (wrangler.d1_databases?.[0]?.database_name !== expected.name)
    problems.push(`wrangler.jsonc names the database ${String(wrangler.d1_databases?.[0]?.database_name)}`);
  const vars = read(".dev.vars") ?? "";
  for (const name of expected.generatedSecrets)
    if (!new RegExp(`^${name}=[0-9a-f]{64}$`, "m").test(vars)) problems.push(`.dev.vars has no generated value for ${name}`);
  if (!(read(".gitignore") ?? "").split(/\r?\n/).includes(".dev.vars")) problems.push(".gitignore does not list .dev.vars");
  // Story 4.25: the coding agent's guide, and CLAUDE.md importing it.
  const guide = read("AGENTS.md");
  if (!guide) problems.push("the app has no AGENTS.md");
  else
    for (const name of new Set([...guide.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)].map((m) => m[1]!)))
      if (!Object.hasOwn(pkg.scripts ?? {}, name)) problems.push(`AGENTS.md names npm run ${name}, which package.json does not have`);
  if (!/^@AGENTS\.md\r?\n/.test(read("CLAUDE.md") ?? "")) problems.push("the app has no CLAUDE.md importing AGENTS.md");
  // Story 4.26: the tests, their script, and the guide naming `npm test`.
  if (pkg.scripts?.test !== "vitest run") problems.push(`npm test is "${pkg.scripts?.test}", not "vitest run"`);
  for (const path of ["vitest.config.ts", "test/apply-migrations.ts", "test/env.d.ts", "test/app.test.ts", "test/helpers.ts"])
    if (!read(path)) problems.push(`the app has no ${path}`);
  if (guide && !guide.includes("`npm test`")) problems.push("AGENTS.md does not name npm test");
  return problems;
}

/**
 * Story 4.26: judges one `npm test` run of a created app. It fails on a nonzero exit (a failing test, a planted one
 * included), on a run that reports a failed test, and on one that passed fewer tests than the example has (`minimum`):
 * a run that found no tests proves nothing.
 */
export function appTestProblems(run: { status: number | null; output: string }, minimum: number): string[] {
  const problems: string[] = [];
  const tail = run.output.trim().split(/\r?\n/).slice(-30).join("\n");
  if (run.status !== 0) problems.push(`npm test exited ${run.status ?? "without a status"}:\n${tail}`);
  // vitest's summary, colours stripped: "Tests  2 passed (2)" or "Tests  1 failed | 2 passed (3)".
  const plain = run.output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
  const summary = /^\s*Tests\s+(.+)$/m.exec(plain)?.[1] ?? "";
  const passed = Number(/(\d+) passed/.exec(summary)?.[1] ?? 0);
  if (/\d+ failed/.test(summary)) problems.push(`npm test reports failed tests (${summary.trim()})`);
  else if (passed < minimum) problems.push(`npm test passed ${passed} test(s), fewer than the example's ${minimum}${summary ? "" : " (no vitest summary)"}`);
  return problems;
}

/**
 * Story 4.5: the first-party packages an installed app must hold exactly one copy of: the SDK and every first-party peer
 * named by an installed @tangebricks package (bricks name the SDK and other first-party packages as peers). Problems: one
 * of them the app's package.json does not pin itself (npm would install it on its own), and, once the release-version
 * packages are stamped (`stamped`), any first-party pin still at 0.0.0. The caller passes `required` to installProblems,
 * which fails a missing package or a second copy.
 */
export function firstPartyPinProblems(folder: string, stamped: boolean): { problems: string[]; required: string[] } {
  const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  const pinned = Object.fromEntries(Object.entries(pkg.dependencies ?? {}).filter(([name]) => name.startsWith("@tangebricks/")));
  const scope = join(folder, "node_modules", "@tangebricks");
  const peers = new Set<string>(["@tangebricks/sdk"]);
  for (const entry of existsSync(scope) ? readdirSync(scope) : []) {
    const file = join(scope, entry, "package.json");
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { peerDependencies?: Record<string, string> };
    for (const peer of Object.keys(manifest.peerDependencies ?? {})) if (peer.startsWith("@tangebricks/")) peers.add(peer);
  }
  const required = [...peers].sort();
  const problems = required
    .filter((name) => pinned[name] === undefined)
    .map((name) => `package.json does not pin ${name}, a first-party peer of what it installs`);
  if (stamped)
    for (const [name, version] of Object.entries(pinned))
      if (version === "0.0.0") problems.push(`package.json pins ${name} at 0.0.0, though the release-version packages are stamped`);
  return { problems, required };
}

/** Polls `url` until it answers 200 or the time is up; returns the last status (0 when nothing answered). */
export async function waitFor200(
  url: string,
  deps: {
    fetch: (url: string) => Promise<{ status: number }>;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    intervalMs: number;
    alive?: () => boolean;
  },
): Promise<number> {
  let status = 0;
  for (const started = Date.now(); Date.now() - started < deps.timeoutMs; await deps.sleep(deps.intervalMs)) {
    if (deps.alive && !deps.alive()) break;
    status = await deps
      .fetch(url)
      .then((r) => r.status)
      .catch(() => 0);
    if (status === 200) break;
  }
  return status;
}

/**
 * `env` with no Cloudflare login wrangler could find: its config (where `wrangler login` keeps the token) and the home
 * directory (the legacy ~/.wrangler) point at `emptyHome`, and every CLOUDFLARE_* and WRANGLER_* setting is dropped.
 * The created apps are checked so, as on a CI runner, never with the login of the machine that runs the check.
 */
export function withoutCloudflareLogin(env: NodeJS.ProcessEnv, emptyHome: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!/^(CLOUDFLARE|CF|WRANGLER)_/i.test(key)) out[key] = value;
  return { ...out, HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: join(emptyHome, ".config"), WRANGLER_SEND_METRICS: "false" };
}

/** `.dev.vars` text with `name=value` set: an existing line for `name` is replaced, else the line is appended. */
export function withDevVar(text: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

/**
 * Story 1.34: what the agent-access probe of a created app saw, step by step. A user signs in by emailed code, creates a
 * workspace and mints an API key; an outside agent with nothing but that key creates a row through the app's MCP server
 * (/mcp), lists the entity over REST with the key, and reads its own audit (`actor=self`) with the key. No key value is
 * kept here: only whether one was minted.
 */
export interface AgentAccessSteps {
  template: string;
  signIn: { status: number; mailFound: boolean };
  workspace: { status: number };
  /** POST /api/api-keys: its status, whether the answer held an `sk_live_` key, and the key's id. */
  key: { status: number; minted: boolean; keyId: string | null };
  /** The agent over /mcp: whether it connected, why not, and the create tool it called with the route's status. */
  mcp: { connected: boolean; error: string | null; tool: string | null; status: number | null; id: string | null };
  /** GET <collection> with the key: its status and whether the created row is listed. */
  rest: { path: string; status: number; listed: boolean } | null;
  /** The key's own audit (scripts/app-audit.ts auditApiKey): the paired mcp.tool_call calls, or why it could not be read. */
  audit:
    | { ok: true; actor: string | null; calls: Array<{ tool: string; status: number | null; result: string }> }
    | { ok: false; status: number | null; error: string }
    | null;
}

/**
 * Problems with the agent-access probe (empty when it passed): the key was minted, the agent created a row over /mcp with
 * it, the row is listed over REST with the key, and the key's audit holds the `mcp.tool_call` outcome of that create, as
 * actor `apikey:<keyId>`. A step that failed stops the judging (later steps depend on it). Every `secrets` value is cut
 * out of the messages.
 */
export function agentAccessProblems(steps: AgentAccessSteps, secrets: string[] = []): string[] {
  const t = steps.template;
  const problems: string[] = [];
  const out = () => problems.map((p) => secrets.filter((s) => s.length > 0).reduce((text, s) => text.split(s).join("[secret]"), p));
  if (steps.signIn.status !== 200) {
    problems.push(`${t}: signing in by emailed code answered ${steps.signIn.status}${steps.signIn.mailFound ? "" : " (no code mail in the outbox)"}`);
    return out();
  }
  if (steps.workspace.status !== 201) {
    problems.push(`${t}: creating a workspace (POST /api/workspaces) answered ${steps.workspace.status}, not 201`);
    return out();
  }
  if (steps.key.status !== 201 || !steps.key.minted) {
    problems.push(
      `${t}: minting an API key (POST /api/api-keys) answered ${steps.key.status}${steps.key.status === 201 ? " with no sk_live_ key" : ", not 201"}`,
    );
    return out();
  }
  if (!steps.mcp.connected || !steps.mcp.tool) {
    problems.push(`${t}: the agent over /mcp with the key: ${steps.mcp.error ?? "no entity create tool listed"}`);
    return out();
  }
  const tool = steps.mcp.tool;
  if (steps.mcp.status !== 201 || !steps.mcp.id) {
    problems.push(`${t}: ${tool} over /mcp with the key answered ${steps.mcp.status ?? "nothing"}, not 201${steps.mcp.error ? ` (${steps.mcp.error})` : ""}`);
    return out();
  }
  if (steps.mcp.error) {
    problems.push(`${t}: the agent over /mcp with the key: ${tool} answered 201, then: ${steps.mcp.error}`);
    return out();
  }
  if (!steps.rest) problems.push(`${t}: the entity route of ${tool} was not read over REST with the key`);
  else if (steps.rest.status !== 200) problems.push(`${t}: GET ${steps.rest.path} with the key answered ${steps.rest.status}, not 200`);
  else if (!steps.rest.listed) problems.push(`${t}: GET ${steps.rest.path} with the key does not list the row ${tool} created`);
  const audit = steps.audit;
  if (!audit) problems.push(`${t}: the key's audit was not read`);
  else if (!audit.ok)
    problems.push(`${t}: reading the key's audit (GET /api/audit/events?actor=self) failed${audit.status ? ` (${audit.status})` : ""}: ${audit.error}`);
  else {
    if (!audit.calls.some((c) => c.tool === tool && c.result === "answered" && c.status === 201))
      problems.push(`${t}: no audit row for ${tool} (an mcp.tool_call outcome with status 201 in the key's own audit)`);
    else if (!steps.key.keyId) problems.push(`${t}: the minted API key's answer has no key id, so the audit actor cannot be checked`);
    else if (audit.actor !== `apikey:${steps.key.keyId}`)
      problems.push(`${t}: the audit rows name the actor ${audit.actor ?? "(none)"}, not apikey:${steps.key.keyId}`);
  }
  return out();
}

/**
 * Story 4.7: what a command line of docs/quick-start.md is. `create` lines are run by `pnpm create:check` against the
 * local registry, and so is `dev` (`npm run dev`, in each installed app); `cd` is where those run. `deploy`
 * (`npm run deploy`) and `account` (`npx wrangler login`) need a Cloudflare account and a person: `scripts/create-live.ts`
 * proves `npm run deploy` live, and neither runs here. `add-entity` (`npm run add-entity <table> <field>...`) is accounted
 * for: create:check runs `npm run add-entity` in every installed app (story 4.18), with its own table and fields, not
 * the documented line's. `unknown` is a line nothing checks: create:check fails on it.
 */
type QuickStartKind = "create" | "cd" | "dev" | "add-entity" | "deploy" | "account" | "unknown";

export interface QuickStartCommand {
  /** The line's number in the file (1-based). */
  line: number;
  /** The command, with any trailing `# comment` and surrounding space removed. */
  text: string;
  kind: QuickStartKind;
}

/** The command that starts every `create` line. */
export const QUICK_START_CREATE = "npm create @tangebricks@latest";

function quickStartKind(text: string): QuickStartKind {
  if (text === QUICK_START_CREATE || text.startsWith(`${QUICK_START_CREATE} `)) return "create";
  if (/^cd \S+$/.test(text)) return "cd";
  if (text === "npm run dev") return "dev";
  if (/^npm run add-entity( \S+)+$/.test(text)) return "add-entity";
  // Story 4.30: staging, or production named out loud; create:check dry-runs both envs instead.
  if (text === "npm run deploy" || text === "npm run deploy -- --env production") return "deploy";
  if (text === "npx wrangler login") return "account";
  return "unknown";
}

/** Every non-blank line of the fenced `sh` blocks of `markdown`, comment stripped, classified. */
export function quickStartCommands(markdown: string): QuickStartCommand[] {
  const out: QuickStartCommand[] = [];
  let inSh = false;
  let inOther = false;
  markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((raw, i) => {
      const fence = /^\s*```\s*(\S*)\s*$/.exec(raw);
      if (fence) {
        if (inSh || inOther) inSh = inOther = false;
        else if (fence[1] === "sh") inSh = true;
        else inOther = true;
        return;
      }
      if (!inSh) return;
      const text = raw
        .replace(/\s+#.*$/, "")
        .replace(/^#.*$/, "")
        .trim();
      if (text !== "") out.push({ line: i + 1, text, kind: quickStartKind(text) });
    });
  return out;
}

/**
 * Story 4.24: the commands of docs/start.txt (the page an agent reads to build and deploy an app). A command is a line
 * that starts with `$ ` (after any indentation), trailing `# comment` stripped. Each must be one docs/quick-start.md
 * has, as a line of its `sh` blocks or an inline code span, and one create:check runs or accounts for (its kind is not
 * `unknown`), so the two pages cannot drift and an agent is never told to run something nothing checks.
 */
export function startTxtCommands(text: string): QuickStartCommand[] {
  const out: QuickStartCommand[] = [];
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((raw, i) => {
      const m = /^\s*\$ (.*)$/.exec(raw);
      if (!m) return;
      const command = m[1]!.replace(/\s+#.*$/, "").trim();
      if (command !== "") out.push({ line: i + 1, text: command, kind: quickStartKind(command) });
    });
  return out;
}

/** Every command docs/quick-start.md has: the lines of its `sh` blocks and its inline code spans, outside fences. */
function quickStartTexts(markdown: string): Set<string> {
  const texts = new Set(quickStartCommands(markdown).map((c) => c.text));
  let fenced = false;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of line.matchAll(/`([^`]+)`/g)) texts.add(m[1]!.trim());
  }
  return texts;
}

/** Problems with docs/start.txt's commands against docs/quick-start.md; each names its line. */
export function startTxtProblems(startTxt: string, quickStart: string, file = "docs/start.txt", quickStartFile = "docs/quick-start.md"): string[] {
  const problems: string[] = [];
  const known = quickStartTexts(quickStart);
  const commands = startTxtCommands(startTxt);
  if (commands.length === 0) problems.push(`${file}: no command lines (lines that start with \`$ \`)`);
  for (const c of commands) {
    if (!known.has(c.text)) problems.push(`${file}:${c.line}: \`${c.text}\` is not in ${quickStartFile}`);
    if (c.kind === "unknown") problems.push(`${file}:${c.line}: \`${c.text}\` is not run or accounted for by create:check`);
  }
  return problems;
}

/** One `create` line as create:check runs it: the folder it names, what follows it, the preset and whether it installs. */
export interface QuickStartCase {
  line: number;
  text: string;
  /** The folder the line names. */
  dir: string;
  /** The words after the folder, passed on as they are. */
  rest: string[];
  preset: string;
  install: boolean;
}

/** The `create` lines as cases; a line that names no folder is left out (quickStartProblems reports it). */
export function quickStartCases(commands: readonly QuickStartCommand[], defaultPreset: string): QuickStartCase[] {
  const out: QuickStartCase[] = [];
  for (const c of commands) {
    if (c.kind !== "create") continue;
    const words = c.text.slice(QUICK_START_CREATE.length).trim().split(/\s+/).filter(Boolean);
    const dir = words[0];
    if (!dir || dir.startsWith("-")) continue;
    const rest = words.slice(1);
    // npm keeps every option before `--` for itself: only what follows `--` reaches the create package.
    const sep = rest.indexOf("--");
    const passed = sep < 0 ? [] : rest.slice(sep + 1);
    const at = passed.findIndex((w) => w === "--preset" || w.startsWith("--preset="));
    const preset = at < 0 ? defaultPreset : passed[at] === "--preset" ? (passed[at + 1] ?? "") : passed[at]!.slice("--preset=".length);
    out.push({ line: c.line, text: c.text, dir, rest, preset, install: !passed.includes("--no-install") });
  }
  return out;
}

/**
 * Problems with the quick start's commands: a line no check runs or accounts for, a `create` line that names no folder,
 * a preset no offered template has, and an offered preset that no documented line creates and installs (the full
 * install, type-check, build and `npm run dev` checks run only on installed apps). Each names its line.
 */
export function quickStartProblems(
  commands: readonly QuickStartCommand[],
  offered: readonly string[],
  defaultPreset: string,
  file = "docs/quick-start.md",
): string[] {
  const problems: string[] = [];
  for (const c of commands) if (c.kind === "unknown") problems.push(`${file}:${c.line}: \`${c.text}\` is not run or accounted for by create:check`);
  const cases = quickStartCases(commands, defaultPreset);
  for (const c of commands) if (c.kind === "create" && !cases.some((k) => k.line === c.line)) problems.push(`${file}:${c.line}: \`${c.text}\` names no folder`);
  for (const k of cases) if (!offered.includes(k.preset)) problems.push(`${file}:${k.line}: \`${k.text}\` asks for preset "${k.preset}", which is not offered`);
  for (const name of offered)
    if (!cases.some((k) => k.install && k.preset === name)) problems.push(`${file}: no \`npm create\` line creates and installs the offered preset ${name}`);
  return problems;
}

/** The folders the cases are created in: the documented one, made unique with the line number when it repeats. */
export function quickStartFolders(cases: readonly QuickStartCase[]): string[] {
  const used = new Set<string>();
  return cases.map((k) => {
    const dir = used.has(k.dir) ? `${k.dir}-${k.line}` : k.dir;
    used.add(dir);
    return dir;
  });
}
