// Story 4.4: `npm create @tangebricks`, offline. createApp and the command run on a small hand-made template folder (the
// I/O matrix rows DEFAULT, PICK_PRESET, NON_EMPTY_DIR, NO_DIR, BAD_NAME, NO_INSTALL, INSTALL_FAILS); the deploy script
// the templates carry runs against a stand-in wrangler (DEPLOY_RERUN); the real templates are baked from this repository.
// What this does not prove: that npm installs the app from a registry, that it type-checks, builds and answers /readyz
// under `npm run dev`, and that a real deploy works; `pnpm create:check` and scripts/create-live.ts settle those.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { publishList } from "../../cli/src/publish-list.ts";
import { APP_NAME_PLACEHOLDER, DEFAULT_PRESET, LOCAL_RATE_LIMIT_BUCKETS, USAGE, appName, createApp, devVars, nextSteps, parseArgs } from "../src/index.ts";
import type { TemplateIndex } from "../src/index.ts";
import { main } from "../src/bin.ts";
import type { Io } from "../src/bin.ts";
import { OFFERED_PRESETS, agentAccessBrickProblems, bakeTemplate, storedPath } from "../scripts/build-templates.ts";

/** What a wrangler run resolves to in deploy.mjs: `out` is stdout and stderr together; JSON is read from `stdout`. */
interface WranglerRun {
  status: number | null;
  out: string;
  stdout?: string;
}
// deploy.mjs is plain Node with no types (every created app gets only that file), so it is loaded by URL and typed here.
const { DATABASE_ID_PLACEHOLDER, databaseIdFrom, deploy, secretNamesFrom, secretsOf } = (await import(
  new URL("../template/scripts/deploy.mjs", import.meta.url).href
)) as {
  DATABASE_ID_PLACEHOLDER: string;
  secretsOf: (example: string) => { generated: string[]; required: string[] };
  databaseIdFrom: (out: string, name: string) => string | undefined;
  secretNamesFrom: (out: string) => string[] | undefined;
  deploy: (deps: {
    cwd: string;
    wrangler: (args: string[], options: { echo: boolean }) => Promise<WranglerRun>;
    randomHex: (bytes: number) => string;
    log: (line: string) => void;
  }) => Promise<{ databaseId: string; createdDatabase: boolean; secretsPut: string[]; secretsKept: string[]; unset: string[]; url?: string }>;
};

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const roots: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const WRANGLER = (name: string, id = DATABASE_ID_PLACEHOLDER) =>
  [
    "// Ejected from Tangebricks x on 2026-12-02. This code is yours to edit.",
    "// database_id is filled in by `npm run deploy` the first time.",
    "{",
    `  "name": "${name}",`,
    '  "main": "src/index.ts",',
    '  "d1_databases": [',
    "    {",
    '      "binding": "DB",',
    `      "database_name": "${name}",`,
    `      "database_id": "${id}",`,
    '      "migrations_dir": "migrations"',
    "    }",
    "  ]",
    "}",
    "",
  ].join("\n");

/** A template folder with two presets, the second needing a secret the app does not generate. */
function templates(): string {
  const dir = scratch("create-templates-");
  const files = (preset: string): Record<string, string> => ({
    "package.json": `${JSON.stringify({ name: APP_NAME_PLACEHOLDER, dependencies: { "@tangebricks/sdk": "0.0.0" } }, null, 2)}\n`,
    "wrangler.jsonc": WRANGLER(APP_NAME_PLACEHOLDER),
    "README.md": `# ${APP_NAME_PLACEHOLDER}\n\nnpx wrangler d1 migrations list ${APP_NAME_PLACEHOLDER} --remote\n`,
    ".gitignore": "node_modules/\n.dev.vars\n",
    ".github/workflows/deploy.yml": "name: Deploy\n",
    "src/index.ts": `export default { name: "${APP_NAME_PLACEHOLDER}" }; // ${preset}\n`,
  });
  const index: TemplateIndex = { presets: [] };
  for (const [name, required] of [
    [DEFAULT_PRESET, []],
    ["b2b-workspace-app", ["SOME_API_KEY"]],
  ] as const) {
    const stored: Record<string, string> = {};
    for (const [path, text] of Object.entries(files(name))) {
      const rel = `${name}/${storedPath(path)}`;
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
      stored[path] = rel;
    }
    index.presets.push({
      name,
      description: `the ${name} app`,
      files: stored,
      generatedSecrets: ["BETTER_AUTH_SECRET"],
      requiredSecrets: [...required],
      packages: { "@tangebricks/sdk": "0.0.0" },
    });
  }
  writeFileSync(join(dir, "presets.json"), JSON.stringify(index));
  return dir;
}

const hex = (bytes: number) => "ab".repeat(bytes);
/** A .dev.vars file's NAME=value lines (a single-quoted value unquoted), as wrangler dev reads them. */
function parseDevVars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^'(.*)'$/, "$1");
  }
  return out;
}

describe("story 4.4: arguments and names", () => {
  test("flags: --preset (both spellings), --yes, --no-install, --help; anything else is refused", () => {
    expect(parseArgs(["my-app"])).toEqual({ dir: "my-app", yes: false, install: true, help: false });
    expect(parseArgs(["my-app", "--preset", "b2b-workspace-app", "-y", "--no-install"])).toEqual({
      dir: "my-app",
      preset: "b2b-workspace-app",
      yes: true,
      install: false,
      help: false,
    });
    expect(parseArgs(["--preset=b2b-workspace-app", "x"])).toMatchObject({ dir: "x", preset: "b2b-workspace-app" });
    expect(parseArgs(["-h"])).toMatchObject({ help: true });
    expect(parseArgs(["--preset"])).toBe("--preset needs a name");
    expect(parseArgs(["--vendor"])).toBe("unknown option --vendor");
    expect(parseArgs(["a", "b"])).toBe("unexpected argument b");
  });

  test("BAD_NAME: a folder name becomes a valid lowercase Worker name", () => {
    expect(appName("my-app")).toBe("my-app");
    expect(appName("My App!")).toBe("my-app");
    expect(appName("__Shop__v2.0")).toBe("shop-v2-0");
    expect(appName("---")).toBe("tangebricks-app");
    expect(appName("Ünïcode")).toBe("n-code");
    const long = appName(`${"a".repeat(62)}-b`);
    expect(long).toBe("a".repeat(62));
    expect(appName("x".repeat(80))).toHaveLength(63);
  });

  test(".dev.vars: a random value for each generated secret, the required ones listed empty", () => {
    const text = devVars({ generatedSecrets: ["BETTER_AUTH_SECRET"], requiredSecrets: ["SOME_API_KEY"] }, hex);
    expect(text).toContain(`BETTER_AUTH_SECRET=${"ab".repeat(32)}\n`);
    expect(text).toContain("# Required, fill in:\nSOME_API_KEY=\n");
    expect(devVars({ generatedSecrets: [], requiredSecrets: [] }, hex)).not.toContain("Required");
  });

  test("story 4.19: .dev.vars opens the outbox, prints sign-in codes and raises every core-auth limit, locally", () => {
    const vars = parseDevVars(devVars({ generatedSecrets: ["BETTER_AUTH_SECRET"], requiredSecrets: [] }, hex));
    expect(vars.POC_ACCESS_KEY!.length).toBeGreaterThanOrEqual(16);
    expect(vars.PX_DEV_PRINT_SIGNIN_CODES).toBe("true");
    const limits = JSON.parse(vars.PX_RATE_LIMITS!) as Record<string, { limit: number; windowSeconds: number }>;
    const manifest = JSON.parse(readFileSync(join(repoRoot, "bricks", "core-auth", "brick.manifest.json"), "utf8")) as {
      rateLimits: Array<{ bucket: string; limit: number }>;
    };
    expect(new Set(Object.keys(limits))).toEqual(new Set(manifest.rateLimits.map((r) => r.bucket)));
    expect([...LOCAL_RATE_LIMIT_BUCKETS].sort()).toEqual(Object.keys(limits).sort());
    for (const rule of manifest.rateLimits) expect(limits[rule.bucket]!.limit, rule.bucket).toBeGreaterThan(rule.limit);
  });

  test("the next steps name npm run dev and npm run deploy, and npm install first when it did not run", () => {
    const steps = nextSteps({ folder: "/w/my app", cwd: "/w", installed: false, requiredSecrets: ["SOME_API_KEY"], payments: true });
    expect(steps).toContain('cd "my app"');
    expect(steps).toMatch(/npm install[\s\S]*npm run dev[\s\S]*npx wrangler login[\s\S]*npm run deploy/);
    expect(steps).toContain("npx wrangler secret put SOME_API_KEY");
    expect(steps).toContain("Payments are in beta");
    const plain = nextSteps({ folder: "/w/a", cwd: "/w", installed: true, requiredSecrets: [], payments: false });
    expect(plain).not.toContain("npm install");
    expect(plain).not.toContain("Payments");
  });
});

describe("story 4.4: createApp", () => {
  test("DEFAULT: the default preset, named after the folder, .dev.vars generated, npm install run", () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    const installs: string[] = [];
    const lines: string[] = [];
    const result = createApp({
      dir: "shop",
      cwd,
      templatesDir: tpl,
      randomHex: hex,
      runInstall: (f) => (installs.push(f), { status: 0 }),
      log: (l) => lines.push(l),
    });
    expect(result).toMatchObject({ ok: true, name: "shop", renamed: false, preset: DEFAULT_PRESET, installed: true });
    const folder = join(cwd, "shop");
    expect(installs).toEqual([folder]);
    expect(JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).name).toBe("shop");
    expect(readFileSync(join(folder, "wrangler.jsonc"), "utf8")).toContain('"database_name": "shop"');
    expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# shop\n\nnpx wrangler d1 migrations list shop --remote\n");
    // only the named files get the name; other files are written as they are
    expect(readFileSync(join(folder, "src", "index.ts"), "utf8")).toContain(APP_NAME_PLACEHOLDER);
    expect(readFileSync(join(folder, ".gitignore"), "utf8")).toContain(".dev.vars");
    expect(existsSync(join(folder, ".github", "workflows", "deploy.yml"))).toBe(true);
    expect(readFileSync(join(folder, ".dev.vars"), "utf8")).toContain(`BETTER_AUTH_SECRET=${"ab".repeat(32)}`);
    // Story 4.19: the local-only settings are in .dev.vars and nowhere a deploy reads.
    expect(Object.keys(parseDevVars(readFileSync(join(folder, ".dev.vars"), "utf8")))).toEqual(
      expect.arrayContaining(["POC_ACCESS_KEY", "PX_DEV_PRINT_SIGNIN_CODES", "PX_RATE_LIMITS"]),
    );
    for (const file of ["wrangler.jsonc", "package.json"]) {
      for (const name of ["PX_DEV_PRINT_SIGNIN_CODES", "PX_RATE_LIMITS"]) expect(readFileSync(join(folder, file), "utf8"), file).not.toContain(name);
    }
    expect(result.ok && result.steps).toMatch(/npm run dev[\s\S]*npm run deploy/);
  });

  test("PICK_PRESET: a named preset is used; an unknown one writes nothing and lists the offered presets", () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    const picked = createApp({ dir: "b2b", preset: "b2b-workspace-app", cwd, templatesDir: tpl, install: false, log: () => {} });
    expect(picked).toMatchObject({ ok: true, preset: "b2b-workspace-app" });
    expect(readFileSync(join(cwd, "b2b", "src", "index.ts"), "utf8")).toContain("// b2b-workspace-app");
    expect(picked.ok && picked.steps).toContain("npx wrangler secret put SOME_API_KEY");
    const unknown = createApp({ dir: "x", preset: "marketplace", cwd, templatesDir: tpl, log: () => {} });
    expect(unknown).toEqual({ ok: false, error: `unknown preset "marketplace"; the presets are: ${DEFAULT_PRESET}, b2b-workspace-app` });
    expect(existsSync(join(cwd, "x"))).toBe(false);
  });

  test("NON_EMPTY_DIR: a folder with files is refused, naming it, and nothing is written; an empty one is used", () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    mkdirSync(join(cwd, "taken"));
    writeFileSync(join(cwd, "taken", "notes.txt"), "mine");
    const result = createApp({ dir: "taken", cwd, templatesDir: tpl, runInstall: () => ({ status: 0 }), log: () => {} });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(join(cwd, "taken"));
    expect(readdirSync(join(cwd, "taken"))).toEqual(["notes.txt"]);
    mkdirSync(join(cwd, "empty"));
    expect(createApp({ dir: "empty", cwd, templatesDir: tpl, install: false, log: () => {} }).ok).toBe(true);
  });

  test("BAD_NAME: the sanitised name is used and shown", () => {
    const lines: string[] = [];
    const cwd = scratch("create-cwd-");
    const result = createApp({ dir: "My Shop", cwd, templatesDir: templates(), install: false, log: (l) => lines.push(l) });
    expect(result).toMatchObject({ ok: true, name: "my-shop", renamed: true });
    expect(lines.join("\n")).toContain('Created my-shop (the Worker name made from "My Shop")');
    expect(readFileSync(join(cwd, "My Shop", "wrangler.jsonc"), "utf8")).toContain('"name": "my-shop"');
  });

  test("NO_INSTALL: files written, no install, the steps say npm install first", () => {
    const cwd = scratch("create-cwd-");
    let ran = false;
    const result = createApp({ dir: "app", cwd, templatesDir: templates(), install: false, runInstall: () => ((ran = true), { status: 0 }), log: () => {} });
    expect(ran).toBe(false);
    expect(result).toMatchObject({ ok: true, installed: false });
    expect(result.ok && result.steps).toMatch(/npm install[\s\S]*npm run dev/);
  });

  test("INSTALL_FAILS: the folder is kept and the error says to run npm install there", () => {
    const cwd = scratch("create-cwd-");
    const result = createApp({ dir: "app", cwd, templatesDir: templates(), runInstall: () => ({ status: 1 }), log: () => {} });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/npm install exited 1\. The app is written; run `npm install` in .*app/);
    expect(existsSync(join(cwd, "app", "package.json"))).toBe(true);
  });
});

describe("story 4.4: the command", () => {
  const io = (answers: string[], interactive: boolean) => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const value: Io = {
      interactive,
      ask: async (q) => (asked.push(q), answers.shift() ?? ""),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    };
    return { value, out, err, asked };
  };

  test("NO_DIR: with no terminal it exits 1 with the usage; with one it asks", async () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    const none = io([], false);
    expect(await main([], none.value, { templatesDir: tpl, cwd })).toBe(1);
    expect(none.err.join("\n")).toContain(USAGE);
    const tty = io(["asked-app", "2"], true);
    expect(await main(["--no-install"], tty.value, { templatesDir: tpl, cwd })).toBe(0);
    expect(tty.asked[0]).toMatch(/Folder/);
    expect(tty.out.join("\n")).toContain("1. reference-ai-saas (default)");
    expect(readFileSync(join(cwd, "asked-app", "src", "index.ts"), "utf8")).toContain("// b2b-workspace-app");
  });

  test("with no terminal, or --yes, the defaults are used and nothing is asked", async () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    const piped = io([], false);
    expect(await main(["a", "--no-install"], piped.value, { templatesDir: tpl, cwd })).toBe(0);
    const yes = io([], true);
    expect(await main(["b", "--yes", "--no-install"], yes.value, { templatesDir: tpl, cwd })).toBe(0);
    expect([...piped.asked, ...yes.asked]).toEqual([]);
    expect(readFileSync(join(cwd, "b", "src", "index.ts"), "utf8")).toContain(`// ${DEFAULT_PRESET}`);
    expect(yes.out.join("\n")).toMatch(/npm run dev[\s\S]*npm run deploy/);
  });

  test("--help prints the usage; an unknown preset or a bad flag exits 1", async () => {
    const tpl = templates();
    const cwd = scratch("create-cwd-");
    const help = io([], false);
    expect(await main(["--help"], help.value, { templatesDir: tpl, cwd })).toBe(0);
    expect(help.out).toEqual([USAGE]);
    const unknown = io([], false);
    expect(await main(["x", "--preset", "nope"], unknown.value, { templatesDir: tpl, cwd })).toBe(1);
    expect(unknown.err.join("\n")).toContain("the presets are: reference-ai-saas, b2b-workspace-app");
    expect(await main(["x", "--bogus"], io([], false).value, { templatesDir: tpl, cwd })).toBe(1);
  });
});

describe("story 4.4: npm run deploy (scripts/deploy.mjs) against a stand-in wrangler", () => {
  /** A stand-in wrangler with one account's databases and one Worker's secrets. */
  function account(options: { loggedIn?: boolean; databases?: Array<{ name: string; uuid: string }> } = {}) {
    const databases = [...(options.databases ?? [])];
    const secrets = new Map<string, string>();
    const ran: string[][] = [];
    let deployed = false;
    const wrangler = async (args: string[]): Promise<WranglerRun> => {
      ran.push(args);
      if (options.loggedIn === false) return { status: 1, out: "Not logged in." };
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
      if (cmd === "d1 migrations") return { status: 0, out: "applied" };
      if (cmd === "secret list") {
        if (!deployed) return { status: 1, out: "no such Worker" };
        const stdout = JSON.stringify([...secrets.keys()].map((name) => ({ name, type: "secret_text" })));
        return { status: 0, out: warning + stdout, stdout };
      }
      if (args[0] === "deploy") {
        const file = args.indexOf("--secrets-file");
        if (file >= 0) for (const [k, v] of Object.entries(JSON.parse(readFileSync(args[file + 1]!, "utf8")) as Record<string, string>)) secrets.set(k, v);
        deployed = true;
        return { status: 0, out: "Uploaded\n  https://shop.example-sub.workers.dev\n" };
      }
      return { status: 1, out: `unknown ${args.join(" ")}` };
    };
    return { databases, secrets, ran, wrangler };
  }
  function app(example = "# core-auth: required; generate one: openssl rand -hex 32\nBETTER_AUTH_SECRET=\n\n# x: optional\nOPT=\n") {
    const cwd = scratch("create-deploy-");
    writeFileSync(join(cwd, "wrangler.jsonc"), WRANGLER("shop"));
    writeFileSync(join(cwd, ".dev.vars.example"), example);
    return cwd;
  }

  test("DEPLOY_RERUN: the first run creates the database and writes its id; the second reuses it and keeps the secrets", async () => {
    const cwd = app();
    const acct = account();
    let n = 0;
    const lines: string[] = [];
    const first = await deploy({ cwd, wrangler: acct.wrangler, randomHex: () => `secret-${++n}`, log: (l) => lines.push(l) });
    expect(first).toMatchObject({ createdDatabase: true, secretsPut: ["BETTER_AUTH_SECRET"], url: "https://shop.example-sub.workers.dev" });
    expect(acct.databases).toHaveLength(1);
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toContain(`"database_id": "${first.databaseId}"`);
    expect(acct.secrets.get("BETTER_AUTH_SECRET")).toBe("secret-1");
    expect(acct.ran.map((a) => a.slice(0, 2).join(" "))).toEqual(["d1 list", "d1 create", "d1 list", "d1 migrations", "secret list", "deploy --secrets-file"]);
    expect(acct.ran.find((a) => a[1] === "migrations")).toEqual(["d1", "migrations", "apply", "DB", "--remote"]);

    acct.ran.length = 0;
    const second = await deploy({ cwd, wrangler: acct.wrangler, randomHex: () => `secret-${++n}`, log: (l) => lines.push(l) });
    expect(second).toMatchObject({ databaseId: first.databaseId, createdDatabase: false, secretsPut: [], secretsKept: ["BETTER_AUTH_SECRET"] });
    expect(acct.databases).toHaveLength(1);
    expect(acct.secrets.get("BETTER_AUTH_SECRET")).toBe("secret-1");
    expect(acct.ran.map((a) => a.slice(0, 2).join(" "))).toEqual(["d1 migrations", "secret list", "deploy"]);
    expect(acct.ran.at(-1)).toEqual(["deploy"]);
    expect(lines.join("\n")).toContain("secrets already set, kept: BETTER_AUTH_SECRET");
  });

  test("a later deploy whose secret list fails stops before putting anything: the set secrets are never replaced", async () => {
    const cwd = app();
    const acct = account();
    await deploy({ cwd, wrangler: acct.wrangler, randomHex: () => "first", log: () => {} });
    const failures: WranglerRun[] = [
      { status: 1, out: "Authentication error [code: 10000]" },
      { status: 0, out: "▲ [WARNING] x [y]\nnot json", stdout: "not json" },
    ];
    for (const failure of failures) {
      acct.ran.length = 0;
      const wrangler = async (args: string[]) => (args[0] === "secret" ? failure : acct.wrangler(args));
      await expect(deploy({ cwd, wrangler, randomHex: () => "second", log: () => {} })).rejects.toThrow(
        /could not read the Worker's secrets[\s\S]*nothing was put/,
      );
      expect(acct.ran.some((a) => a[0] === "deploy")).toBe(false);
      expect(acct.secrets.get("BETTER_AUTH_SECRET")).toBe("first");
    }
  });

  test("a database already named so in the account is reused, not created again", async () => {
    const cwd = app();
    const acct = account({ databases: [{ name: "shop", uuid: "11111111-1111-4111-8111-111111111111" }] });
    const done = await deploy({ cwd, wrangler: acct.wrangler, randomHex: hex, log: () => {} });
    expect(done).toMatchObject({ databaseId: "11111111-1111-4111-8111-111111111111", createdDatabase: false });
    expect(acct.ran.some((a) => a[1] === "create")).toBe(false);
  });

  test("wrangler editing wrangler.jsonc during d1 create is undone; the id is written once", async () => {
    const cwd = app();
    const acct = account();
    const wrangler = async (args: string[]) => {
      if (args[1] === "create") writeFileSync(join(cwd, "wrangler.jsonc"), "// edited by wrangler\n{}\n");
      return acct.wrangler(args);
    };
    const done = await deploy({ cwd, wrangler, randomHex: hex, log: () => {} });
    const text = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    expect(text).not.toContain("edited by wrangler");
    expect(text.split(done.databaseId).length - 1).toBe(1);
  });

  test("not logged in, or several accounts: it stops before anything, with wrangler's words, login and CLOUDFLARE_ACCOUNT_ID", async () => {
    const cwd = app();
    const before = readFileSync(join(cwd, "wrangler.jsonc"), "utf8");
    await expect(deploy({ cwd, wrangler: account({ loggedIn: false }).wrangler, randomHex: hex, log: () => {} })).rejects.toThrow(
      /wrangler said:\nNot logged in\.[\s\S]*npx wrangler login[\s\S]*CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(readFileSync(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
  });

  test("a required secret that is not generated is reported as still to set", async () => {
    const cwd = app("# x: required\nSOME_API_KEY=\n");
    const lines: string[] = [];
    const done = await deploy({ cwd, wrangler: account().wrangler, randomHex: hex, log: (l) => lines.push(l) });
    expect(done.unset).toEqual(["SOME_API_KEY"]);
    expect(lines.join("\n")).toContain("npx wrangler secret put SOME_API_KEY");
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

describe("story 4.4: the baked templates", () => {
  test("stored paths spell a leading dot as _dot_ (npm never packs .gitignore)", () => {
    expect(storedPath(".github/workflows/deploy.yml")).toBe("_dot_github/workflows/deploy.yml");
    expect(storedPath("src/index.ts")).toBe("src/index.ts");
    expect(() => storedPath("_dot_x")).toThrow(/already starts/);
  });

  test("every offered preset bakes from registry-mode eject: published versions, no vendor/, dev and deploy wired, named by placeholder", () => {
    const deployScript = readFileSync(join(repoRoot, "packages", "create", "template", "scripts", "deploy.mjs"), "utf8");
    const listed = new Set(publishList(repoRoot).map((p) => p.name));
    expect(OFFERED_PRESETS[0]!.name).toBe(DEFAULT_PRESET);
    for (const preset of OFFERED_PRESETS) {
      const { files, info } = bakeTemplate(preset, deployScript, "2026-12-02");
      expect(
        Object.keys(files).filter((p) => p.startsWith("vendor/") || p === ".tangebricks-eject.json"),
        preset.name,
      ).toEqual([]);
      const pkg = JSON.parse(files["package.json"]!) as { name: string; scripts: Record<string, string>; dependencies: Record<string, string> };
      expect(pkg.name).toBe(APP_NAME_PLACEHOLDER);
      expect(pkg.scripts.dev).toBe("wrangler d1 migrations apply DB --local && wrangler dev --local");
      expect(pkg.scripts.deploy).toBe("node scripts/deploy.mjs");
      expect(files["scripts/deploy.mjs"]).toBe(deployScript);
      for (const [name, version] of Object.entries(info.packages)) {
        expect(listed.has(name), name).toBe(true);
        const manifest = JSON.parse(readFileSync(join(repoRoot, publishList(repoRoot).find((p) => p.name === name)!.dir, "package.json"), "utf8"));
        expect(version, name).toBe(manifest.version);
        expect(pkg.dependencies[name]).toBe(version);
      }
      expect(files["wrangler.jsonc"]).toContain(`"name": "${APP_NAME_PLACEHOLDER}"`);
      expect(files["wrangler.jsonc"]).toContain(`"database_id": "${DATABASE_ID_PLACEHOLDER}"`);
      expect(files["README.md"]).toContain("npm run deploy");
      expect(Object.keys(files).filter((p) => files[p]!.includes(preset.name))).toEqual([]);
      expect(JSON.parse(files["project.json"]!).project).toBe(APP_NAME_PLACEHOLDER);
      expect(JSON.parse(files["openapi.json"]!).info.title).toBe(APP_NAME_PLACEHOLDER);
      expect(info.generatedSecrets).toContain("BETTER_AUTH_SECRET");
      // Story 4.19: no baked file names the local-only switch (not wrangler.jsonc, deploy.mjs, .dev.vars.example or the
      // README's settings list), and it is not a generated (deployed) secret. Story 4.26: the tests' config names it only
      // to blank it, so a .dev.vars that turns it on cannot reach a test; nothing a deploy reads.
      for (const [path, text] of Object.entries(files))
        if (path !== "vitest.config.ts") expect(text, `${preset.name}: ${path}`).not.toContain("PX_DEV_PRINT_SIGNIN_CODES");
      expect(files["vitest.config.ts"]).toContain('PX_DEV_PRINT_SIGNIN_CODES: "",');
      expect(info.generatedSecrets).not.toContain("PX_DEV_PRINT_SIGNIN_CODES");
      expect(files["wrangler.jsonc"]).not.toContain("PX_RATE_LIMITS");
      expect(files[".gitignore"]!.split("\n")).toContain(".dev.vars");
      // Story 1.34: agent-operable from day one: API keys and the audit trail, and the app's MCP server.
      expect(Object.keys(info.packages)).toEqual(expect.arrayContaining(["@tangebricks/public-api-keys", "@tangebricks/audit-trail"]));
      expect(files["mcp-tools.json"], preset.name).toBeDefined();
      expect(files["src/index.ts"], preset.name).toContain('app.all("/mcp"');
      // Story 4.25: the agent's guide, from eject, naming only the scripts the baked package.json has (dev and deploy are
      // rewired here, under the same names); CLAUDE.md imports it.
      expect(files["CLAUDE.md"], preset.name).toMatch(/^@AGENTS\.md\n/);
      for (const m of files["AGENTS.md"]!.matchAll(/npm run ([a-z][a-z0-9:-]*)/g))
        expect(Object.keys(pkg.scripts), `${preset.name}: npm run ${m[1]}`).toContain(m[1]);
      expect(files["AGENTS.md"]).toContain("npm run add-entity");
      expect(files["AGENTS.md"]).toContain("`npm run dev`: applies the migrations to a local D1 database");
    }
  });

  test("story 1.34: a preset without public-api-keys or audit-trail is not agent-operable", () => {
    expect(agentAccessBrickProblems("ok", { bricks: ["core-auth", { id: "public-api-keys" }, "audit-trail"] })).toEqual([]);
    expect(agentAccessBrickProblems("b2b", { bricks: ["core-auth", "audit-trail"] })).toEqual([
      "b2b: the template is not agent-operable: its blueprint does not enable public-api-keys (every offered template needs public-api-keys and audit-trail)",
    ]);
    expect(agentAccessBrickProblems("none", {})).toHaveLength(2);
  });
});
