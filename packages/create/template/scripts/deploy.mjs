#!/usr/bin/env node
// `npm run deploy`: deploys this app to the Cloudflare account wrangler is logged in to (`npx wrangler login` once, or
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment). Plain Node, no dependencies beyond this app's own
// wrangler.
//
//   npm run deploy                          deploys staging (env.staging in wrangler.jsonc: the Worker <app>-staging)
//   npm run deploy -- --env production      deploys production (env.production: the Worker <app>)
//   npm run deploy -- --ci --env <env>      what the deploy workflow runs: never creates a database or edits wrangler.jsonc
//
// Every wrangler call names the env (--env). Safe to run again:
//
//   0. Before anything runs: an unknown env, a wrangler.jsonc with no env blocks, or a staging that shares production's
//      database id, database name or Worker name is refused (deploy-env.mjs). So is PX_WEBHOOK_ALLOW_UNSIGNED="dev" in the
//      env's vars; an app that reads that setting also has its Worker's secrets checked for it, before the migrations.
//   1. The env's D1 database: when its database_id is still the placeholder, the database named there is reused if the
//      account has one by that name, or created; its id is written into that env's block only. Later runs use that id.
//   2. A database that already existed: the hand-over check (no migration a Tangebricks deploy ran may run again), then a
//      Time Travel bookmark, printed with the command that restores the database to it. If the bookmark cannot be read,
//      nothing is migrated or deployed. A database this run created has nothing to restore, and gets no bookmark.
//   3. The migrations: `wrangler d1 migrations apply <binding> --remote --env <env>` (wrangler skips applied ones).
//   4. Each secret the app generates for itself (`required; generate one` in .dev.vars.example) that the env's Worker
//      does not have yet gets a new random value (never the one in .dev.vars, never another env's).
//   5. `wrangler deploy --env <env>`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DATABASE_ID_PLACEHOLDER,
  UNSIGNED_WEBHOOKS_FLAG,
  bookmarkFrom,
  envTarget,
  guardProblems,
  parseDeployArgs,
  readConfig,
  restoreLines,
  unsignedWebhooksProblem,
  withEnvDatabaseId,
} from "./deploy-env.mjs";

export { DATABASE_ID_PLACEHOLDER };

/** The secrets .dev.vars.example marks as generated (`# <brick>: required; generate one ...`) and as required. */
export function secretsOf(example) {
  const generated = [];
  const required = [];
  const lines = example.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Z][A-Z0-9_]*)=$/.exec(lines[i]);
    if (!m) continue;
    const note = lines[i - 1] ?? "";
    if (/:\s*required; generate one/.test(note)) generated.push(m[1]);
    else if (/:\s*required\s*$/.test(note)) required.push(m[1]);
  }
  return { generated, required };
}

/** The JSON array in wrangler's stdout (it may print a banner first), or undefined. Never stderr: its warnings use brackets. */
function jsonArray(out) {
  const start = out.indexOf("[");
  const end = out.lastIndexOf("]");
  if (start === -1 || end < start) return undefined;
  try {
    const parsed = JSON.parse(out.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The id of the database named `name` in `wrangler d1 list --json` output, if the account has one. */
export function databaseIdFrom(out, name) {
  const found = (jsonArray(out) ?? []).find((d) => d && d.name === name);
  return typeof found?.uuid === "string" ? found.uuid : undefined;
}

/** The secret names in `wrangler secret list --format json` output, or undefined when it holds no JSON list. */
export function secretNamesFrom(out) {
  return jsonArray(out)?.flatMap((s) => (s && typeof s.name === "string" ? [s.name] : []));
}

const tail = (out) => out.trim().split(/\r?\n/).slice(-15).join("\n");
/** A run's stdout, where its JSON is (`out` holds stdout and stderr together, for messages). */
const stdoutOf = (run) => run.stdout ?? run.out;
/** Why wrangler could not reach the account, in its own words. */
const notReached = (what, run) =>
  `${what} failed. wrangler said:\n${tail(run.out)}\n` +
  "Is wrangler logged in (`npx wrangler login`, or CLOUDFLARE_API_TOKEN)? If your login reaches several Cloudflare accounts, " +
  "set CLOUDFLARE_ACCOUNT_ID to the one to deploy to.";

/**
 * The deploy of one env. `wrangler(args, { echo })` runs this app's wrangler and resolves to { status, out, stdout }
 * (`out` is stdout and stderr together, for messages; JSON is read from `stdout` only); `randomHex(bytes)` makes a secret
 * value; `handOverCheck({ database, env, migrationsDir, table })` resolves to why a database hand-over is still due, or
 * undefined. `env` defaults to staging; `ci` forbids creating a database or editing wrangler.jsonc. Throws on the first
 * step that fails; returns what it did.
 */
export async function deploy({ cwd, env = "staging", ci = false, wrangler, randomHex, log, handOverCheck }) {
  // 0. Nothing runs until the env, wrangler.jsonc and the guard are right.
  const parsed = parseDeployArgs(["--env", env]);
  if (parsed.error) throw new Error(parsed.error);
  const configPath = join(cwd, "wrangler.jsonc");
  const original = readFileSync(configPath, "utf8");
  const config = readConfig(original);
  const { worker, db } = envTarget(config, env);
  const guard = guardProblems(config);
  if (guard.length > 0) throw new Error(`refused, nothing was run: staging must never reach production's data or Worker.\n  ${guard.join("\n  ")}`);
  const refuseUnsigned = (secretNames) => {
    const problem = unsignedWebhooksProblem(config, env, secretNames);
    if (problem) throw new Error(`refused, nothing was migrated or deployed: ${problem}`);
  };
  refuseUnsigned([]);
  const flag = ["--env", env];
  log(`env ${env}: the Worker ${worker}, the D1 database ${db.database_name}`);

  const examplePath = join(cwd, ".dev.vars.example");
  const example = existsSync(examplePath) ? readFileSync(examplePath, "utf8") : "";
  // The env's first deploy: its block has no database id yet, so this script has never deployed its Worker.
  const firstDeploy = !db.database_id || db.database_id === DATABASE_ID_PLACEHOLDER;
  // Only an app that reads the flag needs this look (.dev.vars.example names every setting it reads). Before the first
  // deploy there may be no Worker, so a failed list means no secrets; later it is a stop, never a guess.
  if (example.includes(UNSIGNED_WEBHOOKS_FLAG)) {
    const listed = await wrangler(["secret", "list", "--format", "json", ...flag], { echo: false });
    const names = listed.status === 0 ? secretNamesFrom(stdoutOf(listed)) : undefined;
    if (!names && !firstDeploy)
      throw new Error(
        `could not check the Worker's secrets for ${UNSIGNED_WEBHOOKS_FLAG}, so nothing was migrated or deployed. ${notReached("wrangler secret list", listed)}`,
      );
    refuseUnsigned(names ?? []);
  }

  // 1. The database.
  let databaseId = db.database_id;
  let createdDatabase = false;
  if (firstDeploy && ci)
    throw new Error(
      `env.${env} in wrangler.jsonc has no database_id yet, and the workflow never creates a database or edits wrangler.jsonc. ` +
        `Run \`npm run deploy -- --env ${env}\` once from your machine and commit wrangler.jsonc.`,
    );
  if (firstDeploy) {
    const listed = await wrangler(["d1", "list", "--json", ...flag], { echo: false });
    if (listed.status !== 0) throw new Error(notReached("wrangler d1 list", listed));
    databaseId = databaseIdFrom(stdoutOf(listed), db.database_name);
    if (databaseId) log(`using the existing D1 database ${db.database_name} (${databaseId})`);
    else {
      log(`creating the D1 database ${db.database_name}`);
      const created = await wrangler(["d1", "create", db.database_name, ...flag], { echo: true });
      if (created.status !== 0) throw new Error(`wrangler d1 create ${db.database_name} failed:\n${tail(created.out)}`);
      // This script writes the id itself: whatever wrangler may have added to wrangler.jsonc is put back first.
      if (readFileSync(configPath, "utf8") !== original) writeFileSync(configPath, original);
      const again = await wrangler(["d1", "list", "--json", ...flag], { echo: false });
      databaseId = databaseIdFrom(stdoutOf(again), db.database_name) ?? /"database_id"\s*:\s*"([0-9a-f-]{36})"/.exec(created.out)?.[1];
      if (!databaseId)
        throw new Error(`created ${db.database_name}, but could not read its id; put it in wrangler.jsonc (env.${env} database_id) and run again`);
      createdDatabase = true;
    }
    writeFileSync(configPath, withEnvDatabaseId(original, env, databaseId));
    log(`wrangler.jsonc: env.${env} database_id = ${databaseId}`);
  } else log(`using the D1 database in wrangler.jsonc (${databaseId})`);

  // 2. A restore point, before anything changes a database that already held data.
  let bookmark;
  if (createdDatabase) log(`no restore point: ${db.database_name} was created by this run, so there is nothing to go back to`);
  else {
    const due = await handOverCheck({
      database: db.database_name,
      env,
      migrationsDir: db.migrations_dir ?? "migrations",
      table: db.migrations_table ?? "d1_migrations",
    });
    if (due)
      throw new Error(
        `the database hand-over is not done, so nothing was migrated or deployed:\n${due}\n` +
          "npm run adopt-database works on the top level of wrangler.jsonc: set the top level's database_name and database_id to " +
          `${db.database_name}'s for the hand-over, then put them back (README.md, "Take over the database")`,
      );
    const info = await wrangler(["d1", "time-travel", "info", db.database_name, ...flag, "--json"], { echo: false });
    bookmark = info.status === 0 ? bookmarkFrom(stdoutOf(info)) : undefined;
    if (!bookmark)
      throw new Error(
        `could not take a restore point of ${db.database_name} (wrangler d1 time-travel info ${info.status === 0 ? "printed no bookmark" : `exited ${info.status}`}), ` +
          `so nothing was migrated or deployed. Run npm run deploy again.\n${tail(info.out)}`,
      );
    for (const line of restoreLines(db.database_name, env, bookmark)) log(line);
  }

  // 3. The migrations, on the env's remote database.
  const migrated = await wrangler(["d1", "migrations", "apply", db.binding, "--remote", ...flag], { echo: true });
  if (migrated.status !== 0) throw new Error(`wrangler d1 migrations apply ${db.binding} --remote --env ${env} failed:\n${tail(migrated.out)}`);

  // 4. The generated secrets the env's Worker does not have yet. On its first deploy the Worker has none, so a failed list
  //    means none. On a later deploy it is never guessed (a new session secret would sign everyone out): stop, put nothing.
  const { generated, required } = secretsOf(example);
  let existing = [];
  if (generated.length > 0 || required.length > 0) {
    const listed = await wrangler(["secret", "list", "--format", "json", ...flag], { echo: false });
    const names = listed.status === 0 ? secretNamesFrom(stdoutOf(listed)) : undefined;
    if (names) existing = names;
    else if (!firstDeploy)
      throw new Error(
        `could not read the Worker's secrets (wrangler secret list ${listed.status === 0 ? "printed no JSON list" : `exited ${listed.status}`}); ` +
          `nothing was put or deployed, so the secrets already set are untouched. Run npm run deploy again.\n${tail(listed.out)}`,
      );
  }
  const missing = generated.filter((name) => !existing.includes(name));
  const skipped = generated.filter((name) => existing.includes(name));
  if (skipped.length > 0) log(`secrets already set, kept: ${skipped.join(", ")}`);
  const unset = required.filter((name) => !existing.includes(name));

  // 5. The deploy, with the new secrets in a temporary file removed straight after.
  let deployed;
  if (missing.length > 0) {
    log(`setting new random values for: ${missing.join(", ")}`);
    const dir = mkdtempSync(join(tmpdir(), "tangebricks-deploy-"));
    try {
      const file = join(dir, "secrets.json");
      writeFileSync(file, JSON.stringify(Object.fromEntries(missing.map((name) => [name, randomHex(32)]))), { mode: 0o600 });
      deployed = await wrangler(["deploy", ...flag, "--secrets-file", file], { echo: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else deployed = await wrangler(["deploy", ...flag], { echo: true });
  if (deployed.status !== 0) throw new Error(`wrangler deploy --env ${env} failed:\n${tail(deployed.out)}`);
  if (unset.length > 0) log(`still to set (the app needs them): ${unset.map((n) => `npx wrangler secret put ${n} --env ${env}`).join("; ")}`);
  if (bookmark) log(`restore point of ${db.database_name} before this deploy: --bookmark=${bookmark} (above)`);
  const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(deployed.out)?.[0];
  return { env, worker, databaseId, createdDatabase, bookmark, secretsPut: missing, secretsKept: skipped, unset, url };
}

/** Runs this app's own wrangler (no shell), echoing its output unless told not to, and collects it. */
function appWrangler(root) {
  return (args, { echo }) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], {
        cwd: root,
        env: process.env,
        // No input: wrangler then never stops to ask (and never edits wrangler.jsonc on its own).
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let stdout = "";
      const take = (stream, isStdout) => (chunk) => {
        const text = chunk.toString("utf8");
        out += text;
        if (isStdout) stdout += text;
        if (echo) stream.write(chunk);
      };
      child.stdout.on("data", take(process.stdout, true));
      child.stderr.on("data", take(process.stderr, false));
      child.on("error", (error) => done({ status: null, out: `${out}\n${error.message}`, stdout }));
      child.on("close", (status) => done({ status, out, stdout }));
    });
}

/**
 * The hand-over check on the env's database, with this app's adopt-database library (reads only): why a hand-over is
 * still due, or undefined. What it notes besides (a table no entity of this app has) goes to `log`.
 */
export function wranglerHandOverCheck(root, wrangler, log) {
  return async ({ database, env, migrationsDir, table }) => {
    const library = join(root, "scripts", "adopt-database.lib.mjs");
    if (!existsSync(library)) return "scripts/adopt-database.lib.mjs is missing, so the hand-over cannot be checked";
    const { adoptDatabase, migrationFiles, readEntities } = await import(pathToFileURL(library).href);
    const execute = async (sql) => {
      const run = await wrangler(["d1", "execute", database, "--remote", "--env", env, "--json", "--command", sql], { echo: false });
      const rows = run.status === 0 ? jsonArray(stdoutOf(run)) : undefined;
      if (!rows) throw new Error(notReached(`wrangler d1 execute ${database} --env ${env}`, run));
      return rows;
    };
    const lines = [];
    const result = await adoptDatabase({
      execute,
      files: migrationFiles(join(root, migrationsDir)),
      entities: readEntities(root),
      table,
      check: true,
      log: (line) => lines.push(line),
    });
    if (!result.ok) return lines.join("\n");
    for (const line of lines) if (line.startsWith("note:")) log(line);
    return undefined;
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const args = parseDeployArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`deploy: ${args.error}`);
    process.exitCode = 1;
  } else if (!existsSync(join(root, "node_modules", "wrangler"))) {
    console.error("deploy: wrangler is not installed here; run `npm install` first");
    process.exitCode = 1;
  } else {
    const wrangler = appWrangler(root);
    deploy({
      cwd: root,
      env: args.env,
      ci: args.ci,
      wrangler,
      randomHex: (bytes) => randomBytes(bytes).toString("hex"),
      log: (line) => console.log(`deploy: ${line}`),
      handOverCheck: wranglerHandOverCheck(root, wrangler, (line) => console.log(`deploy: ${line}`)),
    })
      .then((done) => console.log(`deploy: done, env ${done.env}${done.url ? `: ${done.url}` : ""}`))
      .catch((error) => {
        console.error(`deploy: ${error.message}`);
        process.exitCode = 1;
      });
  }
}
