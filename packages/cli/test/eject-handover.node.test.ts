// Story 6.6: an ejected app takes over the database of an app deployed with Tangebricks, ships its own deploy workflow,
// serves its landing page, and says what it lacks. The hand-over runs here on a real SQLite database (node:sqlite) with
// the reference app's own migrations; `pnpm eject:check` runs it again with the folder's real wrangler on a local D1.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import YAML from "yaml";
import { catalog } from "@tangebricks/assembler/catalog";
import { assemble } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { exportBlueprintBundle, toAssemblerBlueprint } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import { ASSET_SECURITY_HEADERS as GATE_ASSET_HEADERS } from "../../deploy/src/worker/gate.ts";
import { ADOPT_LIBRARY, ADOPT_SCRIPT, ASSETS_MODULE, DEPLOY_WORKFLOW, planEject, writeEject } from "../src/index.ts";
import { blueprintFromInput } from "../src/bin.ts";
import {
  DEFAULT_WRANGLER_TABLE,
  PIPELINE_MIGRATIONS_TABLE,
  adoptDatabase,
  adoptionSql,
  main as adoptMain,
  migrationFiles,
  planAdoption,
  readWranglerDatabase,
  wrongDatabase,
} from "../src/adopt-database.ts";
import type { Execute, MigrationFile } from "../src/adopt-database.ts";
import { ASSET_SECURITY_HEADERS, WORKFLOW_ACTIONS, WORKFLOW_SECRETS, adoptLibrary, wireAssets } from "../src/ejected-files.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const reference = JSON.parse(readFileSync(join(repoRoot, "presets", "reference-ai-saas.blueprint.json"), "utf8")) as Record<string, unknown>;
const DATE = "2026-12-01";

const made: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "px-eject-handover-"));
  made.push(dir);
  return dir;
};
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const ejected = (() => {
  const result = planEject({ blueprint: reference, catalog, repoRoot, date: DATE, mode: "vendor" });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result;
})();
const files = ejected.files;
const migrations = Object.entries(files)
  .filter(([path]) => /^migrations\/[^/]+\.sql$/.test(path))
  .map(([path, sql]) => ({ name: path.slice("migrations/".length), sql }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A SQLite database behind the hand-over's Execute: statements split as wrangler splits them, SELECTs return rows. */
function sqliteExecute(db: DatabaseSync, seen: string[] = []): Execute {
  return async (sql) => {
    seen.push(sql);
    return sql
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((statement) => {
        if (/^select\b/i.test(statement))
          return {
            results: db
              .prepare(statement)
              .all()
              .map((r) => ({ ...r })),
          };
        db.exec(statement);
        return { results: [] };
      });
  };
}

/**
 * A database as a Tangebricks deploy leaves it: every migration run, each recorded with its sha256 (the first under an
 * older counter, as after a renumbering), and one row of the app's data.
 */
function tangebricksMigrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE ${PIPELINE_MIGRATIONS_TABLE} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  for (const [i, m] of migrations.entries()) {
    db.exec(m.sql);
    const recorded = i === 0 ? m.name.replace(/^\d+_/, "0999_") : m.name;
    db.prepare(`INSERT INTO ${PIPELINE_MIGRATIONS_TABLE} (name, sha256, applied_at) VALUES (?, ?, ?)`).run(
      recorded,
      sha256(m.sql),
      `2026-11-0${(i % 9) + 1}T00:00:00.000Z`,
    );
  }
  db.exec("CREATE TABLE app_data (note TEXT)");
  db.exec("INSERT INTO app_data (note) VALUES ('kept')");
  return db;
}

const fileList = (): MigrationFile[] => migrations.map((m) => ({ name: m.name, sha256: sha256(m.sql) }));
const wranglerNames = (db: DatabaseSync) =>
  db
    .prepare(`SELECT name FROM ${DEFAULT_WRANGLER_TABLE} ORDER BY id`)
    .all()
    .map((r) => String(r.name));
const quiet = () => {};

describe("planning the hand-over", () => {
  const files = [
    { name: "0001_a.sql", sha256: "a".repeat(64) },
    { name: "0002_b.sql", sha256: "b".repeat(64) },
    { name: "0003_c.sql", sha256: "c".repeat(64) },
  ];
  test("a migration that ran is matched without its counter and recorded under this folder's file name; one that never ran stays pending", () => {
    const plan = planAdoption(
      files,
      [
        { name: "0007_a.sql", sha256: "a".repeat(64), appliedAt: "t1" },
        { name: "0002_b.sql", sha256: "b".repeat(64), appliedAt: "t2" },
      ],
      [],
    );
    expect(plan).toEqual({
      problems: [],
      adopt: [
        { name: "0001_a.sql", appliedAt: "t1" },
        { name: "0002_b.sql", appliedAt: "t2" },
      ],
      already: [],
      pending: ["0003_c.sql"],
      strays: [],
      leftTables: [],
    });
  });

  test("rows already in wrangler's table are not written again; ones that name no file are reported, not touched", () => {
    const plan = planAdoption(files, [{ name: "0001_a.sql", sha256: "a".repeat(64), appliedAt: "t" }], ["0001_a.sql", "0099_old.sql"]);
    expect(plan).toMatchObject({ problems: [], adopt: [], already: ["0001_a.sql"], pending: ["0002_b.sql", "0003_c.sql"], strays: ["0099_old.sql"] });
  });

  test("refuses a migration whose sha256 differs from the file, and one that ran but is not in migrations/", () => {
    const plan = planAdoption(
      files,
      [
        { name: "0001_a.sql", sha256: "f".repeat(64), appliedAt: "t" },
        { name: "0004_d.sql", sha256: "d".repeat(64), appliedAt: "t" },
      ],
      [],
    );
    expect(plan.problems).toHaveLength(2);
    expect(plan.problems[0]).toContain("the SQL that ran is not the SQL in this folder");
    expect(plan.problems[1]).toContain("0004_d.sql ran on this database but is not in migrations/");
  });

  test("the writes are idempotent SQL with wrangler's own table shape; a name that is not a plain file name is refused", () => {
    const sql = adoptionSql("d1_migrations", [{ name: "0001_a.sql", appliedAt: "2026-11-01T00:00:00.000Z" }]);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP');
    expect(sql).toContain(`INSERT OR IGNORE INTO "d1_migrations" (name, applied_at) VALUES ('0001_a.sql', '2026-11-01T00:00:00.000Z')`);
    expect(() => adoptionSql("d1_migrations", [{ name: "x'; DROP TABLE users; --.sql", appliedAt: "t" }])).toThrow();
    expect(() => adoptionSql("d1; DROP", [])).toThrow();
  });
});

describe("the hand-over on a database a Tangebricks deploy migrated (the reference app's migrations, real SQLite)", () => {
  test("records every migration that ran for wrangler, in file order, keeps the data, and a second run writes nothing", async () => {
    const db = tangebricksMigrated();
    const first = await adoptDatabase({ execute: sqliteExecute(db), files: fileList(), log: quiet });
    expect(first).toMatchObject({ ok: true, written: migrations.length });
    expect(wranglerNames(db)).toEqual(migrations.map((m) => m.name));
    const columns = db
      .prepare(`PRAGMA table_info(${DEFAULT_WRANGLER_TABLE})`)
      .all()
      .map((c) => `${String(c.name)} ${String(c.type)}`);
    expect(columns).toEqual(["id INTEGER", "name TEXT", "applied_at TIMESTAMP"]);
    // the pipeline's applied_at is carried over
    expect(db.prepare(`SELECT applied_at FROM ${DEFAULT_WRANGLER_TABLE} WHERE name = ?`).get(migrations[1]!.name)).toMatchObject({
      applied_at: "2026-11-02T00:00:00.000Z",
    });
    const writes: string[] = [];
    const second = await adoptDatabase({ execute: sqliteExecute(db, writes), files: fileList(), log: quiet });
    expect(second).toMatchObject({ ok: true, written: 0 });
    expect(writes.filter((sql) => !/^\s*select/i.test(sql))).toEqual([]);
    expect(wranglerNames(db)).toHaveLength(migrations.length);
    expect(db.prepare("SELECT note FROM app_data").all()).toEqual([{ note: "kept" }]);
  });

  test("a dry run and the check write nothing; the check fails while the hand-over is due and passes after it", async () => {
    const db = tangebricksMigrated();
    const seen: string[] = [];
    const lines: string[] = [];
    expect(await adoptDatabase({ execute: sqliteExecute(db, seen), files: fileList(), dryRun: true, log: (l) => lines.push(l) })).toMatchObject({
      ok: true,
      written: 0,
    });
    expect(await adoptDatabase({ execute: sqliteExecute(db, seen), files: fileList(), check: true, log: (l) => lines.push(l) })).toMatchObject({
      ok: false,
      written: 0,
    });
    expect(seen.every((sql) => /^\s*select/i.test(sql))).toBe(true);
    expect(lines.join("\n")).toContain("would record");
    expect(lines.join("\n")).toContain("the hand-over is due");
    await adoptDatabase({ execute: sqliteExecute(db), files: fileList(), log: quiet });
    expect(await adoptDatabase({ execute: sqliteExecute(db), files: fileList(), check: true, log: quiet })).toMatchObject({ ok: true });
  });

  test("a changed migration is refused with nothing written", async () => {
    const db = tangebricksMigrated();
    const changed = fileList().map((f, i) => (i === 3 ? { ...f, sha256: sha256("-- edited\n") } : f));
    const seen: string[] = [];
    const lines: string[] = [];
    const result = await adoptDatabase({ execute: sqliteExecute(db, seen), files: changed, log: (l) => lines.push(l) });
    expect(result.ok).toBe(false);
    expect(lines.join("\n")).toContain("refused, nothing written");
    expect(seen.every((sql) => /^\s*select/i.test(sql))).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").all(DEFAULT_WRANGLER_TABLE)).toEqual([]);
  });

  test("a database no Tangebricks deploy migrated has nothing to hand over: refused, but the deploy workflow's check passes", async () => {
    const db = new DatabaseSync(":memory:");
    expect(await adoptDatabase({ execute: sqliteExecute(db), files: fileList(), log: quiet })).toMatchObject({ ok: false, written: 0 });
    expect(await adoptDatabase({ execute: sqliteExecute(db), files: fileList(), check: true, log: quiet })).toMatchObject({ ok: true });
  });
});

describe("the hand-over script the ejected folder ships", () => {
  test("its code is the checked TypeScript source with its types removed and no command footer; it imports only node: modules, and its README step works", async () => {
    const library = files[ADOPT_LIBRARY]!;
    expect(library).toBe(adoptLibrary(library.split("\n")[0]!));
    expect(library.split("\n")[0]).toMatch(/^\/\/ Ejected from Tangebricks .* This code is yours to edit\.$/);
    expect([...library.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]).every((spec) => spec!.startsWith("node:"))).toBe(true);
    expect(library).not.toMatch(/:\s*(?:string|number|boolean|Execute)\b[,)=;]/);
    expect(library).not.toContain("process.argv[1]");
    expect(library).not.toContain("process.exitCode");
    expect(JSON.parse(files["package.json"]!).scripts["adopt-database"]).toBe(`node ${ADOPT_SCRIPT}`);

    // The ejected code itself (not the source) hands over a database migrated the Tangebricks way.
    const out = join(scratch(), "app");
    expect(writeEject(out, files, { repoRoot })).toEqual([]);
    const shipped = (await import(pathToFileURL(join(out, ADOPT_LIBRARY)).href)) as { main: typeof adoptMain };
    const db = tangebricksMigrated();
    const lines: string[] = [];
    expect(await shipped.main(["--local"], { cwd: out, execute: sqliteExecute(db), log: (l) => lines.push(l) })).toBe(0);
    expect(lines.join("\n")).toContain(`handed over ${migrations.length} migration(s)`);
    expect(wranglerNames(db)).toEqual(migrations.map((m) => m.name));
    expect(await shipped.main(["--local", "--check"], { cwd: out, execute: sqliteExecute(db), log: quiet })).toBe(0);
  });

  test("reads the database, its migrations folder and wrangler's table from wrangler.jsonc; arguments are checked", async () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files, { repoRoot })).toEqual([]);
    expect(readWranglerDatabase(out)).toEqual({
      database: "reference-ai-saas",
      databaseId: "REPLACE_AT_DEPLOY",
      migrationsDir: "migrations",
      table: "d1_migrations",
    });
    expect(readWranglerDatabase(out, "DB").database).toBe("reference-ai-saas");
    expect(() => readWranglerDatabase(out, "OTHER")).toThrow(/no D1 database "OTHER"/);
    expect(migrationFiles(join(out, "migrations"))).toEqual(fileList());
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    expect(await adoptMain([], { cwd: out, log })).toBe(2);
    expect(await adoptMain(["--remote", "--local"], { cwd: out, log })).toBe(2);
    expect(await adoptMain(["--remote", "--force"], { cwd: out, log })).toBe(2);
    expect(await adoptMain(["--remote", "--database"], { cwd: out, log })).toBe(2);
    expect(lines.join("\n")).toContain("usage: node scripts/adopt-database.mjs");
    // A local migration file changed after eject: its bytes no longer match what ran, so the hand-over refuses.
    writeFileSync(join(out, "migrations", migrations[2]!.name), `${migrations[2]!.sql}\n-- changed\n`);
    const refusal: string[] = [];
    expect(await adoptMain(["--local"], { cwd: out, execute: sqliteExecute(tangebricksMigrated()), log: (l) => refusal.push(l) })).toBe(1);
    expect(refusal.join("\n")).toContain("the SQL that ran is not the SQL in this folder");
  });

  test("the command runs main unconditionally, so it never exits 0 having done nothing (through a junction or symlink too)", () => {
    expect(files[ADOPT_SCRIPT]).toContain(`import { main } from "./adopt-database.lib.mjs";\n\nprocess.exitCode = await main(process.argv.slice(2));\n`);
    expect(files[ADOPT_SCRIPT]).not.toContain("process.argv[1]");
    const root = scratch();
    const out = join(root, "app");
    expect(writeEject(out, files, { repoRoot })).toEqual([]);
    const link = join(root, "linked-app");
    symlinkSync(out, link, process.platform === "win32" ? "junction" : "dir");
    for (const folder of [out, link]) {
      // No arguments: main runs and prints its usage (exit 2); the old footer would have exited 0 through the link.
      const run = spawnSync(process.execPath, [join(folder, ADOPT_SCRIPT)], { cwd: folder, encoding: "utf8" });
      expect(run.status, `${folder}: ${run.stderr}`).toBe(2);
      expect(run.stdout).toContain("usage: node scripts/adopt-database.mjs");
    }
  });

  test("--remote first checks that wrangler.jsonc's id is the database it names; refuses otherwise unless --force-database", async () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files, { repoRoot })).toEqual([]);
    const config = readFileSync(join(out, "wrangler.jsonc"), "utf8");
    writeFileSync(join(out, "wrangler.jsonc"), config.replace("REPLACE_AT_DEPLOY", "uuid-mine"));
    const configured = readWranglerDatabase(out);
    expect(wrongDatabase(configured, [{ uuid: "uuid-mine", name: "reference-ai-saas" }])).toBeUndefined();
    expect(wrongDatabase(configured, [{ uuid: "uuid-mine", name: "someone-elses-db" }])).toContain('is the database "someone-elses-db"');
    expect(wrongDatabase(configured, [])).toContain("no D1 database with id uuid-mine");
    expect(wrongDatabase({ ...configured, databaseId: "REPLACE_AT_DEPLOY" }, [])).toContain("no database_id yet");

    const lines: string[] = [];
    const seen: string[] = [];
    const db = tangebricksMigrated();
    const other = async () => [{ uuid: "uuid-mine", name: "someone-elses-db" }];
    expect(await adoptMain(["--remote"], { cwd: out, execute: sqliteExecute(db, seen), listDatabases: other, log: (l) => lines.push(l) })).toBe(1);
    expect(seen).toEqual([]);
    expect(lines.join("\n")).toContain("id uuid-mine");
    expect(lines.join("\n")).toContain("refused, nothing written: database_id uuid-mine is the database");
    expect(await adoptMain(["--remote", "--force-database"], { cwd: out, execute: sqliteExecute(db), listDatabases: other, log: quiet })).toBe(0);
    const mine = async () => [{ uuid: "uuid-mine", name: "reference-ai-saas" }];
    expect(await adoptMain(["--remote", "--check", "--database", "DB"], { cwd: out, execute: sqliteExecute(db), listDatabases: mine, log: quiet })).toBe(0);
  });

  test("a migration renumbered after wrangler recorded it is refused, in the hand-over and in --check, with how to fix it", async () => {
    const files = [
      { name: "0001_a.sql", sha256: "a".repeat(64) },
      { name: "0003_b.sql", sha256: "b".repeat(64) },
    ];
    const plan = planAdoption(files, [], ["0001_a.sql", "0002_b.sql"]);
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toContain("migrations/0003_b.sql is recorded in wrangler's table as 0002_b.sql");
    expect(plan.problems[0]).toContain("Rename the file back to 0002_b.sql");
    expect(plan.strays).toEqual([]);

    // A database wrangler alone migrated: --check refuses the renumbered file too.
    const db = new DatabaseSync(":memory:");
    db.exec('CREATE TABLE "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
    db.exec("INSERT INTO d1_migrations (name) VALUES ('0001_a.sql'), ('0002_b.sql')");
    const lines: string[] = [];
    expect(await adoptDatabase({ execute: sqliteExecute(db), files, check: true, log: (l) => lines.push(l) })).toMatchObject({ ok: false });
    expect(lines.join("\n")).toContain("renumbered after it ran");
    expect(
      await adoptDatabase({ execute: sqliteExecute(db), files: [files[0]!, { name: "0002_b.sql", sha256: "b".repeat(64) }], check: true, log: quiet }),
    ).toMatchObject({
      ok: true,
    });
  });

  test("keeps the migrations byte for byte in git (.gitattributes)", () => {
    expect(files[".gitattributes"]).toMatch(/^migrations\/\*\.sql -text$/m);
  });
});

describe("the deploy workflow (.github/workflows/deploy.yml), validated offline", () => {
  const text = files[DEPLOY_WORKFLOW]!;
  const workflow = YAML.parse(text) as {
    name: string;
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<
      string,
      { "runs-on": string; steps: Array<{ name: string; uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }> }
    >;
  };
  const steps = workflow.jobs.deploy!.steps;
  const byName = (name: string) => steps.find((s) => s.name === name)!;

  test("is valid YAML: runs on pushes to main and by hand, deploys only from main, reads the repository only", () => {
    expect(workflow.name).toBe("Deploy");
    expect(workflow.on).toEqual({ push: { branches: ["main"] }, workflow_dispatch: null });
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.deploy!["runs-on"]).toBe("ubuntu-latest");
    expect((workflow.jobs.deploy as { if?: string }).if).toBe("github.ref == 'refs/heads/main'");
    expect(text).toContain("must only add");
    expect(text).toContain("applied BEFORE the new code is deployed");
  });

  test("pins each action to a release commit, with the version beside it", () => {
    for (const action of Object.values(WORKFLOW_ACTIONS)) {
      expect(action.uses).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
      expect(text).toContain(`uses: ${action.uses} # ${action.version}`);
    }
    expect(steps.filter((s) => s.uses).every((s) => /@[0-9a-f]{40}$/.test(s.uses!))).toBe(true);
  });

  test("installs with npm ci and no install scripts, type-checks, builds, checks the database id and the hand-over on the migrated database, migrates with wrangler, deploys with wrangler", () => {
    expect(steps.map((s) => s.uses ?? s.run!.trim())).toEqual([
      WORKFLOW_ACTIONS.checkout.uses,
      WORKFLOW_ACTIONS.setupNode.uses,
      "npm ci --ignore-scripts",
      "npm run typecheck",
      "npm run build",
      "npm test",
      expect.stringContaining("grep -q REPLACE_AT_DEPLOY wrangler.jsonc"),
      "npm run adopt-database -- --remote --check --database DB",
      "npx wrangler d1 migrations apply DB --remote",
      "npx wrangler deploy",
    ]);
    expect(byName("Set up Node.js").with).toEqual({ "node-version": "24", cache: "npm" });
    const pkg = JSON.parse(files["package.json"]!) as { scripts: Record<string, string> };
    for (const script of ["typecheck", "build", "adopt-database", "test"]) expect(pkg.scripts[script], script).toBeDefined();
  });

  test("story 4.26: the tests run after Build and before the first step that sees a Cloudflare secret", () => {
    const names = steps.map((s) => s.name);
    const test = names.indexOf("Test");
    const firstSecret = steps.findIndex((s) => s.env !== undefined || JSON.stringify(s).includes("secrets."));
    expect(byName("Test").run!.trim()).toBe("npm test");
    expect(byName("Test").env).toBeUndefined();
    expect(test).toBe(names.indexOf("Build") + 1);
    expect(firstSecret).toBeGreaterThan(test);
  });

  test("only the wrangler steps get the Cloudflare secrets, from repository secrets; no value is in the file", () => {
    const withSecrets = steps.filter((s) => s.env).map((s) => s.name);
    expect(withSecrets).toEqual(["Check that no migration hand-over is due", "Apply migrations (before the deploy; they must only add)", "Deploy"]);
    for (const name of withSecrets) expect(byName(name).env).toEqual(Object.fromEntries(WORKFLOW_SECRETS.map((s) => [s, `\${{ secrets.${s} }}`])));
    // no account id or token: the only long hex strings are the pinned action commits
    expect(text.replace(/@[0-9a-f]{40} #/g, "@<commit> #")).not.toMatch(/[0-9a-f]{32}/);
  });

  test("without a lockfile (--no-lockfile) it installs with npm install and no npm cache, and says how to switch back", () => {
    const result = planEject({ blueprint: reference, catalog, repoRoot, date: DATE, lockfile: false, mode: "vendor" });
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const unlocked = result.files[DEPLOY_WORKFLOW]!;
    const parsed = YAML.parse(unlocked) as { jobs: { deploy: { steps: Array<{ name: string; run?: string; with?: Record<string, string> }> } } };
    expect(parsed.jobs.deploy.steps.find((s) => s.name === "Install")!.run).toBe("npm install --ignore-scripts --no-package-lock");
    expect(parsed.jobs.deploy.steps.find((s) => s.name === "Set up Node.js")!.with).toEqual({ "node-version": "24" });
    expect(unlocked).not.toMatch(/^\s+run: npm ci/m);
    expect(unlocked).toContain("switch the Install step to `npm ci --ignore-scripts`");
    expect(result.files["README.md"]).toContain("ejected with `--no-lockfile`), so the workflow installs with");
  });

  test("an app ejected with --allow-stub-identity gets a workflow that only fails, with why", () => {
    const stub = { project: "stub-app", bricks: ["multi-workspace", "credit-wallet"] };
    const result = planEject({ blueprint: stub, catalog, repoRoot, date: DATE, allowStubIdentity: true, mode: "vendor" });
    if (!result.ok) throw new Error(result.errors.join("\n"));
    const refusing = YAML.parse(result.files[DEPLOY_WORKFLOW]!) as { jobs: { deploy: { steps: Array<{ uses?: string; run?: string; env?: unknown }> } } };
    const only = refusing.jobs.deploy.steps;
    expect(only).toHaveLength(1);
    expect(only[0]!.run).toContain("--allow-stub-identity");
    expect(only[0]!.run).toContain("exit 1");
    expect(only[0]!.env).toBeUndefined();
    expect(result.files[DEPLOY_WORKFLOW]).not.toContain("wrangler deploy");
    expect(result.files["README.md"]).toContain("only\nfails, so it is never deployed as it is");
  });
});

describe("what the ejected app has instead of the Tangebricks deploy wrapper", () => {
  test("its landing page is served by the app itself, with the same security headers the deploy added", async () => {
    expect(ASSET_SECURITY_HEADERS).toEqual(GATE_ASSET_HEADERS);
    expect(files[ASSETS_MODULE]).toBeDefined();
    expect(files["src/index.ts"]).toContain('import { serveAsset } from "./ejected-assets.ts";');
    expect(files["src/index.ts"]).toMatch(
      /\nconst app = new Hono\(\);\n\/\/ Ejected: .*\napp\.notFound\(async \(c\) => \(await serveAsset\(c\.req\.raw, .*\.ASSETS\)\) \?\? c\.text\("404 Not Found", 404\)\);\n/,
    );
    expect(wireAssets("const app = 1;\nexport default {};\n", "ASSETS")).toBeUndefined();
    expect(wireAssets('import { Hono } from "hono";\nconst app = new Hono();\nconst app = new Hono();\n', "ASSETS")).toBeUndefined();

    const dir = scratch();
    writeFileSync(join(dir, "assets.ts"), files[ASSETS_MODULE]!);
    const mod = (await import(pathToFileURL(join(dir, "assets.ts")).href)) as {
      serveAsset: (request: Request, assets: { fetch(r: Request): Promise<Response> } | undefined) => Promise<Response | undefined>;
    };
    const assets = {
      fetch: async (r: Request) => (new URL(r.url).pathname === "/" ? new Response("<html>", { status: 200 }) : new Response("", { status: 404 })),
    };
    const page = await mod.serveAsset(new Request("https://app.example/"), assets);
    expect(page?.status).toBe(200);
    expect(page?.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await mod.serveAsset(new Request("https://app.example/missing"), assets)).toBeUndefined();
    expect(await mod.serveAsset(new Request("https://app.example/", { method: "POST" }), assets)).toBeUndefined();
    expect(await mod.serveAsset(new Request("https://app.example/"), undefined)).toBeUndefined();
  });

  test("an app with a landing page and no cron or queue (its entry ends `export default app;`) ejects, with its assets served", () => {
    const blueprint = {
      project: "assets-only",
      identity: "core-auth",
      bricks: [{ id: "core-auth", config: { authProfile: "paid" } }],
      assets: { "index.html": "<!doctype html><html><body>hi</body></html>" },
    };
    const assembled = assemble(blueprint, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("\n"));
    expect(assembled.files["src/index.ts"]).toMatch(/\nexport default app;\n?$/);
    const result = planEject({ blueprint, catalog, repoRoot, date: DATE, mode: "vendor" });
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.files[ASSETS_MODULE]).toBeDefined();
    expect(result.files["src/index.ts"]).toContain("app.notFound(async (c) => (await serveAsset(");
    expect(result.files["src/index.ts"]).toMatch(/\nexport default app;\n?$/);
    expect(result.files["public/index.html"]).toContain("hi");
  });

  test("the access key is an optional secret the app reads, not a gate; the settings a deploy set are named in the README", () => {
    const vars = files[".dev.vars.example"]!;
    expect(vars).toMatch(/^POC_ACCESS_KEY=$/m);
    expect(vars).not.toContain("# POC_ACCESS_KEY=");
    const readme = files["README.md"]!;
    expect(readme).toContain("There is no access-key gate in front of the app");
    for (const name of ["PX_APP_BASE_URL", "PX_ENVIRONMENT", "POC_ACCESS_KEY"]) expect(readme).toContain(`  - \`${name}\`:`);
    expect(readme).toContain("the workflows in it do not run");
    expect(readme).toContain("npm run adopt-database -- --remote");
    expect(readme).toContain(DEPLOY_WORKFLOW);
    expect(readme).toContain("eject it\n  again to another folder and compare");
  });

  test("a brick that runs isolated (its own Worker) is refused by name", () => {
    const leaf = "vector-memory";
    const isolatedCatalog = structuredClone(catalog) as Catalog;
    (isolatedCatalog.bricks[leaf]!.manifest as { isolation?: string }).isolation = "dispatch";
    const bricks = [{ id: "core-auth", config: { authProfile: "paid" } }, "multi-workspace", leaf];
    const result = planEject({
      blueprint: { project: "iso-app", identity: "core-auth", bricks },
      catalog: isolatedCatalog,
      repoRoot,
      date: DATE,
      mode: "vendor",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain(`brick "${leaf}" cannot be ejected yet: it runs isolated`);
  });
});

describe("ejecting a Studio export", () => {
  test("the export of a project ejects as the blueprint Studio assembles and deploys", () => {
    // The reference app's bricks and settings as Studio holds them (each brick with its config).
    const bricks = (reference.bricks as Array<string | { id: string; config?: Record<string, unknown> }>).map((b) =>
      typeof b === "string" ? { id: b, config: {} } : { id: b.id, config: b.config ?? {} },
    );
    const state = {
      project: "studio-app",
      identity: reference.identity,
      bricks,
      entities: [],
      workflows: [],
      secretRefs: [],
      metadata: {},
    } as unknown as BlueprintState;
    const bundle = exportBlueprintBundle(state, { revision: 3, semanticHash: "h".repeat(64) });
    expect(bundle.exportedRevision.revision).toBe(3);
    const fromExport = planEject({ blueprint: blueprintFromInput(JSON.parse(JSON.stringify(bundle))), catalog, repoRoot, date: DATE, mode: "vendor" });
    const fromState = planEject({ blueprint: toAssemblerBlueprint(state), catalog, repoRoot, date: DATE, mode: "vendor" });
    if (!fromExport.ok || !fromState.ok) throw new Error("did not eject");
    expect(fromExport.files).toEqual(fromState.files);
    // anything that is not an export is passed on unchanged
    expect(blueprintFromInput(reference)).toBe(reference);
  });
});
