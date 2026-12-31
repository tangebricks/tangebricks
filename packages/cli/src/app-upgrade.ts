// Story 4.31: `tangebricks upgrade`, run in an app made with `npm create` (or a registry-mode eject) as
// `npx @tangebricks/cli@latest upgrade` or, in an app created since, `npm run upgrade`.
//
// With no flag it is a dry run and changes nothing: every @tangebricks/* dependency with its pinned version, the
// registry's `latest`, the kind of move, the CHANGELOG sections in between, the migrations a brick adds (destructive
// ones flagged) and what is held back (app-upgrade-plan.ts). `--apply` writes the pins, project.json's versions, the new
// migrations and their MIGRATIONS entries, then runs `npm install`, the local migrations (as `npm run dev` does) and
// `npm run typecheck`. A failed write, install or local apply puts every file back as it was (app-upgrade-files.ts); a failed typecheck leaves the
// files and lists the errors. Story 15.11: the operations a release changes are written into openapi.json, and
// scripts/api-client.mjs then writes the client's types. wrangler.jsonc, .dev.vars*, mcp-tools.json and scripts/ are never written.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isReadableLock } from "@tangebricks/assembler";
import { planUpgrade, UPGRADE_FILES } from "./app-upgrade-plan.ts";
import type { Blocker, PackageMove, UpgradePlan } from "./app-upgrade-plan.ts";
import { BACKUP, brokenOff, writeUpgrade } from "./app-upgrade-files.ts";
import { registeredMigrations } from "./add-entity.ts";
import { API_TYPES, generatedTypes } from "./api-client.ts";
import { CLIENT_SCRIPT } from "./ejected-files.ts";
import { npmRegistry } from "./npm-registry.ts";
import type { UpgradeRegistry } from "./npm-registry.ts";
import { registryEnv, runNpm } from "./write.ts";

/** How a created app's `npm run upgrade` runs the command: always the newest cli (the app does not install it). */
export const UPGRADE_SCRIPT = "npx --yes @tangebricks/cli@latest upgrade";
const COMMAND = "npx @tangebricks/cli@latest upgrade";
const GUIDE = "https://github.com/tangebricks/tangebricks/blob/main/docs/upgrading-an-app.md";
const ENV_GUIDE = "https://github.com/tangebricks/tangebricks/blob/main/docs/how-changes-go-live.md#an-app-created-before-staging";
/** A platform package has the version of the release it came with, whose notes say what changed; its CHANGELOG.md has no versions. */
const RELEASE_NOTES = "https://github.com/tangebricks/tangebricks/releases/tag/v";
const USAGE = `usage: ${COMMAND} [--apply] [--accept-major <brick>]...`;
const LOCKFILE = "package-lock.json";
const OPENAPI = "openapi.json";

export interface UpgradeArgs {
  apply: boolean;
  accept: string[];
}

/** Parses `upgrade` arguments; a string is the problem. */
export function parseUpgradeArgs(argv: readonly string[]): UpgradeArgs | string {
  const out: UpgradeArgs = { apply: false, accept: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--apply") out.apply = true;
    else if (arg === "--accept-major") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) return "--accept-major needs a brick name (--accept-major <brick>)";
      out.accept.push(value);
    } else if (arg.startsWith("--accept-major=")) out.accept.push(arg.slice("--accept-major=".length));
    else return `unknown argument ${arg}`;
  }
  return out;
}

/** A command's exit status and output. */
export type Ran = { status: number | null; output: string };

export interface UpgradeDeps {
  registry?: UpgradeRegistry;
  /** Runs npm or npx in the app folder (tests pass a stand-in). */
  exec?: (command: "npm" | "npx" | "node", args: string[]) => Ran;
  /** Runs git in the app folder; status null when git is not installed. */
  git?: (args: string[]) => Ran;
  log?: (line: string) => void;
}

/**
 * The environment npm runs in: registryEnv's (no Cloudflare credentials, the registry and cache in effect), plus the
 * user's npm configuration and tokens (`npm_config_*`, `NPM_TOKEN` for an .npmrc's `${NPM_TOKEN}`), but not the
 * variables of the npm script that started the command.
 */
export function upgradeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = registryEnv(undefined, env);
  for (const [key, value] of Object.entries(env))
    if (/^npm_/i.test(key) && !/^npm_(lifecycle|package|execpath|node_execpath|command|config_local_prefix)/i.test(key)) out[key] = value;
  return out;
}

/** Why the folder is not an app this command upgrades, or undefined. */
function folderProblem(folder: string): string | undefined {
  const notApp = `${folder} is not an app made by npm create or a registry-mode eject`;
  for (const path of [UPGRADE_FILES.packageJson, UPGRADE_FILES.lock, UPGRADE_FILES.entry])
    if (!existsSync(join(folder, path))) return `${notApp} (no ${path}); run the command in the app's folder`;
  let lock: unknown;
  let pkg: { dependencies?: Record<string, string> };
  try {
    lock = JSON.parse(readFileSync(join(folder, UPGRADE_FILES.lock), "utf8"));
    pkg = JSON.parse(readFileSync(join(folder, UPGRADE_FILES.packageJson), "utf8")) as typeof pkg;
  } catch (error) {
    return `${notApp}: ${(error as Error).message}`;
  }
  if (!isReadableLock(lock)) return `${notApp}: project.json is not the lock eject writes`;
  if (existsSync(join(folder, "vendor")) || Object.values(pkg.dependencies ?? {}).some((v) => v.startsWith("file:")))
    return "the app vendors its Tangebricks packages (vendor/): eject the newer release to another folder and compare by hand";
  if (!registeredMigrations(readFileSync(join(folder, UPGRADE_FILES.entry), "utf8"), []))
    return "src/index.ts has no MIGRATIONS list as the app was generated with; upgrade by hand (see the guide)";
  return undefined;
}

const KIND: Record<PackageMove["kind"], string> = {
  patch: "patch",
  minor: "minor",
  major: "MAJOR",
  prerelease: "PRERELEASE",
  release: "prerelease to release",
};

const STATUS: Record<PackageMove["status"], string> = { apply: "", refused: ": refused", held: ": held back", waiting: ": waits" };
const flags = (names: readonly string[]) => names.map((name) => ` --accept-major ${name}`).join("");
const BY_HAND = `${GUIDE}#a-brick-held-back`;

/** The report lines for one move; `reachable` is false when accepting it is not enough to take it. */
function moveLines(m: PackageMove, reachable: boolean): string[] {
  const kind = m.kind === "minor" && m.needsAck ? "0.x MINOR" : KIND[m.kind];
  const L = [`${m.name} ${m.from} -> ${m.to} (${kind})${STATUS[m.status]}`];
  for (const n of m.notes) {
    const [title, ...body] = (n.notes ?? (m.brick ? "(no CHANGELOG section)" : `what changed: ${RELEASE_NOTES}${n.version}`)).split("\n");
    L.push(`    ${n.version}: ${title}`.trimEnd(), ...body.map((line) => `      ${line}`.trimEnd()));
  }
  for (const mig of m.migrations) L.push(`    new migration ${mig.key}${mig.destructive.length > 0 ? ` (DESTRUCTIVE: ${mig.destructive.join("; ")})` : ""}`);
  if (m.status === "refused")
    L.push(
      `    a ${kind} move can break the app: read the notes above, then run again with --accept-major ${m.name.slice("@tangebricks/".length)}` +
        (reachable ? "" : " (not enough on its own: see the end)"),
    );
  for (const h of m.held) L.push(`    held back: ${h.replaceAll("\n", "\n      ")}`);
  if (m.held.length > 0) L.push(`    take it by hand: create or eject the new release in another folder and compare (${BY_HAND})`);
  if (m.status === "waiting") L.push(`    waits: ${m.waits!.why}`);
  for (const f of m.followUps) L.push(`    follow-up: ${f} (${GUIDE}#follow-ups)`);
  return L;
}

function report(plan: UpgradePlan, log: (line: string) => void): void {
  for (const m of plan.moves) for (const line of moveLines(m, plan.full?.applies.includes(m.name) ?? true)) log(`  ${line}`);
  for (const [path, changes] of Object.entries(plan.wiring)) {
    log(`  ${path}: the wiring the new releases need is merged in; your own changes stay`);
    for (const c of changes) for (const line of [...c.remove.map((l) => `- ${l.trim()}`), ...c.add.map((l) => `+ ${l.trim()}`)]) log(`    ${line}`);
  }
  if (plan.readiness) log("  src/index.ts: /readyz looks at the columns of your tables, so a field change no longer leaves it at 503");
  for (const line of plan.hono.lines) log(`  ${line}`);
  for (const key of plan.tables) log(`  new migration ${key} (a table of the app itself, for the wiring above)`);
  if (plan.stale.length > 0)
    log(`  follow-up: the new releases change ${plan.stale.join(" and ")}, which the upgrade does not regenerate (${GUIDE}#follow-ups)`);
  if (plan.files[OPENAPI] !== undefined) log(`  ${OPENAPI}: the routes the new releases change are described anew`);
  if (plan.operations.length > 0)
    log(`  follow-up: ${OPENAPI} has your own description of ${plan.operations.join(", ")}, which the new releases change; bring it up to date by hand`);
  if (plan.upToDate.length > 0) log(`  up to date: ${plan.upToDate.join(", ")}`);
  for (const l of plan.leftAlone) log(`  left alone: ${l}`);
  for (const m of plan.misfits) log(`  note: npm may refuse to install this app as it is: ${m}`);
  if (!plan.envBlocks)
    log(
      `  note: wrangler.jsonc has no staging and production env blocks (an app created before they came in). Bricks still ` +
        `upgrade; add the env blocks by hand: ${ENV_GUIDE}`,
    );
}

/** What clears one blocker, as something that works when it is followed. */
function wayForward(b: Blocker, leftAlone: readonly string[]): string {
  if (b.fix === "wiring")
    return (
      "make this change in the file yourself, commit, and run the upgrade again. If your code does the same another way, take the release by hand " +
      `instead: wiring, migrations, project.json and its pin in package.json, without npm install (${BY_HAND}), then run the upgrade again`
    );
  if (b.fix === "by hand")
    return `take this release by hand, with its migrations, project.json and its pin in package.json, without npm install (${BY_HAND}), then run the upgrade again`;
  const { on, kind } = b.fix.wait;
  // The command moves its own packages itself, unless package.json asks for something else than one version.
  if (kind === "needs" && (!on.startsWith("@tangebricks/") || leftAlone.some((l) => l.startsWith(`${on}:`))))
    return `move ${on} in package.json yourself, then run the upgrade again`;
  return on.startsWith("@tangebricks/")
    ? `no release of ${on} fits yet: wait for one, or take that brick out of the app`
    : `npm uninstall ${on}, run the upgrade, then install a version of ${on} that fits`;
}

/** What is in the way of the moves that are left, and what to do about it; nothing when accepting them is enough. */
function blockedLines(plan: UpgradePlan): string[] {
  const { blocked, waiting } = plan.full ?? plan;
  // A brick held back on its own is explained above; this is for what cannot move because of it.
  const explained = (b: Blocker) => plan.moves.some((m) => m.name === b.name && m.status === "held");
  if (blocked.length === 0 || (waiting.length === 0 && blocked.every(explained))) return [];
  return [
    `Not everything can move${plan.full ? ", even with every --accept-major" : ""}. In the way:`,
    ...blocked.flatMap((b) => [
      `  ${b.name}`,
      ...b.why.map((why) => `    ${why.replaceAll("\n", "\n      ")}`),
      `    what to do: ${wayForward(b, plan.leftAlone)}`,
    ]),
    ...(waiting.length > 0 ? [`  npm installs these only together with them, so they wait: ${waiting.join(", ")}`] : []),
  ];
}

/** Which of `paths` have uncommitted changes, when the folder is in a git work tree (an empty list otherwise). */
function dirty(git: (args: string[]) => Ran, paths: readonly string[]): string[] {
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.output.trim() !== "true") return [];
  const status = git(["status", "--porcelain", "--", ...paths]);
  if (status.status !== 0) return [`git status failed: ${status.output.trim()}`];
  return status.output
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => l.slice(3));
}

function lastLines(text: string, n: number): string {
  return text.trim().split(/\r?\n/).slice(-n).join("\n    ");
}

/** The command in `folder`; returns the exit code. */
export function upgradeApp(argv: readonly string[], folder: string, env: NodeJS.ProcessEnv, deps: UpgradeDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseUpgradeArgs(argv);
  if (typeof args === "string") {
    log(`tangebricks upgrade: ${args}\n${USAGE}`);
    return 2;
  }
  const problem = folderProblem(folder);
  if (problem) {
    log(`tangebricks upgrade: ${problem}\n  guide: ${GUIDE}`);
    return 1;
  }
  const npmEnv = upgradeEnv(env);
  const registry = deps.registry ?? npmRegistry(folder, npmEnv);
  const exec =
    deps.exec ??
    ((command, a) => {
      const ran = runNpm(command, a, folder, "pipe", npmEnv);
      return { status: ran.error ? null : ran.status, output: `${ran.output ?? ""}${ran.error?.message ?? ""}` };
    });
  const git =
    deps.git ??
    ((a) => {
      const ran = spawnSync("git", a, { cwd: folder, encoding: "utf8" });
      return { status: ran.error ? null : ran.status, output: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
    });

  const earlier = brokenOff(folder);
  if (earlier && !args.apply) {
    log(`tangebricks upgrade: an earlier upgrade was broken off; --apply puts the app's files back from ${BACKUP}/ first. Nothing was changed`);
    return 1;
  }
  if (earlier) {
    const failed = earlier.restore();
    if (failed.length > 0) {
      log(
        `tangebricks upgrade: an earlier upgrade was broken off, and its files were not all put back:\n  ${failed.join("\n  ")}\n  put them right, then delete ${BACKUP}/`,
      );
      return 1;
    }
    log("an earlier upgrade was broken off: the app's files are back as they were before it");
  }

  let planned: ReturnType<typeof planUpgrade>;
  try {
    planned = planUpgrade({ folder, registry, accept: args.accept });
  } catch (error) {
    log(`tangebricks upgrade: ${(error as Error).message}; nothing was changed (upgrade by hand: ${GUIDE}#a-brick-held-back)`);
    return 1;
  }
  if (!planned.ok && planned.drift) {
    log(
      `tangebricks upgrade: the app's files name different releases, so nothing was planned or changed\n  ${planned.problems.join("\n  ")}\n` +
        `  what a release taken by hand needs: ${BY_HAND}`,
    );
    return 1;
  }
  if (!planned.ok) {
    log(`tangebricks upgrade: could not read the registry; nothing was changed\n  ${planned.problems.join("\n  ")}`);
    return 1;
  }
  const { plan } = planned;
  log(`tangebricks upgrade (${args.apply ? "--apply" : "dry run: nothing is changed"}) in ${folder}`);
  report(plan, log);
  const paths = Object.keys(plan.files);
  const unapplied = plan.moves.filter((m) => m.status !== "apply");
  // An app whose range already takes the newer hono has only its lockfile to update.
  const nothing = paths.length === 0 && !plan.hono.update;
  const accept = [...args.accept, ...(plan.full?.accept.filter((name) => !args.accept.includes(name)) ?? [])];
  const more = plan.full !== undefined && accept.length > args.accept.length;
  if (!args.apply) {
    for (const line of blockedLines(plan)) log(line);
    if (plan.moves.length === 0 && nothing) log("Every @tangebricks package is at its latest version.");
    else {
      log(`Dry run: nothing was changed.${nothing ? "" : ` To write: ${COMMAND} --apply${flags(args.accept)}`}`);
      if (more)
        log(
          `To take ${plan.full!.applies.length} of the ${plan.moves.length} moves, the breaking ones marked refused included, read their notes and see what it would write:\n` +
            `  ${COMMAND}${flags(accept)}\nThen add --apply to that command.`,
        );
    }
    return 0;
  }
  if (nothing) {
    if (unapplied.length === 0) {
      log("Every @tangebricks package is at its latest version; nothing to do.");
      return 0;
    }
    for (const line of blockedLines(plan)) log(line);
    log(
      "Nothing was applied: every available move is refused, held back or waits for one that is (above). Nothing was changed." +
        (more
          ? `\nTo take ${plan.full!.applies.length} of the ${plan.moves.length}, read the notes and see what it would write: ${COMMAND}${flags(accept)}\nThen add --apply to that command.`
          : ""),
    );
    return 1;
  }
  if (!plan.binding) {
    log("tangebricks upgrade: wrangler.jsonc names no D1 binding to apply the migrations to; nothing was changed");
    return 1;
  }
  // The types of the API client follow openapi.json. The app's own script writes them, whatever its `client` script runs.
  const types = plan.files[OPENAPI] !== undefined && generatedTypes(folder) && existsSync(join(folder, CLIENT_SCRIPT));
  const alsoWritten = [LOCKFILE, ...(types ? [API_TYPES] : [])];
  // package-lock.json too: npm install rewrites it, and a failed run puts it back.
  const uncommitted = dirty(
    git,
    [...paths, ...alsoWritten].filter((p) => existsSync(join(folder, p))),
  );
  if (uncommitted.length > 0) {
    log(`tangebricks upgrade: refused, nothing was changed: commit or stash the changes to ${uncommitted.join(", ")} first`);
    return 1;
  }

  // Ctrl+C reaches the running npm too: it stops, its step has failed, and the files go back. With no listener Node would
  // end here at once and leave them.
  const onInterrupt = () => undefined;
  process.on("SIGINT", onInterrupt);
  let kept: ReturnType<typeof writeUpgrade> | undefined;
  let installed = false;
  const undo = (what: string, more = ""): number => {
    const failed = kept?.restore() ?? [];
    // After a good install, node_modules holds the new versions: install again from the restored lock (best effort).
    let reinstalled = true;
    try {
      reinstalled = !installed || exec("npm", ["install", "--no-audit", "--no-fund"]).status === 0;
    } catch {
      reinstalled = false;
    }
    log(
      `tangebricks upgrade: ${what}; ` +
        (failed.length > 0
          ? `these could not be put back, every other file was:\n    ${failed.join("\n    ")}\n  what was there is in ${BACKUP}/`
          : "every file it wrote was put back as it was") +
        more +
        (reinstalled ? "" : "\n  node_modules may still hold the new versions: run npm install"),
    );
    return 1;
  };
  try {
    kept = writeUpgrade(folder, plan.files, alsoWritten);
    kept.write();
    if (paths.length > 0) log(`wrote ${paths.join(", ")}`);
    const steps: Array<{ what: string; command: "npm" | "npx" | "node"; args: string[] }> = [
      { what: "npm install", command: "npm", args: ["install", "--no-audit", "--no-fund"] },
      ...(plan.hono.update ? [{ what: "npm update hono", command: "npm" as const, args: ["update", "hono", "--no-audit", "--no-fund"] }] : []),
      ...(types ? [{ what: "writing the client's types", command: "node" as const, args: [CLIENT_SCRIPT] }] : []),
      { what: "the local migrations", command: "npx", args: ["wrangler", "d1", "migrations", "apply", plan.binding, "--local"] },
    ];
    for (const step of steps) {
      log(`$ ${step.command} ${step.args.join(" ")}`);
      const ran = exec(step.command, step.args);
      if (ran.status !== 0)
        return undo(
          `${step.what} failed`,
          `:\n    ${lastLines(ran.output, 15)}` +
            (step.command === "npx" ? "\n  the local D1 may keep migrations that ran before the failure; delete .wrangler/state to start it afresh" : ""),
        );
      installed = true;
    }
    kept.done();
  } catch (error) {
    return undo(`it broke off (${(error as Error).message})`);
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
  log("$ npm run typecheck");
  const typed = exec("npm", ["run", "typecheck"]);
  const applied = plan.moves.filter((m) => m.status === "apply");
  if (typed.status !== 0) {
    const errors = typed.output.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
    log(
      `tangebricks upgrade: the upgrade is written but the app no longer type-checks (expected after some majors: read the notes above).\n` +
        `  errors:\n    ${(errors.length > 0 ? errors : [lastLines(typed.output, 15)]).join("\n    ")}\n` +
        `  changed: ${paths.join(", ")}\n  fix the code, or undo with git (git checkout -- <files>, and delete the new migrations).`,
    );
    return 1;
  }
  const test = plan.testScript ? "npm test, " : "";
  log(
    `Upgraded ${[...applied.map((m) => `${m.name} ${m.from} -> ${m.to}`), ...(applied.length === 0 || plan.hono.pin ? ["the app's hono"] : [])].join(", ")}; installed, migrated locally and type-checked.\n` +
      (unapplied.length > 0 ? `Not applied (above): ${unapplied.map((m) => m.name).join(", ")}.\n` : "") +
      (plan.plainDeploy
        ? `Next: ${test}npm run dev. \`npm run deploy\` applies no migrations in this app: first run \`npx wrangler d1 migrations apply ${plan.binding} --remote${plan.plainDeploy.env ? ` --env ${plan.plainDeploy.env}` : ""}\`` +
          `${plan.envBlocks && !plan.plainDeploy.env ? " with the --env you deploy" : ""}, then deploy. The new code needs the new tables.`
        : plan.envBlocks
          ? `Next: ${test}npm run dev, then \`npm run deploy\` (staging) and \`npm run deploy -- --env production\` apply the migrations remotely.`
          : `Next: ${test}npm run dev, then \`npm run deploy\` applies the migrations remotely.`),
  );
  return 0;
}

const SCRIPT_LINE = "- `npm run add-entity`: adds a table (below).\n";

/** A created app's AGENTS.md names `npm run upgrade` (eject's package.json, which the guide is made from, lacks it). */
export function withUpgradeScript(guide: string): string {
  if (guide.split(SCRIPT_LINE).length !== 2) throw new Error("AGENTS.md: no npm run add-entity line to add the upgrade line after");
  return guide.replace(
    SCRIPT_LINE,
    `${SCRIPT_LINE}- \`npm run upgrade\`: lists newer @tangebricks releases (a dry run); \`npm run upgrade -- --apply\` takes them. Ask the user before applying, and never pass \`--accept-major\` without their yes.\n`,
  );
}
