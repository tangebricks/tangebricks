import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { build } from "esbuild";
import ts from "typescript";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { publishList } from "../scripts/lib/publish-list.ts";
import { PARTS_BUILDS, partsAppFiles, partsBuildProblems, wholeBrickImports } from "../scripts/lib/registry-parts.ts";
import { chargeRender, openWallet } from "../fixtures/brick-parts/src/wallet-ledger.ts";
import { createApp } from "../fixtures/brick-parts/src/workspace-guard.ts";

// Story 15.8 (#169): the sub-paths a brick exports beside `.`, so an app can use one part of it. They are published names:
// taking one away, or a name out of one, breaks somebody's app. So this file lists each of them in full, and shows from a
// bundle (not from the source text) that a part brings no route module and no hono along.
const root = resolve(import.meta.dirname, "..");
const DOC = "docs/using-bricks-outside-the-monorepo.md";

/** The only names a sub-path of a brick may have. */
const LAYOUT = ["./service", "./routes", "./middleware", "./client"];

interface Part {
  brick: string;
  subpath: string;
  /** The brick's own source files in the part's bundle. */
  files: string[];
  values: string[];
  types: string[];
}

const PARTS: Part[] = [
  {
    brick: "credit-wallet",
    subpath: "./service",
    files: ["charger.ts", "costs.ts", "credit-source.ts", "service.ts", "wallet.ts"],
    values: ["createWallet", "walletCharger"],
    types: [
      "ChargeActionOptions",
      "ChargeActionResult",
      "ChargeResult",
      "ConfirmResult",
      "CreditSource",
      "DeductResult",
      "GrantOptions",
      "GrantResult",
      "IdempotencyMatch",
      "OrderRow",
      "RefundResult",
      "TransferResult",
      "Wallet",
      "WalletCharger",
      "WalletOptions",
    ],
  },
  {
    brick: "multi-workspace",
    subpath: "./middleware",
    files: ["middleware.ts", "two-factor-rule.ts"],
    values: ["getRequestContext", "isAdminOrOwner", "requireNotSuspended", "requireWorkspaceId", "workspaceMiddleware"],
    types: ["AuthUser", "RequestContext", "WorkspaceContext", "WorkspaceEnv", "WorkspaceRole"],
  },
  {
    brick: "audit-trail",
    subpath: "./service",
    files: ["audit.ts"],
    values: ["AuditTrailService"],
    types: ["ActorType", "AuditEvent", "AuditListFilter", "CreateAuditEventInput"],
  },
  {
    brick: "edge-traffic-armor",
    subpath: "./middleware",
    files: ["armor.ts", "middleware.ts"],
    values: ["trafficArmorMiddleware"],
    types: ["ArmorEnv", "ArmorMiddlewareOptions"],
  },
];
/** Sub-paths that are not a part of the server side: a browser client with its own tests. */
const CLIENTS = ["integration-connections ./client"];

const exportsOf = (brick: string) =>
  (JSON.parse(readFileSync(join(root, "bricks", brick, "package.json"), "utf8")) as { exports: Record<string, string> }).exports;
const entryOf = (brick: string, subpath: string) => join(root, "bricks", brick, exportsOf(brick)[subpath]!);
const load = async (file: string) => (await import(pathToFileURL(file).href)) as Record<string, unknown>;

/** What a minified Worker bundle of everything `specifier` exports holds. */
async function bundleOf(brick: string, subpath: string) {
  const result = await build({
    stdin: { contents: `export * from "@tangebricks/${brick}${subpath.slice(1)}";`, resolveDir: join(root, "bricks", brick) },
    bundle: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    metafile: true,
    logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs).map((i) => i.split("\\").join("/"));
  const own = new RegExp(`(?:^|/)bricks/${brick}/src/(.+)$`);
  return {
    files: inputs.flatMap((i) => own.exec(i)?.[1] ?? []).sort(),
    otherBricks: inputs.filter((i) => /(?:^|\/)bricks\//.test(i) && !own.test(i)),
    routeLibraries: inputs.filter((i) => /\/node_modules\/(?:hono|@hono)\//.test(`/${i}`)),
    bytes: result.outputFiles[0]!.contents.length,
  };
}

describe("story 15.8: the sub-paths bricks export", () => {
  test("every sub-path of a published brick is listed here and has one of the four names; unpublished bricks have none", () => {
    const published = new Set(publishList(root).map((p) => p.dir));
    const found: string[] = [];
    for (const brick of readdirSync(join(root, "bricks"))) {
      if (!existsSync(join(root, "bricks", brick, "package.json"))) continue;
      const subpaths = Object.keys(exportsOf(brick)).filter((s) => s !== ".");
      for (const subpath of subpaths) expect(LAYOUT, `${brick} ${subpath}`).toContain(subpath);
      if (!published.has(`bricks/${brick}`)) expect(subpaths, brick).toEqual([]);
      found.push(...subpaths.map((s) => `${brick} ${s}`));
    }
    expect(found.sort()).toEqual([...PARTS.map((p) => `${p.brick} ${p.subpath}`), ...CLIENTS].sort());
  });

  test("each part exports exactly the names listed here, types included, and the main entry has every one of them", () => {
    const entries = PARTS.flatMap((p) => [entryOf(p.brick, p.subpath), entryOf(p.brick, ".")]);
    const { config } = ts.readConfigFile(join(root, "tsconfig.json"), (path) => ts.sys.readFile(path));
    const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);
    const program = ts.createProgram(entries, { ...options, noEmit: true });
    const checker = program.getTypeChecker();
    const namesOf = (file: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!).map((s) => s.name);
    for (const part of PARTS) {
      const names = namesOf(entryOf(part.brick, part.subpath));
      expect(names.sort(), part.brick).toEqual([...part.values, ...part.types].sort());
      expect(namesOf(entryOf(part.brick, ".")), part.brick).toEqual(expect.arrayContaining(names));
    }
  });

  test.each(PARTS)("$brick $subpath gives the same objects as the main entry", async ({ brick, subpath, values }) => {
    const part = await load(entryOf(brick, subpath));
    const whole = await load(entryOf(brick, "."));
    expect(Object.keys(part).sort()).toEqual([...values].sort());
    for (const name of values) expect(part[name], name).toBe(whole[name]);
  });

  test.each(PARTS)("$brick $subpath bundles only its own files: no route module, no hono, no other brick", async ({ brick, subpath, files }) => {
    const part = await bundleOf(brick, subpath);
    expect(part.files).toEqual(files);
    expect(part.otherBricks).toEqual([]);
    expect(part.routeLibraries).toEqual([]);
    // The same look at the whole brick finds both, so an empty list above means they are not there.
    const whole = await bundleOf(brick, ".");
    expect(whole.files).toContain("routes.ts");
    expect(whole.routeLibraries.length).toBeGreaterThan(0);
    // hono alone is about 20 KB of it.
    expect(whole.bytes - part.bytes).toBeGreaterThan(20_000);
  });
});

describe("story 15.8: the examples of the guide", () => {
  let mf: Miniflare;
  let db: D1Like;

  beforeAll(async () => {
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: "export default { fetch: () => new Response(null, { status: 404 }) };",
        compatibilityDate: "2026-10-01",
        d1Databases: ["DB"],
      }),
    );
    db = (await mf.getD1Database("DB")) as unknown as D1Like;
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  async function migrate(brick: string): Promise<void> {
    const dir = join(root, "bricks", brick);
    const { migrations } = JSON.parse(readFileSync(join(dir, "brick.manifest.json"), "utf8")) as { migrations: string[] };
    for (const file of migrations) await applyMigration(db, readFileSync(join(dir, file), "utf8"));
  }

  test.each(["wallet-ledger", "workspace-guard"])("the guide shows %s.ts as it is tested here", (name) => {
    const lines = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
    expect(lines(DOC)).toContain(`\`\`\`ts\n// src/${name}.ts\n${lines(`fixtures/brick-parts/src/${name}.ts`)}\`\`\`\n`);
  });

  test("wallet ledger only: no other brick's tables; a charge is taken once, from the job's workspace, never below zero", async () => {
    await migrate("credit-wallet");
    await db.prepare("CREATE TABLE render_jobs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL)").run();
    await db.prepare("INSERT INTO render_jobs VALUES ('j1','ws-a','ana'),('j2','ws-b','ben'),('j3','ws-none','cy')").run();
    const balances = async () =>
      (await db.prepare("SELECT workspace_id, balance_milli FROM credit_wallets ORDER BY workspace_id").all<{ workspace_id: string; balance_milli: number }>())
        .results;

    await openWallet(db, "ws-a");
    await openWallet(db, "ws-a");
    await db.prepare("INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES ('ws-b', 1000)").run();
    expect(await chargeRender(db, "j1")).toBe("charged");
    expect(await chargeRender(db, "j1")).toBe("charged");
    expect(await chargeRender(db, "j2")).toBe("no_credits");
    expect(await chargeRender(db, "unknown")).toBe("no_job");
    await expect(chargeRender(db, "j3")).rejects.toThrow("WALLET_NOT_FOUND");
    await openWallet(db, "ws-a"); // a wallet that was used is not filled again
    expect(await balances()).toEqual([
      { workspace_id: "ws-a", balance_milli: 8500 },
      { workspace_id: "ws-b", balance_milli: 1000 },
    ]);
    const { results } = await db.prepare("SELECT workspace_id, user_id, amount_milli FROM credit_ledger").all();
    expect(results).toEqual([{ workspace_id: "ws-a", user_id: "ana", amount_milli: -1500 }]);
  });

  test("workspace middleware only: a member reads their workspace; everybody else is refused", async () => {
    await migrate("multi-workspace");
    await db.prepare("CREATE TABLE notes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, text TEXT NOT NULL)").run();
    await db.prepare("INSERT INTO notes VALUES ('n1','ws-a','for a'),('n2','ws-b','for b')").run();
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id, suspended) VALUES ('ws-a','A','ana',0),('ws-b','B','ben',0),('ws-s','S','ana',1)").run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws-a','ana','owner'),('ws-b','ben','owner'),('ws-s','ana','owner')").run();
    const app = createApp(async (c, next) => {
      const uid = c.req.header("x-test-user"); // a stand-in: a real identity step verifies a session
      if (uid) c.set("user", { uid });
      await next();
    });
    const get = async (user: string | undefined, workspace: string | undefined, query = "") => {
      const headers = { ...(user ? { "x-test-user": user } : {}), ...(workspace ? { "x-workspace-id": workspace } : {}) };
      const res = await app.request(`/v1/notes${query}`, { headers }, { DB: db });
      return { status: res.status, body: (await res.json()) as unknown };
    };
    expect(await get("ana", "ws-a")).toEqual({ status: 200, body: { notes: [{ id: "n1", text: "for a" }] } });
    expect(await get("ana", "ws-a", "?workspaceId=ws-b")).toEqual({ status: 200, body: { notes: [{ id: "n1", text: "for a" }] } });
    expect((await get(undefined, "ws-a")).status).toBe(401);
    expect((await get("ana", undefined)).status).toBe(400);
    expect((await get("ana", "ws-b")).status).toBe(403);
    expect((await get("ana", "ws-s")).body).toMatchObject({ code: "WORKSPACE_SUSPENDED" });
  });

  test("a part still needs all of its brick's migrations: they make every table of the brick", async () => {
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    // The ledger example makes no order, and the guard example no invite.
    expect(results.map((r) => r.name)).toEqual(expect.arrayContaining(["credit_orders", "credit_action_costs", "mw_invites"]));
  });
});

describe("story 15.8: what `pnpm registry:check` checks of the app that uses parts", () => {
  test("the app imports bricks by sub-path only; a main import is a problem", () => {
    const versions = { "@tangebricks/credit-wallet": "3.1.0", "@tangebricks/multi-workspace": "3.1.0", "@tangebricks/sdk": "0.6.0" };
    const files = partsAppFiles({ repoRoot: root, versions, pins: { hono: "4.13.28", typescript: "5.9.3" }, wrangler: "4.162.0", workersTypes: "5.0.0" });
    expect(wholeBrickImports(files)).toEqual([]);
    expect(files["src/wallet-ledger.ts"]).toContain('from "@tangebricks/credit-wallet/service"');
    expect(files["src/workspace-guard.ts"]).toContain('from "@tangebricks/multi-workspace/middleware"');
    expect(wholeBrickImports({ "src/x.ts": 'import { createWallet } from "@tangebricks/credit-wallet";' })).toEqual([
      "src/x.ts imports @tangebricks/credit-wallet by its main entry",
    ]);
  });

  test("a build with a route module, the main entry, an unneeded hono or none of the brick fails", () => {
    const [queue, guard] = PARTS_BUILDS as [(typeof PARTS_BUILDS)[number], (typeof PARTS_BUILDS)[number]];
    const meta = (...inputs: string[]) => ({ inputs: Object.fromEntries(inputs.map((i) => [i, {}])) });
    const wallet = "node_modules/@tangebricks/credit-wallet/dist";
    expect(partsBuildProblems(meta(`${wallet}/service.js`, `${wallet}/wallet.js`), queue)).toEqual([]);
    expect(partsBuildProblems(meta(`${wallet}/service.js`, `${wallet}/routes.js`), queue)).toHaveLength(1);
    expect(partsBuildProblems(meta(`${wallet}/index.js`), queue)).toHaveLength(1);
    expect(partsBuildProblems(meta(`${wallet}/service.js`, "node_modules/hono/dist/hono.js"), queue)).toHaveLength(1);
    expect(partsBuildProblems(meta("src/queue.ts"), queue)).toHaveLength(1);
    const guardFile = "node_modules/@tangebricks/multi-workspace/dist/middleware.js";
    expect(partsBuildProblems(meta(guardFile, "node_modules/hono/dist/hono.js"), guard)).toEqual([]);
    expect(partsBuildProblems(meta(guardFile), guard)).toHaveLength(1);
  });
});
