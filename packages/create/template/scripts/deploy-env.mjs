// The environments of `npm run deploy` (story 4.30), for scripts/deploy.mjs: which env to deploy, the guard that keeps
// staging off production's database and Worker, writing an env's database id into wrangler.jsonc, and the Time Travel
// bookmark taken before a database is migrated. Plain Node, no dependencies.

/** The environments wrangler.jsonc has; `npm run deploy` with no --env deploys the first. */
export const ENVIRONMENTS = ["staging", "production"];
/** The env that only an explicit `--env production` deploys, and that every other env is guarded against. */
export const PRODUCTION = "production";
/** The database id a new app's wrangler.jsonc carries until that env's first deploy. */
export const DATABASE_ID_PLACEHOLDER = "REPLACE_AT_DEPLOY";
/** The steps for an app created before environments: add the two env blocks by hand. */
export const UPGRADE_STEPS = "https://github.com/tangebricks/tangebricks/blob/main/docs/how-changes-go-live.md#an-app-created-before-staging";
/** How long D1 Time Travel keeps a point to restore to (developers.cloudflare.com/d1/reference/time-travel, read 2026-12-21). */
export const RETENTION = "Time Travel keeps 7 days on Workers Free and 30 days on Workers Paid";

const USAGE = "usage: npm run deploy [-- --env staging|production] [--ci]   (no --env deploys staging)";

/** wrangler.jsonc as JSON (its comments are whole lines). */
export function readConfig(text) {
  return JSON.parse(blankComments(text));
}

/** The text with every whole-line comment turned into spaces, so offsets stay those of the file. */
function blankComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, (line) => " ".repeat(line.length));
}

/** `npm run deploy`'s arguments: { env, ci }, or { error } for anything it does not take. */
export function parseDeployArgs(argv) {
  let env = ENVIRONMENTS[0];
  let ci = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ci") ci = true;
    else if (arg === "--env") {
      if (argv[i + 1] === undefined) return { error: `--env needs a name\n${USAGE}` };
      env = argv[++i];
    } else if (arg.startsWith("--env=")) env = arg.slice("--env=".length);
    else return { error: `unknown argument ${arg}\n${USAGE}` };
  }
  if (!ENVIRONMENTS.includes(env)) return { error: `unknown env "${env}": this app deploys to ${ENVIRONMENTS.join(" or ")}\n${USAGE}` };
  return { env, ci };
}

const isPlaceholder = (id) => !id || id === DATABASE_ID_PLACEHOLDER;
/** An env's Worker name: its own `name`, else wrangler's `<top-level name>-<env>`. */
const workerName = (config, env) => config.env?.[env]?.name ?? `${config.name}-${env}`;

/**
 * What an env deploys: its Worker and its D1 database. Throws, before any wrangler call, when wrangler.jsonc has no env
 * blocks (an app created before environments), or lacks the env or its database.
 */
export function envTarget(config, env) {
  if (!config.env || typeof config.env !== "object" || Object.keys(config.env).length === 0)
    throw new Error(
      `wrangler.jsonc has no env blocks, so there is no staging or production to deploy to. Nothing was run. Add them by hand first: ${UPGRADE_STEPS}`,
    );
  for (const name of ENVIRONMENTS)
    if (!config.env[name]) throw new Error(`wrangler.jsonc has no env.${name}; it needs both ${ENVIRONMENTS.join(" and ")} (${UPGRADE_STEPS})`);
  const db = config.env[env].d1_databases?.[0];
  if (!db?.binding || !db.database_name) throw new Error(`wrangler.jsonc: env.${env} declares no D1 database (d1_databases[0] with binding and database_name)`);
  return { worker: workerName(config, env), db };
}

/**
 * The guard: a non-production env must not share production's database id (placeholders aside), database name or Worker
 * name, or a deploy to it would migrate or replace production. Each problem names both sides.
 */
export function guardProblems(config) {
  const problems = [];
  const prod = config.env?.[PRODUCTION];
  if (!prod) return problems;
  const prodDb = prod.d1_databases?.[0] ?? {};
  const prodWorker = workerName(config, PRODUCTION);
  // Routes and custom domains are inherited: an env without its own would deploy onto production's.
  const routesOf = (block) => block.routes ?? (block.route === undefined ? undefined : [block.route]);
  const topRoutes = routesOf(config);
  const prodRoutes = JSON.stringify(routesOf(prod) ?? topRoutes ?? null);
  for (const env of Object.keys(config.env)) {
    if (env === PRODUCTION) continue;
    const db = config.env[env].d1_databases?.[0] ?? {};
    if (!isPlaceholder(db.database_id) && db.database_id === prodDb.database_id)
      problems.push(`env.${env} binds database_id ${db.database_id}, the same as env.${PRODUCTION}'s database_id ${prodDb.database_id}`);
    if (db.database_name && db.database_name === prodDb.database_name)
      problems.push(`env.${env} names the database ${db.database_name}, the same as env.${PRODUCTION}'s database_name ${prodDb.database_name}`);
    const worker = workerName(config, env);
    if (worker === prodWorker) problems.push(`env.${env} deploys the Worker ${worker}, the same as env.${PRODUCTION}'s Worker ${prodWorker}`);
    const routes = routesOf(config.env[env]) ?? topRoutes;
    if (routes !== undefined && JSON.stringify(routes) === prodRoutes)
      problems.push(
        `env.${env} serves the routes ${JSON.stringify(routes)}, the same as env.${PRODUCTION}'s (a route at the top level is inherited: give each env its own)`,
      );
  }
  return problems;
}

/** The webhook gateway's local-only flag: with it set to "dev", unsigned webhooks are accepted. */
export const UNSIGNED_WEBHOOKS_FLAG = "PX_WEBHOOK_ALLOW_UNSIGNED";

/**
 * Why an env may not be deployed because of that flag, or undefined. Staging is as public as production: both answer
 * /api to anyone. `secretNames` are the secrets the env's Worker has; their values cannot be read, so the name is enough.
 */
export function unsignedWebhooksProblem(config, env, secretNames = []) {
  const why = `with it, env.${env}'s Worker would accept unsigned webhooks from anyone. Keep it in .dev.vars, for npm run dev only`;
  if (config.env?.[env]?.vars?.[UNSIGNED_WEBHOOKS_FLAG] === "dev") return `remove ${UNSIGNED_WEBHOOKS_FLAG} from env.${env}'s vars in wrangler.jsonc: ${why}`;
  if (secretNames.includes(UNSIGNED_WEBHOOKS_FLAG)) return `run \`npx wrangler secret delete ${UNSIGNED_WEBHOOKS_FLAG} --env ${env}\`: ${why}`;
  return undefined;
}

/** The offset just past the JSON value that starts at `i` (strings and nesting respected). */
function valueEnd(text, i) {
  if (!/["{[]/.test(text[i])) {
    // A number, true, false or null.
    let j = i;
    while (j < text.length && !/[\s,}\]]/.test(text[j])) j++;
    return j;
  }
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '"') {
      j++;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (depth === 0) return j + 1;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  throw new Error("wrangler.jsonc: unbalanced braces");
}

/** The offsets of the value of `key` in the object whose `{` is at `start`, or undefined. */
function memberSpan(text, start, key) {
  let j = start + 1;
  while (j < text.length) {
    while (/[\s,]/.test(text[j])) j++;
    if (text[j] === "}") return undefined;
    const keyEnd = valueEnd(text, j);
    const name = JSON.parse(text.slice(j, keyEnd));
    j = keyEnd;
    while (/[\s:]/.test(text[j])) j++;
    const end = valueEnd(text, j);
    if (name === key) return [j, end];
    j = end;
  }
  return undefined;
}

/**
 * wrangler.jsonc with `id` written as env.<env>'s database_id (in place of the placeholder), and nothing else changed:
 * the top level and every other env keep theirs. Throws, writing nothing, when that cannot be done exactly.
 */
export function withEnvDatabaseId(text, env, id) {
  const blank = blankComments(text);
  const root = blank.indexOf("{");
  const envs = root === -1 ? undefined : memberSpan(blank, root, "env");
  const block = envs && blank[envs[0]] === "{" ? memberSpan(blank, envs[0], env) : undefined;
  if (!block) throw new Error(`wrangler.jsonc: cannot find env.${env}`);
  const placeholder = /"database_id"\s*:\s*"REPLACE_AT_DEPLOY"/g;
  const inside = blank.slice(block[0], block[1]);
  const found = [...inside.matchAll(placeholder)];
  if (found.length !== 1)
    throw new Error(`wrangler.jsonc: env.${env} has ${found.length} placeholder database ids, not one; set its database_id to ${id} yourself`);
  const at = block[0] + found[0].index;
  const out = `${text.slice(0, at)}"database_id": "${id}"${text.slice(at + found[0][0].length)}`;
  // Only that env's database id changed.
  const before = readConfig(text);
  const after = readConfig(out);
  if (after.env?.[env]?.d1_databases?.[0]?.database_id !== id) throw new Error(`wrangler.jsonc: env.${env}'s database_id did not take ${id}`);
  after.env[env].d1_databases[0].database_id = before.env[env].d1_databases[0].database_id;
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`wrangler.jsonc: writing env.${env}'s database_id changed something else`);
  return out;
}

/** The bookmark in `wrangler d1 time-travel info --json` output (it may print a banner first), or undefined. */
export function bookmarkFrom(out) {
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;
  try {
    const parsed = JSON.parse(out.slice(start, end + 1));
    return typeof parsed?.bookmark === "string" && /^[A-Za-z0-9_-]+$/.test(parsed.bookmark) ? parsed.bookmark : undefined;
  } catch {
    return undefined;
  }
}

/** The lines printed with a bookmark: what it is and the command that restores the database to it. */
export function restoreLines(database, env, bookmark) {
  return [
    `restore point for ${database} (env ${env}), taken before the migrations: bookmark ${bookmark}`,
    `  to go back: npx wrangler d1 time-travel restore ${database} --env ${env} --bookmark=${bookmark}`,
    `  a restore overwrites the database in place (and prints a bookmark that undoes it); ${RETENTION}`,
  ];
}
