// Story 4.4: `pnpm create:check` and the create live drill, offline. The helpers run on small hand-made inputs; the live
// drill runs against the fake Cloudflare with the real deploy script (packages/create/template/scripts/deploy.mjs) driving
// a stand-in wrangler that talks HTTP to the run's real proxy, so every request goes through the proxy, the guard and the
// ledger as the real one would. What this does not prove: that real npm installs the app and that the real wrangler and
// Cloudflare accept it; `pnpm create:check` (CI's create job) and `node scripts/create-live.ts` settle those.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { STUDIO_TEST_NAME_POLICY, memoryStore, openLedger } from "../../packages/deploy/src/provisioner/index.ts";
import { OFFERED_PRESETS } from "../../packages/create/scripts/build-templates.ts";
import { DEFAULT_PRESET } from "../../packages/create/src/index.ts";
import {
  agentAccessProblems,
  appTestProblems,
  createTarballProblems,
  createdAppProblems,
  firstPartyPinProblems,
  quickStartCases,
  quickStartCommands,
  quickStartFolders,
  quickStartProblems,
  startTxtCommands,
  startTxtProblems,
  stepsProblems,
  templateVersionProblems,
  waitFor200,
  withDevVar,
} from "../lib/create-check.ts";
import type { AgentAccessSteps } from "../lib/create-check.ts";
import { runCreateLive } from "../lib/create-live.ts";
import { createGuardedFetch } from "../lib/live-studio.ts";
import type { CreateLiveDeps } from "../lib/create-live.ts";
import { runRegistryTeardown } from "../lib/registry-live.ts";
import type { ToolRun } from "../lib/registry-live.ts";
import { readTarball } from "../lib/registry-tracer.ts";

// The app's deploy script is plain Node with no types (each created app gets only that file): loaded by URL, typed here.
const { deploy } = (await import(new URL("../../packages/create/template/scripts/deploy.mjs", import.meta.url).href)) as {
  deploy: (deps: {
    cwd: string;
    env?: string;
    wrangler: (args: string[], options: { echo: boolean }) => Promise<{ status: number | null; out: string; stdout?: string }>;
    randomHex: (bytes: number) => string;
    log: (line: string) => void;
    handOverCheck: () => Promise<string | undefined>;
  }) => Promise<{ databaseId: string }>;
};

const TOKEN = "cfut_CreateDrillOfflineToken44aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const roots: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A gzipped ustar tarball of `files` under package/ (short paths only). */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    const h = Buffer.alloc(512);
    h.write(`package/${path}`.slice(0, 99), 0, "utf8");
    h.write("0000644\0", 100);
    h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write("0", 156);
    h.write("ustar\0", 257);
    blocks.push(h, Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const createManifest = JSON.stringify({
  name: "@tangebricks/create",
  version: "0.0.0",
  private: true,
  license: "Apache-2.0",
  repository: { type: "git", url: "git+https://github.com/tangebricks/tangebricks.git", directory: "packages/create" },
  type: "module",
  bin: { "create-tangebricks": "./dist/bin.js" },
  exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
  types: "./dist/index.d.ts",
  publishConfig: { access: "public" },
  files: ["dist", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE"],
});
const createFiles = {
  "package.json": createManifest,
  "dist/index.js": "export const a = 1;\n",
  "dist/index.d.ts": "export declare const a: number;\n",
  "dist/bin.js": "#!/usr/bin/env node\n",
  "dist/templates/presets.json": "{}",
  "dist/templates/reference-ai-saas/src/index.ts": "export default {};\n",
  "README.md": "# x\n",
  "CHANGELOG.md": "# c\n",
  LICENSE: "Apache\n",
  NOTICE: "n\n",
};

describe("story 4.4: the create tarball and templates", () => {
  test("the tarball holds dist/ (code and templates) and the papers only", () => {
    expect(createTarballProblems(readTarball(tarball(createFiles)))).toEqual([]);
    expect(createTarballProblems(readTarball(tarball({ ...createFiles, "src/index.ts": "x" })))).toEqual([
      "@tangebricks/create: src/index.ts must not be in the tarball (only dist/ and the papers)",
    ]);
    const { ["dist/templates/presets.json"]: _gone, ...noTemplates } = createFiles;
    expect(createTarballProblems(readTarball(tarball(noTemplates)))).toEqual([
      "@tangebricks/create: the tarball has no dist/templates/presets.json (the templates were not built)",
    ]);
  });

  test("every template version must be the published one", () => {
    const templates = { presets: [{ name: "p", packages: { "@tangebricks/sdk": "0.0.0", "@tangebricks/x": "1.0.0" }, generatedSecrets: [] }] };
    expect(templateVersionProblems(templates, { "@tangebricks/sdk": "0.0.0", "@tangebricks/x": "1.0.0" })).toEqual([]);
    expect(templateVersionProblems(templates, { "@tangebricks/sdk": "0.1.0" })).toEqual([
      "p: @tangebricks/sdk@0.0.0, but 0.1.0 is published",
      "p: @tangebricks/x is not on the publish list",
    ]);
    expect(templateVersionProblems({ presets: [] }, {})).toEqual(["the create package offers no template"]);
  });

  test("the printed steps must name npm run dev and npm run deploy", () => {
    expect(stepsProblems("cd x\n  npm run dev\n  npm run deploy\n")).toEqual([]);
    expect(stepsProblems("npm run dev")).toEqual(["the printed next steps do not name npm run deploy"]);
  });
});

describe("story 4.4: the app npm create wrote", () => {
  const good = (folder: string) => {
    mkdirSync(join(folder, "scripts"), { recursive: true });
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: "my-app",
        scripts: { dev: "wrangler d1 migrations apply DB --local && wrangler dev --local", deploy: "node scripts/deploy.mjs", test: "vitest run" },
        dependencies: { "@tangebricks/sdk": "0.0.0", hono: "4.13.20" },
      }),
    );
    writeFileSync(join(folder, "scripts", "deploy.mjs"), "// deploy\n");
    mkdirSync(join(folder, "test"), { recursive: true });
    for (const path of ["vitest.config.ts", "test/apply-migrations.ts", "test/env.d.ts", "test/app.test.ts", "test/helpers.ts"])
      writeFileSync(join(folder, path), "// test\n");
    writeFileSync(
      join(folder, "wrangler.jsonc"),
      '// x\n{ "name": "my-app", "d1_databases": [{ "database_name": "my-app", "database_id": "REPLACE_AT_DEPLOY" }] }\n',
    );
    writeFileSync(join(folder, ".dev.vars"), `# local\nBETTER_AUTH_SECRET=${"a1".repeat(32)}\n`);
    writeFileSync(join(folder, ".gitignore"), "node_modules/\n.dev.vars\n");
    writeFileSync(join(folder, "AGENTS.md"), "# Agent guide\n\nAsk before `npm run deploy`; `npm run dev` runs it; `npm test` tests it.\n");
    writeFileSync(join(folder, "CLAUDE.md"), "@AGENTS.md\n\nAGENTS.md is the source.\n");
  };
  const expected = { name: "my-app", published: { "@tangebricks/sdk": "0.0.0" }, generatedSecrets: ["BETTER_AUTH_SECRET"] };

  test("named after its folder, on the published versions, dev and deploy wired, .dev.vars generated and ignored", () => {
    const folder = scratch("create-app-");
    good(folder);
    expect(createdAppProblems(folder, expected)).toEqual([]);
  });

  test("a vendor/ folder, another version, an unwired script, a missing secret or an unignored .dev.vars each fail", () => {
    const folder = scratch("create-app-");
    good(folder);
    mkdirSync(join(folder, "vendor"));
    writeFileSync(join(folder, ".dev.vars"), "BETTER_AUTH_SECRET=\n");
    writeFileSync(join(folder, ".gitignore"), "node_modules/\n");
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    pkg.dependencies["@tangebricks/sdk"] = "file:./vendor/sdk";
    pkg.scripts.dev = "wrangler dev";
    writeFileSync(join(folder, "package.json"), JSON.stringify(pkg));
    expect(createdAppProblems(folder, { ...expected, name: "other" })).toEqual([
      "the app has a vendor/ folder",
      "package.json is named my-app, not other",
      'npm run dev is "wrangler dev"',
      "package.json: @tangebricks/sdk@file:./vendor/sdk, not the published 0.0.0",
      "wrangler.jsonc names the Worker my-app, not other",
      "wrangler.jsonc names the database my-app",
      ".dev.vars has no generated value for BETTER_AUTH_SECRET",
      ".gitignore does not list .dev.vars",
    ]);
  });

  test("story 4.25: an app without AGENTS.md, with CLAUDE.md not importing it, or naming a script it lacks, fails", () => {
    const folder = scratch("create-app-");
    good(folder);
    writeFileSync(join(folder, "AGENTS.md"), "Run `npm run seed`, then `npm run dev`, then `npm run seed` again.\n");
    writeFileSync(join(folder, "CLAUDE.md"), "See AGENTS.md\n");
    expect(createdAppProblems(folder, expected)).toEqual([
      "AGENTS.md names npm run seed, which package.json does not have",
      "the app has no CLAUDE.md importing AGENTS.md",
      "AGENTS.md does not name npm test",
    ]);
    rmSync(join(folder, "AGENTS.md"));
    expect(createdAppProblems(folder, expected)).toContain("the app has no AGENTS.md");
  });

  test("story 4.26: an app without its test script or test files fails", () => {
    const folder = scratch("create-app-");
    good(folder);
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    delete pkg.scripts.test;
    writeFileSync(join(folder, "package.json"), JSON.stringify(pkg));
    rmSync(join(folder, "test", "app.test.ts"));
    expect(createdAppProblems(folder, expected)).toEqual(['npm test is "undefined", not "vitest run"', "the app has no test/app.test.ts"]);
  });

  describe("story 4.26: create:check's judge of npm test", () => {
    // vitest 5.1.1's summaries, as a created app printed them (2026-12-20): the example passing, and the same run with a
    // planted failing test (test/planted.test.ts: expect(1).toBe(2)), which exited 1.
    const passing = [" RUN  v5.1.1 /app", "", " Test Files  1 passed (1)", "      Tests  2 passed (2)", "   Duration  27.88s"].join("\n");
    const planted = [
      " FAIL  test/planted.test.ts > planted",
      "AssertionError: expected 1 to be 2 // Object.is equality",
      " Test Files  1 failed | 1 passed (2)",
      "      Tests  1 failed | 2 passed (3)",
    ].join("\n");

    test("a passing run of the example passes", () => {
      expect(appTestProblems({ status: 0, output: passing }, 2)).toEqual([]);
      // Colours, as a terminal would get them, change nothing.
      expect(appTestProblems({ status: 0, output: passing.replace("2 passed (2)", "\u001b[32m2 passed\u001b[39m (2)") }, 2)).toEqual([]);
    });

    test("a planted failing test fails create:check", () => {
      const problems = appTestProblems({ status: 1, output: planted }, 2);
      expect(problems[0]).toMatch(/^npm test exited 1:\n/);
      expect(problems[0]).toContain("AssertionError: expected 1 to be 2");
      expect(problems[1]).toBe("npm test reports failed tests (1 failed | 2 passed (3))");
      // Even were the exit status lost, the summary alone fails it.
      expect(appTestProblems({ status: 0, output: planted }, 2)).toEqual(["npm test reports failed tests (1 failed | 2 passed (3))"]);
    });

    test("a run that could not start, or passed fewer tests than the example has, fails", () => {
      expect(appTestProblems({ status: null, output: "spawn npm ENOENT" }, 2)[0]).toMatch(/^npm test exited without a status/);
      expect(appTestProblems({ status: 0, output: "      Tests  1 passed (1)" }, 2)).toEqual(["npm test passed 1 test(s), fewer than the example's 2"]);
      expect(appTestProblems({ status: 0, output: "No test files found" }, 2)).toEqual([
        "npm test passed 0 test(s), fewer than the example's 2 (no vitest summary)",
      ]);
    });
  });

  test("story 4.5: the app pins the SDK and every installed package's first-party peer, and none at 0.0.0 once stamped", () => {
    const folder = scratch("create-app-");
    good(folder);
    const install = (name: string, peerDependencies: Record<string, string> = {}) => {
      mkdirSync(join(folder, "node_modules", "@tangebricks", name), { recursive: true });
      writeFileSync(join(folder, "node_modules", "@tangebricks", name, "package.json"), JSON.stringify({ name: `@tangebricks/${name}`, peerDependencies }));
    };
    install("sdk");
    install("core-auth", { "@tangebricks/sdk": "^0.0.0", "@tangebricks/multi-workspace": "^2.0.0", react: "^19" });
    install("multi-workspace", { "@tangebricks/sdk": "^0.0.0" });
    const first = firstPartyPinProblems(folder, false);
    expect(first.required).toEqual(["@tangebricks/multi-workspace", "@tangebricks/sdk"]);
    expect(first.problems).toEqual(["package.json does not pin @tangebricks/multi-workspace, a first-party peer of what it installs"]);
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    pkg.dependencies["@tangebricks/multi-workspace"] = "2.0.0";
    writeFileSync(join(folder, "package.json"), JSON.stringify(pkg));
    expect(firstPartyPinProblems(folder, false).problems).toEqual([]);
    expect(firstPartyPinProblems(folder, true).problems).toEqual([
      "package.json pins @tangebricks/sdk at 0.0.0, though the release-version packages are stamped",
    ]);
  });

  test("waitFor200 polls until 200, and gives up when the server is gone", async () => {
    const answers = [0, 503, 200];
    expect(await waitFor200("u", { fetch: async () => ({ status: answers.shift() ?? 500 }), sleep: async () => {}, timeoutMs: 1000, intervalMs: 1 })).toBe(200);
    expect(await waitFor200("u", { fetch: async () => ({ status: 503 }), sleep: async () => {}, timeoutMs: 1000, intervalMs: 1, alive: () => false })).toBe(0);
  });
});

// ---- the live drill, offline

const MIGRATION = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);";

function world(options: { readyzBroken?: boolean } = {}) {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const store = memoryStore();
  const work = scratch("create-live-");
  const lines: string[] = [];
  const deploys: string[] = [];
  const atCreate: string[] = [];

  /** Stands in for npm create: the shape of the app it writes, named after the folder. */
  const createApp = async (name: string) => {
    const folder = join(work, name);
    mkdirSync(join(folder, "migrations"), { recursive: true });
    const d1 = (dbName: string) => [{ binding: "DB", database_name: dbName, database_id: "REPLACE_AT_DEPLOY", migrations_dir: "migrations" }];
    // Story 4.30: the top level for npm run dev, and staging and production.
    const env = { staging: { name: `${name}-staging`, d1_databases: d1(`${name}-staging`) }, production: { name, d1_databases: d1(name) } };
    writeFileSync(
      join(folder, "wrangler.jsonc"),
      `// header\n${JSON.stringify({ name, main: "src/index.ts", compatibility_date: "2026-10-01", d1_databases: d1(name), env }, null, 2)}\n`,
    );
    writeFileSync(join(folder, "migrations", "0001_notes.sql"), MIGRATION);
    writeFileSync(join(folder, ".dev.vars.example"), "# core-auth: required; generate one: openssl rand -hex 32\nBETTER_AUTH_SECRET=\n");
    writeFileSync(join(folder, ".dev.vars"), `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}\n`);
    return { folder, status: 0, out: "Next steps:\n  npm run dev\n  npm run deploy\n" };
  };

  /** Stands in for the app's npm run deploy: the real deploy script, its wrangler a stand-in that talks HTTP to the proxy. */
  const runDeploy = async (folder: string, env: Record<string, string>, appEnv: "staging" | "production"): Promise<ToolRun> => {
    let out = "";
    const api = async (method: string, path: string, body?: RequestInit["body"], headers: Record<string, string> = {}) => {
      const res = await fetch(`${env.CLOUDFLARE_API_BASE_URL}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
        method,
        headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, ...headers },
        ...(body !== undefined ? { body } : {}),
      });
      return (await res.json()) as { success: boolean; result: unknown; errors?: Array<{ message: string }> };
    };
    const json = { "content-type": "application/json" };
    // Like wrangler with --env: the env's block names the Worker and its database.
    const config = () => {
      const all = JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
        compatibility_date: string;
        env: Record<string, { name: string; d1_databases: Array<{ database_id: string }> }>;
      };
      return { ...all.env[appEnv]!, compatibility_date: all.compatibility_date };
    };
    const wrangler = async (args: string[]) => {
      const cmd = args.slice(0, 2).join(" ");
      if (args[args.indexOf("--env") + 1] !== appEnv) return { status: 1, out: `the stand-in wrangler wants --env ${appEnv}: ${args.join(" ")}` };
      if (cmd === "d1 time-travel") {
        const res = await api("GET", `/d1/database/${config().d1_databases[0]!.database_id}/time_travel/bookmark`);
        const stdout = JSON.stringify(res.result);
        return { status: res.success ? 0 : 1, out: stdout, stdout };
      }
      if (cmd === "d1 list") {
        const res = await api("GET", "/d1/database");
        return { status: res.success ? 0 : 1, out: JSON.stringify(res.result) };
      }
      if (cmd === "d1 create") {
        const res = await api("POST", "/d1/database", JSON.stringify({ name: args[2] }), json);
        return res.success ? { status: 0, out: `Created ${args[2]}` } : { status: 1, out: res.errors?.[0]?.message ?? "failed" };
      }
      if (cmd === "d1 migrations") {
        const res = await api(
          "POST",
          `/d1/database/${config().d1_databases[0]!.database_id}/query`,
          JSON.stringify({ sql: MIGRATION.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS") }),
          json,
        );
        return res.success ? { status: 0, out: "applied" } : { status: 1, out: res.errors?.[0]?.message ?? "failed" };
      }
      const name = config().name;
      const meta = fake.metadataOf(name) as { bindings?: Array<{ type: string; name: string }> } | undefined;
      const secretNames = (meta?.bindings ?? []).filter((b) => b.type === "secret_text").map((b) => b.name);
      if (cmd === "secret list")
        return meta ? { status: 0, out: JSON.stringify(secretNames.map((n) => ({ name: n, type: "secret_text" }))) } : { status: 1, out: "no such Worker" };
      if (args[0] === "deploy") {
        const file = args.indexOf("--secrets-file");
        const fresh = file >= 0 ? (JSON.parse(readFileSync(args[file + 1]!, "utf8")) as Record<string, string>) : {};
        // wrangler keeps the secrets a Worker already has
        const kept = Object.fromEntries(secretNames.map((n) => [n, fake.secretOf(name, n) ?? ""]));
        const form = new FormData();
        form.set(
          "metadata",
          JSON.stringify({
            main_module: "index.js",
            compatibility_date: config().compatibility_date,
            bindings: [
              { name: "DB", type: "d1", id: config().d1_databases[0]!.database_id },
              ...Object.entries({ ...kept, ...fresh }).map(([k, v]) => ({ name: k, type: "secret_text", text: v })),
            ],
          }),
        );
        form.set("index.js", new Blob(["export default { fetch() { return new Response('app'); } };"], { type: "application/javascript+module" }), "index.js");
        const put = await api("PUT", `/workers/scripts/${name}`, form);
        if (!put.success) return { status: 1, out: `upload failed: ${put.errors?.[0]?.message}` };
        const sub = await api("POST", `/workers/scripts/${name}/subdomain`, JSON.stringify({ enabled: true }), json);
        return sub.success ? { status: 0, out: `Uploaded ${name}\n  https://${name}.fake-subdomain.workers.dev\n` } : { status: 1, out: "subdomain failed" };
      }
      return { status: 1, out: `the stand-in wrangler does not know ${args.join(" ")}` };
    };
    try {
      const done = await deploy({
        cwd: folder,
        env: appEnv,
        // The hand-over check reads the database through wrangler d1 execute; nothing here ever migrated outside wrangler.
        handOverCheck: async () => undefined,
        wrangler: async (args) => {
          const r = await wrangler(args);
          out += `${r.out}\n`;
          return r;
        },
        randomHex: (bytes) => randomBytes(bytes).toString("hex"),
        log: (line) => (out += `deploy: ${line}\n`),
      });
      deploys.push(done.databaseId);
      return { status: 0, out };
    } catch (error) {
      return { status: 1, out: `${out}deploy: ${(error as Error).message}\n` };
    }
  };

  /** Stands in for the deployed app: ready once its database and generated secret are bound. */
  const workerFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const script = url.hostname.split(".")[0]!;
    const meta = fake.metadataOf(script) as { bindings?: Array<{ type: string; name: string }> } | undefined;
    if (!meta) return new Response("no such Worker", { status: 404 });
    if (url.pathname === "/readyz") {
      const ready = !options.readyzBroken && meta.bindings?.some((b) => b.type === "d1") && fake.secretOf(script, "BETTER_AUTH_SECRET");
      return Response.json({ ok: Boolean(ready) }, { status: ready ? 200 : 503 });
    }
    return new Response("<!doctype html><html><body>app</body></html>", { status: 200, headers: { "content-type": "text/html" } });
  };

  const cloudflareFetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if ((request.method === "POST" && path.endsWith("/d1/database")) || (request.method === "PUT" && /\/workers\/scripts\/[^/]+$/.test(path)))
      atCreate.push(`${request.method} ${JSON.stringify(store.snapshot()?.entries.map((e) => `${e.kind}:${e.status}`) ?? [])}`);
    return fake.fetch(request);
  };

  const deps: CreateLiveDeps = {
    credentials: { token: TOKEN, accountId: ACCOUNT },
    cloudflareFetch,
    workerFetch,
    ledgerStore: store,
    createApp,
    runDeploy,
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    sleep: async () => {},
    pollTimeoutMs: 50,
    pollIntervalMs: 1,
    log: (line) => lines.push(line),
  };
  return { fake, store, deps, lines, deploys, atCreate };
}

describe("story 4.4: the create live drill against the fake Cloudflare", () => {
  test("staging, then production, each deployed twice by the app's own npm run deploy: own databases, bookmarks, teardown leaves nothing", async () => {
    const w = world();
    const result = await runCreateLive(w.deps);
    expect(result.stoppedBecause).toBeUndefined();
    expect(result.completed).toBe(true);
    expect(result.names.worker).toMatch(/^px-tangebricks-test-[0-9a-f]{8}-create$/);
    expect(result.names.database).toBe(result.names.worker);
    expect(result.names.staging).toEqual({ worker: `${result.names.worker}-staging`, database: `${result.names.worker}-staging` });
    const envCheck = {
      firstDeploy: { databaseCreated: true, databaseIdWritten: true, secretsPut: ["BETTER_AUTH_SECRET"], bookmark: false },
      secondDeploy: { databaseReused: true, secretsKept: ["BETTER_AUTH_SECRET"], bookmarkPrinted: true, restoreCommand: true },
    };
    expect(result.checks).toMatchObject({
      staging: envCheck,
      production: envCheck,
      readyz_staging: { status: 200, ok: true },
      readyz_production: { status: 200, ok: true },
      landing: { status: 200, html: true },
    });
    // Staging's two deploys share a database, production's two another.
    expect(w.deploys).toHaveLength(4);
    expect(w.deploys[0]).toBe(w.deploys[1]);
    expect(w.deploys[2]).toBe(w.deploys[3]);
    expect(w.deploys[0]).not.toBe(w.deploys[2]);
    expect(new URL(result.stagingUrl!).hostname.startsWith(`${result.names.staging.worker}.`)).toBe(true);
    // every create was in the ledger (as "creating") before Cloudflare saw it
    expect(w.atCreate).toEqual([
      expect.stringContaining("d1_database:creating"),
      expect.stringContaining("worker_script:creating"),
      expect.stringContaining("worker_script"),
      expect.stringContaining("d1_database:creating"),
      expect.stringContaining("worker_script:creating"),
      expect.stringContaining("worker_script"),
    ]);
    expect(w.fake.state().databases).toEqual([]);
    expect(w.fake.state().scripts).toEqual([]);
    expect(result.teardown.leftBehind).toEqual([]);
    expect(result.teardown.removed.sort()).toEqual(
      [
        `d1_database ${result.names.database}`,
        `d1_database ${result.names.staging.database}`,
        `worker_script ${result.names.worker}`,
        `worker_script ${result.names.staging.worker}`,
      ].sort(),
    );
    // The Time Travel reads were of this run's own databases.
    expect(result.calls.filter((c) => c.path.includes("/time_travel/")).map((c) => `${c.method} ${c.status}`)).toEqual([
      "GET 200",
      "GET 200",
      "GET 200",
      "GET 200",
    ]);
    expect(result.proxy.refusals).toEqual([]);
    const recorded = JSON.stringify({ lines: w.lines, checks: result.checks, calls: result.calls, teardown: result.teardown, why: result.stoppedBecause });
    for (const value of [TOKEN, ACCOUNT, result.secrets.proxyToken!, result.secrets.devVars_BETTER_AUTH_SECRET!]) expect(recorded).not.toContain(value);
  });

  test("a failed check still tears everything down, and the run fails", async () => {
    const w = world({ readyzBroken: true });
    const result = await runCreateLive(w.deps);
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/GET \/readyz answers 200 \(staging\) failed/);
    expect(w.fake.state().databases).toEqual([]);
    expect(w.fake.state().scripts).toEqual([]);
    expect(result.teardown.leftBehind).toEqual([]);
  });

  test("an app named outside the run's prefix is refused by the guard and nothing is created", async () => {
    const w = world();
    const real = w.deps.createApp;
    w.deps.createApp = async () => {
      const made = await real("someone-elses-app");
      return made;
    };
    const result = await runCreateLive(w.deps);
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/npm run deploy \(staging\) failed/);
    expect(w.fake.state().databases).toEqual([]);
    expect(result.proxy.refusals.join("\n")).toMatch(/does not carry/);
  });

  test("a ledger that still lists a live resource is refused before anything is sent", async () => {
    const w = world();
    w.store.write({ suffix: "0123abcd", entries: [{ kind: "d1_database", name: "px-tangebricks-test-0123abcd-create", status: "created", at: "x" }] });
    await expect(runCreateLive(w.deps)).rejects.toThrow(/not yet removed/);
    expect(w.fake.requests).toEqual([]);
  });

  test("--teardown: what an interrupted run left is removed, through a guard on the create prefix", async () => {
    const w = world();
    const suffix = "0123abcd";
    const name = `px-tangebricks-test-${suffix}-create`;
    const dbId = w.fake.seedDatabase(name);
    w.fake.seedScript(name);
    w.store.write({
      suffix,
      entries: [
        { kind: "d1_database", name, id: dbId, status: "created", at: "x" },
        { kind: "worker_script", name, status: "created", at: "x" },
      ],
    });
    const done = await runRegistryTeardown({ ...w.deps, ownSuffix: "create" });
    expect(done.leftBehind).toEqual([]);
    expect(done.removed.sort()).toEqual([`d1_database ${name}`, `worker_script ${name}`]);
    expect(w.fake.state().scripts).toEqual([]);
  });
});

describe("story 4.4: the guard lets wrangler deploy set its own Worker's service tags, and nothing else that way", () => {
  const guard = () => {
    const sent: string[] = [];
    const ledger = openLedger(
      memoryStore(),
      () => "0123abcd",
      () => new Date(),
      STUDIO_TEST_NAME_POLICY,
    );
    const fetch = createGuardedFetch({
      fetch: async (r) => (sent.push(`${r.method} ${new URL(r.url).pathname}`), Response.json({ success: true, result: {} })),
      accountId: ACCOUNT,
      ownPrefix: "px-tangebricks-test-0123abcd-create",
      ledger,
      log: [],
      phase: () => "deploy",
    });
    const patch = (worker: string, body: unknown) =>
      fetch(
        new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${worker}/script-settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const get = (path: string) => fetch(new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`));
    return { sent, patch, get };
  };
  const own = "px-tangebricks-test-0123abcd-create";

  test("story 4.30: a Time Travel read of a database this run does not know is refused before anything is sent", async () => {
    const g = guard();
    await expect(g.get("/d1/database/11111111-1111-4111-8111-111111111111/time_travel/bookmark")).rejects.toThrow(/is not one of this run's databases/);
    expect(g.sent).toEqual([]);
    // Other reads are not this rule's business.
    await g.get("/d1/database");
    expect(g.sent).toHaveLength(1);
  });

  test("tags (and wrangler's restated tail consumers, logpush and observability) on the run's own Worker pass", async () => {
    const g = guard();
    await g.patch(own, { tags: ["cf:service=x", "cf:environment=production"] });
    await g.patch(own, { tags: [], tail_consumers: [{ service: own }], logpush: false, observability: { enabled: false } });
    expect(g.sent).toHaveLength(2);
  });

  test("another Worker, another key, non-string tags or a foreign tail consumer are refused before anything is sent", async () => {
    const g = guard();
    await expect(g.patch("someone-elses-app", { tags: [] })).rejects.toThrow(/does not carry/);
    await expect(g.patch(own, { tags: [], placement: { mode: "smart" } })).rejects.toThrow(/carries placement/);
    await expect(g.patch(own, { tags: [1] })).rejects.toThrow(/tags must be a list of strings/);
    await expect(g.patch(own, { tail_consumers: [{ service: "spy" }] })).rejects.toThrow(/tail consumer "spy" is not this run's/);
    expect(g.sent).toEqual([]);
  });
});

describe("story 1.34: the agent-access probe's judge", () => {
  // Built at runtime so secret scanners do not read a fake key literal as a real one.
  const KEY = ["sk", "live", "0123456789abcdef".repeat(2)].join("_");
  const ACCESS = "a".repeat(64);
  const passing = (): AgentAccessSteps => ({
    template: "b2b-workspace-app",
    signIn: { status: 200, mailFound: true },
    workspace: { status: 201 },
    key: { status: 201, minted: true, keyId: "key_1" },
    mcp: { connected: true, error: null, tool: "create_projects", status: 201, id: "row-1" },
    rest: { path: "/api/projects", status: 200, listed: true },
    audit: {
      ok: true,
      actor: "apikey:key_1",
      calls: [
        { tool: "create_projects", status: 201, result: "answered" },
        { tool: "get_projects", status: 200, result: "answered" },
      ],
    },
  });

  test("passes when the key is minted, the agent creates over /mcp, REST lists the row and the audit holds the create", () => {
    expect(agentAccessProblems(passing(), [KEY, ACCESS])).toEqual([]);
  });

  test("no audit row for the create fails, naming the template and the tool", () => {
    const steps = passing();
    steps.audit = { ok: true, actor: "apikey:key_1", calls: [{ tool: "get_projects", status: 200, result: "answered" }] };
    expect(agentAccessProblems(steps)).toEqual([
      "b2b-workspace-app: no audit row for create_projects (an mcp.tool_call outcome with status 201 in the key's own audit)",
    ]);
    // An attempt with no outcome is not the row either.
    steps.audit = { ok: true, actor: "apikey:key_1", calls: [{ tool: "create_projects", status: null, result: "no-outcome" }] };
    expect(agentAccessProblems(steps)).toEqual([expect.stringContaining("no audit row for create_projects")]);
  });

  test("audit rows of another actor fail", () => {
    const steps = passing();
    steps.audit = { ok: true, actor: "apikey:key_2", calls: [{ tool: "create_projects", status: 201, result: "answered" }] };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: the audit rows name the actor apikey:key_2, not apikey:key_1"]);
  });

  test("a refused mint or a refused /mcp fails naming the step and status, with no secret in the message", () => {
    const refusedMint = passing();
    refusedMint.key = { status: 403, minted: false, keyId: null };
    expect(agentAccessProblems(refusedMint, [KEY, ACCESS])).toEqual(["b2b-workspace-app: minting an API key (POST /api/api-keys) answered 403, not 201"]);

    const refusedMcp = passing();
    refusedMcp.mcp = {
      connected: false,
      error: `second agent over /mcp: could not connect (Error POSTing to endpoint (HTTP 401): bad key ${KEY}, access ${ACCESS})`,
      tool: null,
      status: null,
      id: null,
    };
    const problems = agentAccessProblems(refusedMcp, [KEY, ACCESS]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("the agent over /mcp with the key");
    expect(problems[0]).toContain("HTTP 401");
    expect(problems[0]).not.toContain(KEY);
    expect(problems[0]).not.toContain(ACCESS);

    const notFound = passing();
    notFound.mcp = { connected: true, error: null, tool: "create_projects", status: 404, id: null };
    expect(agentAccessProblems(notFound)).toEqual(["b2b-workspace-app: create_projects over /mcp with the key answered 404, not 201"]);
  });

  test("a 201 create whose read-back (or a later agent step) failed still fails, with no secret in the message", () => {
    const steps = passing();
    steps.mcp = {
      connected: true,
      error: `second agent over /mcp: get_projects answered 500 (key ${KEY})`,
      tool: "create_projects",
      status: 201,
      id: "row-1",
    };
    const problems = agentAccessProblems(steps, [KEY, ACCESS]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("create_projects answered 201, then: second agent over /mcp: get_projects answered 500");
    expect(problems[0]).not.toContain(KEY);
  });

  test("a minted key with no id fails (the audit actor cannot be checked)", () => {
    const steps = passing();
    steps.key = { status: 201, minted: true, keyId: null };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: the minted API key's answer has no key id, so the audit actor cannot be checked"]);
  });

  test("an earlier failed step stops the judging", () => {
    const steps = passing();
    steps.signIn = { status: 401, mailFound: false };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: signing in by emailed code answered 401 (no code mail in the outbox)"]);
    const ws = passing();
    ws.workspace = { status: 403 };
    expect(agentAccessProblems(ws)).toEqual(["b2b-workspace-app: creating a workspace (POST /api/workspaces) answered 403, not 201"]);
  });

  test("the row must be listed over REST with the key", () => {
    const steps = passing();
    steps.rest = { path: "/api/projects", status: 200, listed: false };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: GET /api/projects with the key does not list the row create_projects created"]);
    steps.rest = { path: "/api/projects", status: 401, listed: false };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: GET /api/projects with the key answered 401, not 200"]);
  });

  test("an audit that cannot be read fails", () => {
    const steps = passing();
    steps.audit = { ok: false, status: 403, error: "forbidden" };
    expect(agentAccessProblems(steps)).toEqual(["b2b-workspace-app: reading the key's audit (GET /api/audit/events?actor=self) failed (403): forbidden"]);
  });

  test("withDevVar replaces an existing line or appends one", () => {
    expect(withDevVar("A=1\nPOC_ACCESS_KEY=\nB=2\n", "POC_ACCESS_KEY", "x")).toBe("A=1\nPOC_ACCESS_KEY=x\nB=2\n");
    expect(withDevVar("A=1", "POC_ACCESS_KEY", "x")).toBe("A=1\nPOC_ACCESS_KEY=x\n");
    expect(withDevVar("A=1\n", "POC_ACCESS_KEY", "x")).toBe("A=1\nPOC_ACCESS_KEY=x\n");
    expect(withDevVar("", "POC_ACCESS_KEY", "x")).toBe("POC_ACCESS_KEY=x\n");
  });
});

describe("story 4.7: the quick start's commands, as create:check reads them", () => {
  const doc = [
    "# Quick start",
    "",
    "```sh",
    "npm create @tangebricks@latest my-app",
    "cd my-app",
    "npm run dev",
    "```",
    "",
    "```sh",
    "npm create @tangebricks@latest my-app -- --preset b2b-workspace-app --yes --no-install",
    "```",
    "",
    "```ts",
    "not a command: only sh blocks are read",
    "```",
    "",
    "```sh",
    "# a comment line is not a command",
    "npx wrangler login   # once",
    "npm run deploy",
    "```",
  ].join("\n");
  const offered = ["reference-ai-saas", "b2b-workspace-app"];

  test("every line of every sh block, trailing comment stripped, classified", () => {
    expect(quickStartCommands(doc)).toEqual([
      { line: 4, text: "npm create @tangebricks@latest my-app", kind: "create" },
      { line: 5, text: "cd my-app", kind: "cd" },
      { line: 6, text: "npm run dev", kind: "dev" },
      { line: 10, text: "npm create @tangebricks@latest my-app -- --preset b2b-workspace-app --yes --no-install", kind: "create" },
      { line: 19, text: "npx wrangler login", kind: "account" },
      { line: 20, text: "npm run deploy", kind: "deploy" },
    ]);
  });

  test("create lines become cases: folder, the words after it, preset (default when none) and whether they install", () => {
    const cases = quickStartCases(quickStartCommands(doc), "reference-ai-saas");
    expect(cases.map(({ line, dir, rest, preset, install }) => ({ line, dir, rest, preset, install }))).toEqual([
      { line: 4, dir: "my-app", rest: [], preset: "reference-ai-saas", install: true },
      { line: 10, dir: "my-app", rest: ["--", "--preset", "b2b-workspace-app", "--yes", "--no-install"], preset: "b2b-workspace-app", install: false },
    ]);
    // A repeated folder is made unique with its line number, so each line gets an empty folder.
    expect(quickStartFolders(cases)).toEqual(["my-app", "my-app-10"]);
  });

  test("options before `--` stay with npm: they do not pick the preset or skip the install", () => {
    const [k] = quickStartCases(
      [{ line: 1, text: "npm create @tangebricks@latest my-app --preset b2b-workspace-app --no-install", kind: "create" }],
      "reference-ai-saas",
    );
    expect({ preset: k!.preset, install: k!.install }).toEqual({ preset: "reference-ai-saas", install: true });
  });

  test("an unknown line fails, naming its line; so does a create line with no folder or an unoffered preset", () => {
    const drifted = doc.replace(
      "npm run dev\n",
      "npm run dev\npnpm dlx create-tangebricks my-app\nnpm create @tangebricks@latest\nnpm create @tangebricks@latest x -- --preset nope\n",
    );
    expect(quickStartProblems(quickStartCommands(drifted), offered, "reference-ai-saas")).toEqual([
      "docs/quick-start.md:7: `pnpm dlx create-tangebricks my-app` is not run or accounted for by create:check",
      "docs/quick-start.md:8: `npm create @tangebricks@latest` names no folder",
      'docs/quick-start.md:9: `npm create @tangebricks@latest x -- --preset nope` asks for preset "nope", which is not offered',
      "docs/quick-start.md: no `npm create` line creates and installs the offered preset b2b-workspace-app",
    ]);
  });

  test("every offered preset must be created and installed by a documented line (a --no-install line does not count)", () => {
    expect(quickStartProblems(quickStartCommands(doc), offered, "reference-ai-saas")).toEqual([
      "docs/quick-start.md: no `npm create` line creates and installs the offered preset b2b-workspace-app",
    ]);
    const both = doc.replace("```\n\n```ts", "npm create @tangebricks@latest my-app -- --preset b2b-workspace-app\n```\n\n```ts");
    expect(quickStartProblems(quickStartCommands(both), offered, "reference-ai-saas")).toEqual([]);
  });

  test("the real docs/quick-start.md: no unknown line, and its create lines install every offered preset", () => {
    const commands = quickStartCommands(readFileSync(new URL("../../docs/quick-start.md", import.meta.url), "utf8"));
    expect(commands.filter((c) => c.kind === "unknown")).toEqual([]);
    expect(commands.some((c) => c.kind === "create")).toBe(true);
    expect(
      quickStartProblems(
        commands,
        OFFERED_PRESETS.map((p) => p.name),
        DEFAULT_PRESET,
      ),
    ).toEqual([]);
    const covered = new Set(quickStartCases(commands, DEFAULT_PRESET).map((k) => k.preset));
    for (const preset of OFFERED_PRESETS) expect(covered.has(preset.name), preset.name).toBe(true);
  });
});

describe("story 4.24: docs/start.txt's commands, checked against the quick start", () => {
  const quickStart = [
    "# Quick start",
    "",
    "```sh",
    "npm create @tangebricks@latest my-app",
    "cd my-app",
    "npm run dev",
    "```",
    "",
    "`npm run add-entity notes title:text! done:boolean` adds a table; `npx wrangler secret put <NAME>` sets a secret.",
    "",
    "```sh",
    "npx wrangler login   # once",
    "npm run deploy",
    "```",
  ].join("\n");
  const start = [
    "Steps for an agent. Lines that start with $ are commands.",
    "",
    "  $ npm create @tangebricks@latest my-app",
    "  $ cd my-app",
    "  $ npm run dev   # keep it running",
    "Prose that mentions npm run dev or $HOME is not a command.",
    "  $ npm run add-entity notes title:text! done:boolean",
    "  $ npx wrangler login",
    "  $ npm run deploy",
  ].join("\n");

  test("command lines are the `$ ` lines, trailing comment stripped, classified as create:check classifies them", () => {
    expect(startTxtCommands(start)).toEqual([
      { line: 3, text: "npm create @tangebricks@latest my-app", kind: "create" },
      { line: 4, text: "cd my-app", kind: "cd" },
      { line: 5, text: "npm run dev", kind: "dev" },
      { line: 7, text: "npm run add-entity notes title:text! done:boolean", kind: "add-entity" },
      { line: 8, text: "npx wrangler login", kind: "account" },
      { line: 9, text: "npm run deploy", kind: "deploy" },
    ]);
    expect(startTxtProblems(start, quickStart)).toEqual([]);
  });

  test("a planted command the quick start lacks fails, and so does one it has that no check accounts for", () => {
    const planted = start.replace("  $ npm run deploy", "  $ npm run deploy\n  $ npx wrangler deploy --env production\n  $ npx wrangler secret put <NAME>");
    expect(startTxtProblems(planted, quickStart)).toEqual([
      "docs/start.txt:10: `npx wrangler deploy --env production` is not in docs/quick-start.md",
      "docs/start.txt:10: `npx wrangler deploy --env production` is not run or accounted for by create:check",
      "docs/start.txt:11: `npx wrangler secret put <NAME>` is not run or accounted for by create:check",
    ]);
    // A create line with another folder or flag is another command: the quick start must have it as written.
    expect(startTxtProblems("$ npm create @tangebricks@latest my-app -- --yes", quickStart)).toEqual([
      "docs/start.txt:1: `npm create @tangebricks@latest my-app -- --yes` is not in docs/quick-start.md",
    ]);
    expect(startTxtProblems("no commands at all", quickStart)).toEqual(["docs/start.txt: no command lines (lines that start with `$ `)"]);
  });

  test("the real docs/start.txt: every command is in the real docs/quick-start.md and accounted for by create:check", () => {
    const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    const commands = startTxtCommands(read("docs/start.txt"));
    expect(commands.some((c) => c.kind === "create")).toBe(true);
    expect(commands.some((c) => c.kind === "deploy")).toBe(true);
    expect(startTxtProblems(read("docs/start.txt"), read("docs/quick-start.md"))).toEqual([]);
  });
});
