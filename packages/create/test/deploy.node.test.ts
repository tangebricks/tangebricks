// Stories 4.4 and 4.30: `npm run deploy` (template/scripts/deploy.mjs and deploy-env.mjs) against a stand-in wrangler.
// The stand-in keeps one account's D1 databases, one secret store per Worker, and Time Travel bookmarks. What this does
// not prove: that real wrangler takes these arguments and prints this JSON; `pnpm create:check` (a dry run per env) and
// scripts/create-live.ts (a live run, by the owner's approval) settle those.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

/** What a wrangler run resolves to in deploy.mjs: `out` is stdout and stderr together; JSON is read from `stdout`. */
interface WranglerRun {
  status: number | null;
  out: string;
  stdout?: string;
}
type Config = { name?: string; env?: Record<string, { name?: string; d1_databases?: Array<{ database_name?: string; database_id?: string }> }> };
interface Deployed {
  env: string;
  worker: string;
  databaseId: string;
  createdDatabase: boolean;
  bookmark?: string;
  secretsPut: string[];
  secretsKept: string[];
  unset: string[];
  url?: string;
}
type HandOverCheck = (target: { database: string; env: string; migrationsDir: string; table: string }) => Promise<string | undefined>;
// The scripts are plain Node with no types (every created app gets them as they are), so they are loaded by URL and typed here.
const { DATABASE_ID_PLACEHOLDER, databaseIdFrom, deploy, secretNamesFrom, secretsOf } = (await import(
  new URL("../template/scripts/deploy.mjs", import.meta.url).href
)) as {
  DATABASE_ID_PLACEHOLDER: string;
  secretsOf: (example: string) => { generated: string[]; required: string[] };
  databaseIdFrom: (out: string, name: string) => string | undefined;
  secretNamesFrom: (out: string) => string[] | undefined;
  deploy: (deps: {
    cwd: string;
    env?: string;
    ci?: boolean;
    wrangler: (args: string[], options: { echo: boolean }) => Promise<WranglerRun>;
    randomHex: (bytes: number) => string;
    log: (line: string) => void;
    handOverCheck: HandOverCheck;
  }) => Promise<Deployed>;
};
const { bookmarkFrom, guardProblems, parseDeployArgs, readConfig, withEnvDatabaseId } = (await import(
  new URL("../template/scripts/deploy-env.mjs", import.meta.url).href
)) as {
  bookmarkFrom: (out: string) => string | undefined;
  guardProblems: (config: Config) => string[];
  parseDeployArgs: (argv: string[]) => { env: string; ci: boolean; error?: undefined } | { error: string };
  readConfig: (text: string) => Config;
  withEnvDatabaseId: (text: string, env: string, id: string) => string;
};

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const db = (name: string, id = DATABASE_ID_PLACEHOLDER) => ({ binding: "DB", database_name: name, database_id: id, migrations_dir: "migrations" });
/** A created app's wrangler.jsonc: the top level for npm run dev, env.staging and env.production. */
function wranglerText(options: { staging?: Record<string, unknown>; production?: Record<string, unknown>; envs?: boolean } = {}): string {
  const top = { name: "shop", main: "src/index.ts", workers_dev: true, d1_databases: [db("shop")], ai: { binding: "AI" } };
  const env = {
    staging: { name: "shop-staging", d1_databases: [db("shop-staging")], ai: { binding: "AI" }, ...options.staging },
    production: { name: "shop", d1_databases: [db("shop")], ai: { binding: "AI" }, ...options.production },
  };
  const body = JSON.stringify(options.envs === false ? top : { ...top, env }, null, 2);
  return `// Ejected from Tangebricks x on 2026-12-21. This code is yours to edit.\n// a comment with "database_id": "REPLACE_AT_DEPLOY" in it\n${body}\n`;
}

const SECRETS = "# core-auth: required; generate one: openssl rand -hex 32\nBETTER_AUTH_SECRET=\n\n# x: optional\nOPT=\n";
function app(options: { text?: string; example?: string } = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), "create-deploy-"));
  roots.push(cwd);
  writeFileSync(join(cwd, "wrangler.jsonc"), options.text ?? wranglerText());
  writeFileSync(join(cwd, ".dev.vars.example"), options.example ?? SECRETS);
  return cwd;
}
const config = (cwd: string) => readConfig(readFileSync(join(cwd, "wrangler.jsonc"), "utf8"));
const envDbId = (cwd: string, env: string) => config(cwd).env?.[env]?.d1_databases?.[0]?.database_id;

/** A stand-in wrangler: one account's databases, each Worker's secrets (by env), Time Travel bookmarks. */
function account(options: { loggedIn?: boolean; databases?: Array<{ name: string; uuid: string }>; timeTravel?: WranglerRun } = {}) {
  const databases = [...(options.databases ?? [])];
  const secrets = new Map<string, Map<string, string>>();
  const ran: string[][] = [];
  let bookmarks = 0;
  const wrangler = async (args: string[]): Promise<WranglerRun> => {
    ran.push(args);
    if (options.loggedIn === false) return { status: 1, out: "Not logged in." };
    const env = args[args.indexOf("--env") + 1] ?? "(none)";
    const cmd = args.slice(0, 2).join(" ");
    // Like wrangler: the JSON on stdout, a warning (with brackets) on stderr; `out` has both.
    const warning = "▲ [WARNING] Processing wrangler.jsonc configuration: [x] something\n";
    if (cmd === "d1 list") {
      const stdout = `banner\n${JSON.stringify(databases)}\n`;
      return { status: 0, out: warning + stdout, stdout };
    }
    if (cmd === "d1 create") {
      const uuid = `0000000${databases.length}-0000-4000-8000-000000000000`;
      databases.push({ name: args[2]!, uuid });
      return { status: 0, out: `Created ${args[2]}\n"database_id": "${uuid}"` };
    }
    if (cmd === "d1 time-travel") {
      if (options.timeTravel) return options.timeTravel;
      if (!databases.some((d) => d.name === args[3])) return { status: 1, out: `no database ${args[3]}` };
      const stdout = `${JSON.stringify({ bookmark: `0000000${++bookmarks}-00000000-00004f6d-abcd`, timestamp: "2026-12-21T00:00:00Z" })}\n`;
      return { status: 0, out: warning + stdout, stdout };
    }
    if (cmd === "d1 migrations") return { status: 0, out: "applied" };
    if (cmd === "secret list") {
      const worker = secrets.get(env);
      if (!worker) return { status: 1, out: "no such Worker" };
      const stdout = JSON.stringify([...worker.keys()].map((name) => ({ name, type: "secret_text" })));
      return { status: 0, out: warning + stdout, stdout };
    }
    if (args[0] === "deploy") {
      const worker = secrets.get(env) ?? new Map<string, string>();
      secrets.set(env, worker);
      const file = args.indexOf("--secrets-file");
      if (file >= 0) for (const [k, v] of Object.entries(JSON.parse(readFileSync(args[file + 1]!, "utf8")) as Record<string, string>)) worker.set(k, v);
      return { status: 0, out: `Uploaded\n  https://shop-${env}.example-sub.workers.dev\n` };
    }
    return { status: 1, out: `unknown ${args.join(" ")}` };
  };
  return { databases, secrets, ran, wrangler };
}
const noHandOver: HandOverCheck = async () => undefined;
const hex = (bytes: number) => "ab".repeat(bytes);
/** A wrangler call's command: `deploy`, or its first two words (`d1 create`). */
const step = (args: string[]) => (args[0] === "deploy" ? "deploy" : args.slice(0, 2).join(" "));
/** Whether any wrangler call that changes something ran. */
const mutated = (ran: string[][]) => ran.some((a) => ["d1 create", "d1 migrations", "d1 execute", "secret put", "deploy"].includes(step(a)));

describe("story 4.30: npm run deploy, per env, against a stand-in wrangler", () => {
  test("first staging deploy: creates shop-staging, writes its id into env.staging only, no bookmark, --env staging on every call", async () => {
    const cwd = app();
    const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    const acct = account();
    const lines: string[] = [];
    const done = await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: (l) => lines.push(l), handOverCheck: noHandOver });
    expect(done).toMatchObject({ env: "staging", worker: "shop-staging", createdDatabase: true, bookmark: undefined, secretsPut: ["BETTER_AUTH_SECRET"] });
    expect(acct.databases.map((d) => d.name)).toEqual(["shop-staging"]);
    expect(envDbId(cwd, "staging")).toBe(done.databaseId);
    expect(envDbId(cwd, "production")).toBe(DATABASE_ID_PLACEHOLDER);
    expect(config(cwd).env).toBeDefined();
    const after = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    // Only that one id changed: the comment and the top level keep their placeholder.
    expect(after.replace(done.databaseId, DATABASE_ID_PLACEHOLDER)).toBe(before);
    expect(acct.ran.map(step)).toEqual(["d1 list", "d1 create", "d1 list", "d1 migrations", "secret list", "deploy"]);
    for (const args of acct.ran) expect(args.slice(args.indexOf("--env"), args.indexOf("--env") + 2), args.join(" ")).toEqual(["--env", "staging"]);
    expect(acct.ran.find((a) => a[1] === "migrations")).toEqual(["d1", "migrations", "apply", "DB", "--remote", "--env", "staging"]);
    expect(lines.join("\n")).toContain("no restore point: shop-staging was created by this run");
  });

  test("later staging deploy: hand-over check, then a bookmark printed with the restore command, before the migrations", async () => {
    const cwd = app();
    const acct = account();
    const checked: string[] = [];
    const handOverCheck: HandOverCheck = async (t) => {
      checked.push(`${t.database} ${t.env} ${t.migrationsDir} ${t.table}`);
      return undefined;
    };
    await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck });
    expect(checked).toEqual([]);
    acct.ran.length = 0;
    const lines: string[] = [];
    const done = await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: (l) => lines.push(l), handOverCheck });
    expect(checked).toEqual(["shop-staging staging migrations d1_migrations"]);
    expect(done).toMatchObject({ createdDatabase: false, secretsPut: [], secretsKept: ["BETTER_AUTH_SECRET"] });
    expect(done.bookmark).toMatch(/^0000000\d-/);
    expect(acct.ran.map(step)).toEqual(["d1 time-travel", "d1 migrations", "secret list", "deploy"]);
    expect(acct.ran[0]).toEqual(["d1", "time-travel", "info", "shop-staging", "--env", "staging", "--json"]);
    const text = lines.join("\n");
    expect(text).toContain(`npx wrangler d1 time-travel restore shop-staging --env staging --bookmark=${done.bookmark}`);
    expect(text).toMatch(/7 days on Workers Free and 30 days on Workers Paid/);
  });

  test("production: only with --env production; it migrates shop and never names staging's database", async () => {
    const cwd = app();
    const acct = account();
    await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    const stagingId = envDbId(cwd, "staging")!;
    acct.ran.length = 0;
    const first = await deploy({ cwd, env: "production", wrangler: acct.wrangler, randomHex: () => "prod", log: () => {}, handOverCheck: noHandOver });
    expect(first).toMatchObject({ env: "production", worker: "shop", createdDatabase: true });
    expect(first.databaseId).not.toBe(stagingId);
    expect(envDbId(cwd, "staging")).toBe(stagingId);
    // Each env's Worker has its own generated secrets.
    expect(acct.secrets.get("staging")?.get("BETTER_AUTH_SECRET")).toBe(hex(32));
    expect(acct.secrets.get("production")?.get("BETTER_AUTH_SECRET")).toBe("prod");
    acct.ran.length = 0;
    const lines: string[] = [];
    const second = await deploy({ cwd, env: "production", wrangler: acct.wrangler, randomHex: hex, log: (l) => lines.push(l), handOverCheck: noHandOver });
    expect(second.bookmark).toBeDefined();
    expect(lines.join("\n")).toContain(`npx wrangler d1 time-travel restore shop --env production --bookmark=${second.bookmark}`);
    for (const args of acct.ran) {
      expect(args.join(" ")).not.toContain("shop-staging");
      expect(args.join(" ")).not.toContain(stagingId);
      expect(args).toContain("production");
    }
  });

  test("no --env deploys staging; --env production is the only way to production", () => {
    expect(parseDeployArgs([])).toEqual({ env: "staging", ci: false });
    expect(parseDeployArgs(["--env", "production"])).toEqual({ env: "production", ci: false });
    expect(parseDeployArgs(["--env=production", "--ci"])).toEqual({ env: "production", ci: true });
    expect(parseDeployArgs(["--production"])).toMatchObject({ error: expect.stringContaining("unknown argument --production") });
    expect(parseDeployArgs(["--env"])).toMatchObject({ error: expect.stringContaining("--env needs a name") });
  });

  test("an unknown env, and a wrangler.jsonc with no env blocks, are refused before any wrangler call", async () => {
    for (const env of ["prod", "preview", ""]) {
      const acct = account();
      await expect(deploy({ cwd: app(), env, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
        /unknown env/,
      );
      expect(acct.ran).toEqual([]);
    }
    const acct = account();
    const cwd = app({ text: wranglerText({ envs: false }) });
    const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    await expect(deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
      /no env blocks[\s\S]*how-changes-go-live\.md#an-app-created-before-staging/,
    );
    expect(acct.ran).toEqual([]);
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
  });

  test("time-travel info failing on an existing database: no migration, no deploy", async () => {
    const cwd = app();
    await deploy({ cwd, wrangler: account().wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    const failures: WranglerRun[] = [
      { status: 1, out: "Authentication error [code: 10000]" },
      { status: 0, out: "no json here", stdout: "no json here" },
      { status: 0, out: '{"timestamp":"x"}', stdout: '{"timestamp":"x"}' },
    ];
    for (const timeTravel of failures) {
      const acct = account({ databases: [{ name: "shop-staging", uuid: envDbId(cwd, "staging")! }], timeTravel });
      await expect(deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
        /could not take a restore point of shop-staging[\s\S]*nothing was migrated or deployed/,
      );
      expect(acct.ran.map(step)).toEqual(["d1 time-travel"]);
    }
  });

  test("a hand-over still due stops before the bookmark, the migrations and the deploy", async () => {
    const cwd = app();
    await deploy({ cwd, wrangler: account().wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    const acct = account({ databases: [{ name: "shop-staging", uuid: envDbId(cwd, "staging")! }] });
    await expect(
      deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: async () => "the hand-over is due: 3 migration(s)" }),
    ).rejects.toThrow(/hand-over is not done[\s\S]*3 migration/);
    expect(acct.ran).toEqual([]);
  });

  test("a database found by name on the first deploy existed before: it gets the hand-over check and a bookmark", async () => {
    const cwd = app();
    const acct = account({ databases: [{ name: "shop-staging", uuid: "11111111-1111-4111-8111-111111111111" }] });
    const done = await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    expect(done).toMatchObject({ databaseId: "11111111-1111-4111-8111-111111111111", createdDatabase: false });
    expect(done.bookmark).toBeDefined();
    expect(acct.ran.some((a) => a[1] === "create")).toBe(false);
  });

  test("the guard: staging on production's database id, database name or Worker name is refused before any change", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const cases: Array<[string, Parameters<typeof wranglerText>[0], RegExp]> = [
      [
        "database_id",
        { staging: { d1_databases: [db("shop-staging", id)] }, production: { d1_databases: [db("shop", id)] } },
        /binds database_id 2222.*same as env\.production's database_id 2222/,
      ],
      ["database_name", { staging: { d1_databases: [db("shop")] } }, /names the database shop, the same as env\.production's database_name shop/],
      ["Worker name", { staging: { name: "shop" } }, /deploys the Worker shop, the same as env\.production's Worker shop/],
    ];
    for (const [what, options, message] of cases) {
      for (const env of ["staging", "production"]) {
        const acct = account();
        const cwd = app({ text: wranglerText(options) });
        const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
        await expect(
          deploy({ cwd, env, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver }),
          `${what} (${env})`,
        ).rejects.toThrow(message);
        expect(mutated(acct.ran), what).toBe(false);
        expect(acct.ran, what).toEqual([]);
        expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
      }
    }
    // A route at the top level is inherited by both envs: staging would serve production's traffic.
    const routed = readConfig(wranglerText());
    expect(guardProblems({ ...routed, routes: [{ pattern: "shop.example.com", custom_domain: true }] } as Config)).toEqual([
      `env.staging serves the routes [{"pattern":"shop.example.com","custom_domain":true}], the same as env.production's (a route at the top level is inherited: give each env its own)`,
    ]);
    const own = { ...routed, env: { staging: { ...routed.env!.staging, routes: ["staging.example.com/*"] }, production: routed.env!.production } };
    expect(guardProblems({ ...own, routes: ["shop.example.com/*"] } as Config)).toEqual([]);
    // Placeholders on both sides are not a shared id.
    expect(guardProblems(readConfig(wranglerText()))).toEqual([]);
    // An env without its own name deploys wrangler's <name>-<env>.
    expect(guardProblems({ name: "shop", env: { staging: {}, production: {} } })).toEqual([]);
  });

  test("story 14.2: PX_WEBHOOK_ALLOW_UNSIGNED=dev in an env's vars is refused before any wrangler call; the top level (npm run dev) keeps it", async () => {
    const vars = { PX_WEBHOOK_ALLOW_UNSIGNED: "dev" };
    for (const env of ["staging", "production"]) {
      const acct = account();
      const run = deploy({
        cwd: app({ text: wranglerText({ [env]: { vars } }) }),
        env,
        wrangler: acct.wrangler,
        randomHex: hex,
        log: () => {},
        handOverCheck: noHandOver,
      });
      await expect(run).rejects.toThrow(new RegExp(`nothing was migrated or deployed: remove PX_WEBHOOK_ALLOW_UNSIGNED from env\\.${env}'s vars`));
      expect(acct.ran).toEqual([]);
    }
    // Set for the other env, set to something else, or set at the top level only: this env's Worker does not get the flag.
    const topLevel = `${wranglerText().replace('"workers_dev": true', '"workers_dev": true,\n  "vars": { "PX_WEBHOOK_ALLOW_UNSIGNED": "dev" }')}`;
    expect(topLevel).toContain('"PX_WEBHOOK_ALLOW_UNSIGNED": "dev"');
    for (const text of [wranglerText({ production: { vars } }), wranglerText({ staging: { vars: { PX_WEBHOOK_ALLOW_UNSIGNED: "" } } }), topLevel])
      await deploy({ cwd: app({ text }), wrangler: account().wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
  });

  test("story 14.2: a Worker with a secret of that name is refused before the migrations; an unreadable list stops a later deploy", async () => {
    const cwd = app({ example: `${SECRETS}\n# PX_WEBHOOK_ALLOW_UNSIGNED=\n` });
    const acct = account();
    const run = (wrangler: typeof acct.wrangler) => deploy({ cwd, wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    // The first deploy has no Worker to list, and goes through; so does a later one without the secret.
    await run(acct.wrangler);
    await run(acct.wrangler);
    acct.secrets.get("staging")!.set("PX_WEBHOOK_ALLOW_UNSIGNED", "dev");
    acct.ran.length = 0;
    await expect(run(acct.wrangler)).rejects.toThrow(
      /nothing was migrated or deployed: run `npx wrangler secret delete PX_WEBHOOK_ALLOW_UNSIGNED --env staging`/,
    );
    expect(acct.ran.map(step)).toEqual(["secret list"]);
    acct.ran.length = 0;
    const failing = async (args: string[]) => (args[0] === "secret" ? { status: 1, out: "Authentication error" } : acct.wrangler(args));
    await expect(run(failing)).rejects.toThrow(/could not check the Worker's secrets[\s\S]*Authentication error/);
    expect(mutated(acct.ran)).toBe(false);
  });

  test("--ci (the workflow): a placeholder id is refused; no database is created and wrangler.jsonc is untouched", async () => {
    const acct = account();
    const cwd = app();
    const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    await expect(deploy({ cwd, ci: true, wrangler: acct.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
      /env\.staging in wrangler\.jsonc has no database_id yet[\s\S]*npm run deploy -- --env staging/,
    );
    expect(acct.ran).toEqual([]);
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
    // With the id committed, the workflow's deploy runs: bookmark, migrations, deploy; no d1 create, no file change.
    await deploy({ cwd, wrangler: account().wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    const committed = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    const ci = account({ databases: [{ name: "shop-staging", uuid: envDbId(cwd, "staging")! }] });
    ci.secrets.set("staging", new Map([["BETTER_AUTH_SECRET", "kept"]]));
    await deploy({ cwd, ci: true, wrangler: ci.wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    expect(ci.ran.map(step)).toEqual(["d1 time-travel", "d1 migrations", "secret list", "deploy"]);
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(committed);
  });

  test("required secrets still unset are listed with their --env", async () => {
    const cwd = app({ example: "# x: required\nSOME_API_KEY=\n" });
    const lines: string[] = [];
    const done = await deploy({ cwd, env: "production", wrangler: account().wrangler, randomHex: hex, log: (l) => lines.push(l), handOverCheck: noHandOver });
    expect(done.unset).toEqual(["SOME_API_KEY"]);
    expect(lines.join("\n")).toContain("npx wrangler secret put SOME_API_KEY --env production");
  });

  test("withEnvDatabaseId writes one env's id and nothing else, or refuses", () => {
    const text = wranglerText();
    const out = withEnvDatabaseId(text, "production", "33333333-3333-4333-8333-333333333333");
    expect(readConfig(out).env?.production?.d1_databases?.[0]?.database_id).toBe("33333333-3333-4333-8333-333333333333");
    expect(readConfig(out).env?.staging?.d1_databases?.[0]?.database_id).toBe(DATABASE_ID_PLACEHOLDER);
    expect(out.replace("33333333-3333-4333-8333-333333333333", DATABASE_ID_PLACEHOLDER)).toBe(text);
    expect(() => withEnvDatabaseId(out, "production", "x")).toThrow(/0 placeholder database ids/);
    expect(() => withEnvDatabaseId(wranglerText({ envs: false }), "staging", "x")).toThrow(/cannot find env\.staging/);
  });

  test("bookmarkFrom reads time-travel info's JSON after a banner, and nothing else", () => {
    expect(bookmarkFrom('banner\n{"bookmark":"00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683","timestamp":"t"}')).toBe(
      "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683",
    );
    expect(bookmarkFrom("not json")).toBeUndefined();
    expect(bookmarkFrom('{"bookmark":"a b; rm -rf"}')).toBeUndefined();
  });
});

describe("story 4.4: npm run deploy, as before, now per env", () => {
  test("a later deploy whose secret list fails stops before putting anything: the set secrets are never replaced", async () => {
    const cwd = app();
    const acct = account();
    await deploy({ cwd, wrangler: acct.wrangler, randomHex: () => "first", log: () => {}, handOverCheck: noHandOver });
    const failures: WranglerRun[] = [
      { status: 1, out: "Authentication error [code: 10000]" },
      { status: 0, out: "▲ [WARNING] x [y]\nnot json", stdout: "not json" },
    ];
    for (const failure of failures) {
      acct.ran.length = 0;
      const wrangler = async (args: string[]) => (args[0] === "secret" ? failure : acct.wrangler(args));
      await expect(deploy({ cwd, wrangler, randomHex: () => "second", log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
        /could not read the Worker's secrets[\s\S]*nothing was put/,
      );
      expect(acct.ran.some((a) => a[0] === "deploy")).toBe(false);
      expect(acct.secrets.get("staging")?.get("BETTER_AUTH_SECRET")).toBe("first");
    }
  });

  test("wrangler editing wrangler.jsonc during d1 create is undone; the id is written once", async () => {
    const cwd = app();
    const acct = account();
    const wrangler = async (args: string[]) => {
      if (args[1] === "create") writeFileSync(join(cwd, "wrangler.jsonc"), "// edited by wrangler\n{}\n");
      return acct.wrangler(args);
    };
    const done = await deploy({ cwd, wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver });
    const text = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    expect(text).not.toContain("edited by wrangler");
    expect(text.split(done.databaseId).length - 1).toBe(1);
  });

  test("not logged in, or several accounts: it stops before anything, with wrangler's words, login and CLOUDFLARE_ACCOUNT_ID", async () => {
    const cwd = app();
    const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    await expect(deploy({ cwd, wrangler: account({ loggedIn: false }).wrangler, randomHex: hex, log: () => {}, handOverCheck: noHandOver })).rejects.toThrow(
      /wrangler said:\nNot logged in\.[\s\S]*npx wrangler login[\s\S]*CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
  });

  test("the parsers read wrangler's JSON after a banner", () => {
    expect(databaseIdFrom('x\n[{"name":"a","uuid":"u1"},{"name":"b","uuid":"u2"}]', "b")).toBe("u2");
    expect(databaseIdFrom("not json", "b")).toBeUndefined();
    expect(secretNamesFrom('[{"name":"A","type":"secret_text"}]')).toEqual(["A"]);
    expect(secretNamesFrom("[]")).toEqual([]);
    expect(secretNamesFrom("not json")).toBeUndefined();
    expect(secretsOf("# a: required; generate one: x\nA=\n# b: required\nB=\n# c: optional\nC=\n")).toEqual({ generated: ["A"], required: ["B"] });
  });
});
