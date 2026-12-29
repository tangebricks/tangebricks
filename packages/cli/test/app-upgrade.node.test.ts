// Story 4.31: `tangebricks upgrade` in an app ejected in registry mode (what every `npm create` template is), against an
// injected registry (no network): the current versions are the repository's own brick files, the newer ones are made
// here from them. npm install, the local migrations and the typecheck are stand-ins, and so is git.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { planEject, withEnvironments } from "../src/index.ts";
import { ADD_ENTITY_SCRIPT } from "../src/ejected-files.ts";
import { main as addEntity } from "../src/add-entity.ts";
import type { AddEntityConfig } from "../src/add-entity.ts";
import { readSpec, withHono } from "../src/app-hono.ts";
import { moveKind, needsAcknowledgement } from "../src/app-upgrade-plan.ts";
import { parseUpgradeArgs, upgradeApp, upgradeEnv, UPGRADE_SCRIPT, withUpgradeScript } from "../src/app-upgrade.ts";
import type { Ran, UpgradeDeps } from "../src/app-upgrade.ts";
import type { UpgradeRegistry } from "../src/npm-registry.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", "b2b-workspace-app.blueprint.json"), "utf8")) as Record<string, unknown>;
const ejected = planEject({ blueprint, catalog, repoRoot, date: "2026-12-21", mode: "registry" });
if (!ejected.ok) throw new Error(ejected.errors.join("\n"));
const files = ejected.files;
const config = JSON.parse(/const config = (.*);\n/.exec(files[ADD_ENTITY_SCRIPT]!)![1]!) as AddEntityConfig;
const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> };
const pinned = (name: string) => pkg.dependencies[name]!;

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The app as npm create writes it: eject's files with 4.30's env blocks, .dev.vars and a package-lock.json. */
function app(options: { envBlocks?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "px-upgrade-"));
  made.push(dir);
  const all: Record<string, string> = {
    ...files,
    "wrangler.jsonc": options.envBlocks === false ? files["wrangler.jsonc"]! : withEnvironments(files["wrangler.jsonc"]!, "b2b-workspace-app"),
    ".dev.vars": "BETTER_AUTH_SECRET=local\n",
    "package-lock.json": '{ "lockfileVersion": 3 }\n',
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Every file of the folder (node_modules aside) with its sha256. */
function snapshot(dir: string, sub = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, sub))) {
    const rel = sub ? `${sub}/${name}` : name;
    if (name === "node_modules") continue;
    if (statSync(join(dir, rel)).isDirectory()) Object.assign(out, snapshot(dir, rel));
    else
      out[rel] = createHash("sha256")
        .update(readFileSync(join(dir, rel)))
        .digest("hex");
  }
  return out;
}

/** A package's files at the repository's version: what its tarball carries that the command reads. */
function repoFiles(name: string): Map<string, Buffer> {
  const short = name.slice("@tangebricks/".length);
  const dir = existsSync(join(repoRoot, "bricks", short)) ? join(repoRoot, "bricks", short) : join(repoRoot, "packages", short);
  const out = new Map<string, Buffer>();
  for (const f of ["brick.manifest.json", "CHANGELOG.md", "package.json"]) if (existsSync(join(dir, f))) out.set(f, readFileSync(join(dir, f)));
  if (existsSync(join(dir, "migrations")))
    for (const f of readdirSync(join(dir, "migrations"))) out.set(`migrations/${f}`, readFileSync(join(dir, "migrations", f)));
  const hook = currentManifest[name];
  if (hook && out.has("brick.manifest.json")) {
    const m = JSON.parse(out.get("brick.manifest.json")!.toString("utf8")) as Record<string, unknown>;
    hook(m);
    out.set("brick.manifest.json", Buffer.from(JSON.stringify(m)));
  }
  return out;
}

/** A change to the current version's manifest too (both versions then carry it); reset after each use. */
let currentManifest: Record<string, (m: Record<string, unknown>) => void> = {};

interface Release {
  version: string;
  notes?: string;
  migrations?: Record<string, string>;
  manifest?: (m: Record<string, unknown>) => void;
  /** The hono the release is built with. */
  hono?: string;
}

/** The newer release of `name`: its repository files with the version, a CHANGELOG section, migrations and manifest changes. */
function release(name: string, r: Release): Map<string, Buffer> {
  const out = new Map(repoFiles(name));
  const manifest = out.get("brick.manifest.json");
  if (manifest) {
    const m = JSON.parse(manifest.toString("utf8")) as Record<string, unknown> & { migrations: string[] };
    m.version = r.version;
    for (const [file, sql] of Object.entries(r.migrations ?? {})) {
      m.migrations.push(`migrations/${file}`);
      out.set(`migrations/${file}`, Buffer.from(sql));
    }
    r.manifest?.(m);
    if (r.hono) m.npmDependencies = { ...(m.npmDependencies as object), hono: r.hono };
    out.set("brick.manifest.json", Buffer.from(JSON.stringify(m, null, 2)));
  }
  if (r.hono) {
    const p = JSON.parse(out.get("package.json")!.toString("utf8")) as { dependencies: Record<string, string> };
    p.dependencies.hono = r.hono;
    out.set("package.json", Buffer.from(JSON.stringify(p)));
  }
  out.set(
    "CHANGELOG.md",
    Buffer.from(
      `# Changelog\n\n## ${r.version} — ${r.notes ?? "a fixture release"}\n\n- What changed.\n\n${(out.get("CHANGELOG.md") ?? "").toString().replace(/^# Changelog\n/, "")}`,
    ),
  );
  return out;
}

/** A registry whose `latest` is the pinned version, except for the releases given. */
function fakeRegistry(releases: Record<string, Release>, offline: string[] = []): UpgradeRegistry & { packed: string[] } {
  const packed: string[] = [];
  return {
    packed,
    latest(name) {
      if (offline.includes(name)) return { ok: false, problem: `npm view ${name} failed: npm error code ENOTFOUND` };
      return { ok: true, value: releases[name]?.version ?? pinned(name) };
    },
    files(name, version) {
      packed.push(`${name}@${version}`);
      if (version === pinned(name)) return { ok: true, value: repoFiles(name) };
      if (releases[name]?.version === version) return { ok: true, value: release(name, releases[name]!) };
      return { ok: false, problem: `npm pack ${name}@${version} failed: E404` };
    },
  };
}

/** Stand-ins for npm, npx and git that record what ran; `fail` names a step that exits 1. */
function tools(fail?: "install" | "migrations" | "typecheck", git: { dirty?: string[]; repo?: boolean } = {}) {
  const ran: string[] = [];
  const exec = (command: "npm" | "npx", args: string[]): Ran => {
    const line = `${command} ${args.join(" ")}`;
    ran.push(line);
    if (fail === "install" && args[0] === "install") return { status: 1, output: "npm error code ERESOLVE\nnpm error could not resolve" };
    if (fail === "migrations" && args.includes("migrations")) return { status: 1, output: '✘ [ERROR] near "TABLE": syntax error' };
    if (fail === "typecheck" && args.includes("typecheck"))
      return { status: 2, output: "src/index.ts(12,3): error TS2305: Module has no exported member 'x'." };
    return { status: 0, output: "ok" };
  };
  const gitRun = (args: string[]): Ran => {
    ran.push(`git ${args.join(" ")}`);
    if (!git.repo) return { status: 128, output: "fatal: not a git repository" };
    if (args[0] === "rev-parse") return { status: 0, output: "true\n" };
    return { status: 0, output: (git.dirty ?? []).map((p) => ` M ${p}\n`).join("") };
  };
  return { ran, exec, git: gitRun };
}

function run(dir: string, argv: string[], registry: UpgradeRegistry, t = tools()): { code: number; out: string; ran: string[] } {
  const lines: string[] = [];
  const deps: UpgradeDeps = { registry, exec: t.exec, git: t.git, log: (l) => lines.push(l) };
  const code = upgradeApp(argv, dir, {}, deps);
  return { code, out: lines.join("\n"), ran: t.ran };
}

const PATCH = "@tangebricks/audit-trail";
const MAJOR = "@tangebricks/feature-flags";
const bump = (v: string, part: 0 | 1 | 2) => {
  const p = v.split("-")[0]!.split(".").map(Number);
  p[part]! += 1;
  for (let i = part + 1; i < 3; i++) p[i] = 0;
  return p.join(".");
};
const patch: Release = {
  version: bump(pinned(PATCH), 2),
  notes: "a fixture patch",
  migrations: { "0099_fixture_notes.sql": "CREATE TABLE IF NOT EXISTS audit_fixture (id TEXT PRIMARY KEY);\n" },
};
const major: Release = { version: bump(pinned(MAJOR), 0), notes: "a fixture major: read before upgrading" };
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");

describe("the move kinds", () => {
  test("releases, prereleases and what needs --accept-major", () => {
    expect(moveKind("1.2.3", "1.2.4")).toBe("patch");
    expect(moveKind("1.2.3", "2.0.0")).toBe("major");
    expect(moveKind("1.2.3", "1.2.3")).toBe("same");
    expect(moveKind("1.2.3", "1.2.2")).toBe("downgrade");
    expect(moveKind("0.6.0-rc.3", "0.6.0")).toBe("release");
    expect(moveKind("0.6.0-rc.3", "0.6.0-rc.10")).toBe("prerelease");
    expect(moveKind("0.6.0", "0.6.0-rc.3")).toBe("downgrade");
    expect(moveKind("0.6.0", "0.7.0-rc.1")).toBe("prerelease");
    expect(moveKind("^1.2.3", "1.2.4")).toBeNull();
    expect(needsAcknowledgement("0.6.0", "minor")).toBe(true);
    expect(needsAcknowledgement("1.6.0", "minor")).toBe(false);
    expect(needsAcknowledgement("0.6.0", "patch")).toBe(false);
    expect(needsAcknowledgement("0.6.0-rc.3", "release")).toBe(true);
    expect(parseUpgradeArgs(["--apply", "--accept-major", "core-auth", "--accept-major=sdk"])).toEqual({ apply: true, accept: ["core-auth", "sdk"] });
    expect(parseUpgradeArgs(["--accept-major"])).toMatch(/needs a brick name/);
    expect(parseUpgradeArgs(["--force"])).toMatch(/unknown argument --force/);
  });
});

describe("tangebricks upgrade (dry run)", () => {
  test("lists every move with its versions, kind and CHANGELOG sections, flags a destructive migration, and changes nothing", () => {
    const dir = app();
    const before = snapshot(dir);
    const destructive: Release = { version: bump(pinned("@tangebricks/public-api-keys"), 2), migrations: { "0099_drop.sql": "DROP TABLE api_keys;\n" } };
    const r = run(dir, [], fakeRegistry({ [PATCH]: patch, [MAJOR]: major, "@tangebricks/public-api-keys": destructive }));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${PATCH} ${pinned(PATCH)} -> ${patch.version} (patch)`);
    expect(r.out).toContain(`${patch.version}: a fixture patch`);
    expect(r.out).toContain("new migration audit-trail__0099_fixture_notes.sql");
    expect(r.out).toContain(`${MAJOR} ${pinned(MAJOR)} -> ${major.version} (MAJOR): refused`);
    expect(r.out).toContain("--accept-major feature-flags");
    expect(r.out).toMatch(/new migration public-api-keys__0099_drop\.sql \(DESTRUCTIVE: /);
    expect(r.out).toContain("held back: its migration 0099_drop.sql is destructive");
    expect(r.out).toContain("up to date: @tangebricks/");
    expect(r.out).toContain("Dry run: nothing was changed");
    expect(r.ran).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  test("offline: exits 1 naming the package, and changes nothing", () => {
    const dir = app();
    const before = snapshot(dir);
    for (const argv of [[], ["--apply"]]) {
      const r = run(dir, argv, fakeRegistry({ [PATCH]: patch }, ["@tangebricks/sdk"]));
      expect(r.code).toBe(1);
      expect(r.out).toContain("npm view @tangebricks/sdk failed");
      expect(r.out).toContain("nothing was changed");
    }
    expect(snapshot(dir)).toEqual(before);
  });

  test("a folder that is not a created app, or a vendored one, is refused", () => {
    const empty = mkdtempSync(join(tmpdir(), "px-upgrade-empty-"));
    made.push(empty);
    expect(run(empty, [], fakeRegistry({})).code).toBe(1);
    const dir = app();
    mkdirSync(join(dir, "vendor"));
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("vendors its Tangebricks packages");
  });
});

describe("tangebricks upgrade --apply", () => {
  test("a major is refused without --accept-major while the patch beside it applies; with the flag both apply", () => {
    const dir = app();
    const registry = fakeRegistry({ [PATCH]: patch, [MAJOR]: major });
    const first = run(dir, ["--apply"], registry);
    expect(first.code).toBe(0);
    expect(first.out).toContain("--accept-major feature-flags");
    expect(first.out).toContain("a fixture major: read before upgrading");
    const pkgAfter = JSON.parse(read(dir, "package.json")) as { dependencies: Record<string, string> };
    expect(pkgAfter.dependencies[PATCH]).toBe(patch.version);
    expect(pkgAfter.dependencies[MAJOR]).toBe(pinned(MAJOR));
    expect(first.ran.filter((l) => !l.startsWith("git"))).toEqual([
      "npm install --no-audit --no-fund",
      "npx wrangler d1 migrations apply DB --local",
      "npm run typecheck",
    ]);
    const second = run(dir, ["--apply", "--accept-major", "feature-flags"], registry);
    expect(second.code).toBe(0);
    expect((JSON.parse(read(dir, "package.json")) as typeof pkg).dependencies[MAJOR]).toBe(major.version);
    const lock = JSON.parse(read(dir, "project.json")) as {
      bricks: Array<{ id: string; version: string; capabilities: Record<string, string> }>;
      capabilities: Record<string, string>;
    };
    const flags = lock.bricks.find((b) => b.id === "feature-flags")!;
    expect(flags.version).toBe(major.version);
    for (const [cap, v] of Object.entries(flags.capabilities)) {
      expect(v).toBe(major.version);
      expect(lock.capabilities[cap]).toBe(major.version);
    }
  });

  test("a 0.x minor of the sdk needs --accept-major too", () => {
    const dir = app();
    const sdk = { version: bump(pinned("@tangebricks/sdk"), 1) };
    const refused = run(dir, ["--apply"], fakeRegistry({ "@tangebricks/sdk": sdk }));
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("(0.x MINOR): refused");
    expect(refused.out).toContain("--accept-major sdk");
    expect(read(dir, "package.json")).toBe(files["package.json"]);
    const accepted = run(dir, ["--apply", "--accept-major", "sdk"], fakeRegistry({ "@tangebricks/sdk": sdk }));
    expect(accepted.code).toBe(0);
    expect((JSON.parse(read(dir, "package.json")) as typeof pkg).dependencies["@tangebricks/sdk"]).toBe(sdk.version);
  });

  test("a brick with a new required secret or binding is held back with the reason while a patch beside it applies", () => {
    const dir = app();
    const secret: Release = {
      version: bump(pinned("@tangebricks/outbound-webhooks"), 2),
      manifest: (m) => {
        m.secrets = [...((m.secrets as unknown[]) ?? []), { name: "FIXTURE_SECRET", required: true }];
      },
    };
    const binding: Release = {
      version: bump(pinned("@tangebricks/in-app-notifications"), 2),
      manifest: (m) => {
        m.bindings = { ...(m.bindings as object), kv: [{ binding: "FIXTURE_KV" }] };
      },
    };
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch, "@tangebricks/outbound-webhooks": secret, "@tangebricks/in-app-notifications": binding }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("@tangebricks/outbound-webhooks");
    expect(r.out).toContain("held back: its manifest changes secrets");
    expect(r.out).toContain("held back: its manifest changes bindings");
    expect(r.out).toContain("take it by hand");
    const after = JSON.parse(read(dir, "package.json")) as typeof pkg;
    expect(after.dependencies[PATCH]).toBe(patch.version);
    expect(after.dependencies["@tangebricks/outbound-webhooks"]).toBe(pinned("@tangebricks/outbound-webhooks"));
    expect(after.dependencies["@tangebricks/in-app-notifications"]).toBe(pinned("@tangebricks/in-app-notifications"));
  });

  test("new migrations take the next counters after add-entity's and the user's own, in project.json order, registered with their sha256", () => {
    const dir = app();
    expect(addEntity(["notes"], config, dir, () => {})).toBe(0);
    const highest = readdirSync(join(dir, "migrations")).sort().pop()!;
    const n = Number(highest.slice(0, 4));
    writeFileSync(join(dir, "migrations", `${String(n + 1).padStart(4, "0")}_my_index.sql`), "CREATE INDEX IF NOT EXISTS notes_title ON notes(title);\n");
    const before = snapshot(dir);
    const webhooks: Release = {
      version: bump(pinned("@tangebricks/outbound-webhooks"), 2),
      migrations: { "0098_a.sql": "CREATE TABLE IF NOT EXISTS hook_a (id TEXT);\n", "0099_b.sql": "CREATE TABLE IF NOT EXISTS hook_b (id TEXT);\n" },
    };
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch, "@tangebricks/outbound-webhooks": webhooks }));
    expect(r.code).toBe(0);
    const lockOrder = (JSON.parse(files["project.json"]!) as { bricks: Array<{ id: string }> }).bricks.map((b) => b.id);
    const first = lockOrder.indexOf("audit-trail") < lockOrder.indexOf("outbound-webhooks") ? "audit-trail" : "outbound-webhooks";
    const expected =
      first === "audit-trail"
        ? ["audit-trail__0099_fixture_notes.sql", "outbound-webhooks__0098_a.sql", "outbound-webhooks__0099_b.sql"]
        : ["outbound-webhooks__0098_a.sql", "outbound-webhooks__0099_b.sql", "audit-trail__0099_fixture_notes.sql"];
    const names = expected.map((key, i) => `${String(n + 2 + i).padStart(4, "0")}_${key}`);
    const migrations = readdirSync(join(dir, "migrations")).sort();
    expect(migrations.slice(-3)).toEqual(names);
    const entry = read(dir, "src/index.ts");
    const list = JSON.parse(/const MIGRATIONS: ReadonlyArray<\{ name: string; sha256: string \}> = (\[[\s\S]*?\]);/.exec(entry)![1]!) as Array<{
      name: string;
      sha256: string;
    }>;
    expect(list.slice(-3).map((m) => m.name)).toEqual(names);
    for (const m of list.slice(-3))
      expect(m.sha256).toBe(
        createHash("sha256")
          .update(read(dir, `migrations/${m.name}`))
          .digest("hex"),
      );
    // Only the pins, the lock, the new migrations and the MIGRATIONS list changed; every other file is byte-identical.
    const after = snapshot(dir);
    const changed = Object.keys(after)
      .filter((p) => after[p] !== before[p])
      .sort();
    expect(changed).toEqual(["package.json", "project.json", "src/index.ts", ...names.map((x) => `migrations/${x}`)].sort());
    expect(read(dir, "src/index.ts").replace(/const MIGRATIONS[\s\S]*?\];/, "")).toBe(files["src/index.ts"]!.replace(/const MIGRATIONS[\s\S]*?\];/, ""));
    for (const path of ["wrangler.jsonc", ".dev.vars", ".dev.vars.example", "openapi.json", "mcp-tools.json"]) expect(after[path]).toBe(before[path]);
    for (const path of Object.keys(before).filter((p) => p.startsWith("scripts/"))) expect(after[path]).toBe(before[path]);
    // A second run has nothing left to do.
    const again = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch, "@tangebricks/outbound-webhooks": webhooks }));
    expect(again.out).toContain("Every @tangebricks package is at its latest version");
  });

  test("a migration already in the app is skipped; one changed there holds the brick back", () => {
    const dir = app();
    const highest = readdirSync(join(dir, "migrations")).sort().pop()!;
    const n = Number(highest.slice(0, 4));
    const sql = patch.migrations!["0099_fixture_notes.sql"]!;
    writeFileSync(join(dir, "migrations", `${String(n + 1).padStart(4, "0")}_audit-trail__0099_fixture_notes.sql`), sql);
    const skipped = run(dir, [], fakeRegistry({ [PATCH]: patch }));
    expect(skipped.out).toContain(`${PATCH} ${pinned(PATCH)} -> ${patch.version} (patch)\n`);
    expect(skipped.out).not.toContain("new migration audit-trail__0099_fixture_notes.sql");
    writeFileSync(join(dir, "migrations", `${String(n + 1).padStart(4, "0")}_audit-trail__0099_fixture_notes.sql`), `${sql}-- edited\n`);
    const before = snapshot(dir);
    const held = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(held.code).toBe(1);
    expect(held.out).toContain("differs from the new release's migrations/0099_fixture_notes.sql");
    expect(snapshot(dir)).toEqual(before);
  });

  test("uncommitted changes to a file it would write are refused inside a git work tree", () => {
    const dir = app();
    const before = snapshot(dir);
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), tools(undefined, { repo: true, dirty: ["package.json"] }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("commit or stash the changes to package.json");
    expect(r.ran.some((l) => l.startsWith("npm"))).toBe(false);
    expect(snapshot(dir)).toEqual(before);
    const clean = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), tools(undefined, { repo: true }));
    expect(clean.code).toBe(0);
  });

  test.each(["install", "migrations"] as const)("a failing %s puts every written file back byte for byte", (step) => {
    const dir = app();
    const before = snapshot(dir);
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), tools(step));
    expect(r.code).toBe(1);
    expect(r.out).toContain("every file it wrote was put back");
    expect(snapshot(dir)).toEqual(before);
  });

  test("a failing typecheck leaves the files, lists the errors and the changed files, and exits 1", () => {
    const dir = app();
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), tools("typecheck"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("error TS2305");
    expect(r.out).toMatch(/changed: package\.json, project\.json, migrations\/\d{4}_audit-trail__0099_fixture_notes\.sql, src\/index\.ts/);
    expect((JSON.parse(read(dir, "package.json")) as typeof pkg).dependencies[PATCH]).toBe(patch.version);
  });

  test("an app without env blocks is told where the by-hand steps are, and still upgrades", () => {
    const dir = app({ envBlocks: false });
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("how-changes-go-live.md#an-app-created-before-staging");
    expect(r.out).toContain("`npm run deploy` applies the migrations remotely");
    expect(read(dir, "wrangler.jsonc")).toBe(files["wrangler.jsonc"]);
  });

  test("with env blocks it ends with the staging and production deploys", () => {
    const r = run(app(), ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(r.out).toContain("`npm run deploy` (staging) and `npm run deploy -- --env production` apply the migrations remotely");
  });
});

describe("the created app's script and guide", () => {
  test("npm run upgrade runs the newest cli, and AGENTS.md names it", () => {
    expect(UPGRADE_SCRIPT).toBe("npx --yes @tangebricks/cli@latest upgrade");
    const guide = withUpgradeScript(files["AGENTS.md"]!);
    expect(guide).toContain("- `npm run upgrade`: lists newer @tangebricks releases");
    expect(() => withUpgradeScript("no scripts here")).toThrow(/add-entity/);
  });
});

describe("edge cases found in review", () => {
  test("a move out of a prerelease to a later release needs --accept-major", () => {
    expect(moveKind("0.6.0-rc.3", "0.6.1")).toBe("release");
    expect(moveKind("1.0.0-rc.1", "1.0.1")).toBe("release");
    expect(needsAcknowledgement("1.0.0-rc.1", "release")).toBe(true);
  });

  test("one run with --accept-major applies a patch and a major, the migration appended and registered with its sha256", () => {
    const dir = app();
    const r = run(dir, ["--apply", "--accept-major", "feature-flags"], fakeRegistry({ [PATCH]: patch, [MAJOR]: major }));
    expect(r.code).toBe(0);
    const deps = (JSON.parse(read(dir, "package.json")) as typeof pkg).dependencies;
    expect([deps[PATCH], deps[MAJOR]]).toEqual([patch.version, major.version]);
    const name = readdirSync(join(dir, "migrations")).find((f) => f.endsWith("_audit-trail__0099_fixture_notes.sql"))!;
    const entry = read(dir, "src/index.ts");
    expect(entry).toContain(`"name": "${name}"`);
    expect(entry).toContain(
      `"sha256": "${createHash("sha256")
        .update(read(dir, `migrations/${name}`))
        .digest("hex")}"`,
    );
  });

  test("a capability with its own version in provides keeps that version in project.json", () => {
    const dir = app();
    type Lock = { bricks: Array<{ id: string; version: string; capabilities: Record<string, string> }>; capabilities: Record<string, string> };
    const lock = JSON.parse(read(dir, "project.json")) as Lock;
    const flags = lock.bricks.find((b) => b.id === "feature-flags")!;
    const cap = Object.keys(flags.capabilities)[0]!;
    flags.capabilities[cap] = "1.0.0";
    lock.capabilities[cap] = "1.0.0";
    writeFileSync(join(dir, "project.json"), `${JSON.stringify(lock, null, 2)}\n`);
    const explicit = (m: Record<string, unknown>) => void (m.provides = [`${cap}@1.0.0`]);
    currentManifest = { [MAJOR]: explicit };
    try {
      expect(run(dir, ["--apply"], fakeRegistry({ [MAJOR]: { version: bump(pinned(MAJOR), 2), manifest: explicit } })).code).toBe(0);
    } finally {
      currentManifest = {};
    }
    const after = JSON.parse(read(dir, "project.json")) as Lock;
    const moved = after.bricks.find((b) => b.id === "feature-flags")!;
    expect(moved.version).toBe(bump(pinned(MAJOR), 2));
    expect(moved.capabilities[cap]).toBe("1.0.0");
    expect(after.capabilities[cap]).toBe("1.0.0");
  });

  test("a new permission holds a brick back; a new npm dependency is a follow-up", () => {
    const perm: Release = {
      version: bump(pinned(MAJOR), 2),
      manifest: (m) =>
        void (m.permissions = [...((m.permissions as unknown[]) ?? []), { id: "flags.fixture", description: "A fixture", defaultRoles: ["owner"] }]),
    };
    const deps: Release = {
      version: bump(pinned(PATCH), 2),
      manifest: (m) => void (m.npmDependencies = { ...(m.npmDependencies as object), "left-pad": "1.3.0" }),
    };
    const r = run(app(), [], fakeRegistry({ [MAJOR]: perm, [PATCH]: deps }));
    expect(r.out).toContain("held back: its manifest changes permissions");
    expect(r.out).toContain("follow-up: its npm dependencies changed");
  });

  test("wrangler.jsonc with an inline comment and a trailing comma still has its env blocks and binding", () => {
    const dir = app();
    const text = read(dir, "wrangler.jsonc")
      .replace('"binding": "DB"', '"binding": "DB", // the database')
      .replace(/\n}\s*$/, ",\n}\n");
    writeFileSync(join(dir, "wrangler.jsonc"), text);
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("no staging and production env blocks");
    expect(read(dir, "wrangler.jsonc")).toBe(text);
  });

  test("uncommitted changes to package-lock.json are refused too", () => {
    const r = run(app(), ["--apply"], fakeRegistry({ [PATCH]: patch }), tools(undefined, { repo: true, dirty: ["package-lock.json"] }));
    expect(r.code).toBe(1);
    expect(r.ran.find((l) => l.startsWith("git status"))).toContain("package-lock.json");
  });

  test("after a failed local apply, npm install runs again from the restored files", () => {
    const r = run(app(), ["--apply"], fakeRegistry({ [PATCH]: patch }), tools("migrations"));
    expect(r.code).toBe(1);
    expect(r.ran.filter((l) => l.startsWith("npm install"))).toHaveLength(2);
  });

  test("a package.json whose pins cannot be found is reported, not thrown, and nothing changes", () => {
    const dir = app();
    writeFileSync(join(dir, "package.json"), JSON.stringify(JSON.parse(read(dir, "package.json"))));
    const before = snapshot(dir);
    const r = run(dir, [], fakeRegistry({ [PATCH]: patch }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("nothing was changed");
    expect(snapshot(dir)).toEqual(before);
  });

  test("npm gets the user's npm configuration and token, not the npm script's variables or Cloudflare's", () => {
    const env = upgradeEnv({
      NPM_TOKEN: "t",
      npm_config_registry: "http://r/",
      npm_config_https_proxy: "http://p",
      npm_config_local_prefix: "/app",
      npm_lifecycle_event: "upgrade",
      npm_package_name: "app",
      CLOUDFLARE_API_TOKEN: "x",
    });
    expect([env.NPM_TOKEN, env.npm_config_https_proxy, env.npm_config_registry]).toEqual(["t", "http://p", "http://r/"]);
    expect([env.npm_lifecycle_event, env.npm_package_name, env.npm_config_local_prefix, env.CLOUDFLARE_API_TOKEN]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("a brick the app only installs, as another package's peer", () => {
  const PEER = "@tangebricks/credit-wallet";
  const newer: Record<string, Release> = {
    [PEER]: { version: bump(pinned(PEER), 2), migrations: { "0099_x.sql": "CREATE TABLE IF NOT EXISTS wallet_x (id TEXT PRIMARY KEY);\n" } },
  };

  test("its pin moves like a library's: no migration, no project.json entry, no hold", () => {
    const dir = app();
    const before = snapshot(dir);
    expect(run(dir, ["--apply"], fakeRegistry(newer)).code).toBe(0);
    const after = snapshot(dir);
    expect(Object.keys({ ...before, ...after }).filter((p) => before[p] !== after[p])).toEqual(["package.json"]);
    expect(read(dir, "package.json")).toBe(files["package.json"]!.replace(`"${PEER}": "${pinned(PEER)}"`, `"${PEER}": "${newer[PEER]!.version}"`));
  });

  test("one the app's own code or database uses without a project.json entry is still held back", () => {
    const imported = app();
    writeFileSync(join(imported, "src", "wallet.ts"), `export * from '${PEER}/hono';\n`);
    const migrated = app();
    writeFileSync(join(migrated, "migrations", "0900_credit-wallet__0001_init.sql"), "CREATE TABLE IF NOT EXISTS w (id TEXT PRIMARY KEY);\n");
    for (const dir of [imported, migrated]) {
      const before = snapshot(dir);
      const r = run(dir, ["--apply"], fakeRegistry(newer));
      expect(r.out).toContain("project.json has no brick credit-wallet");
      expect(snapshot(dir)).toEqual(before);
    }
  });
});

describe("the app's own hono (story 14.16)", () => {
  const START = pinned("hono");
  const NEWER = bump(START, 2);
  type Json = { dependencies: Record<string, string>; overrides?: Record<string, unknown> };
  const json = (dir: string) => JSON.parse(read(dir, "package.json")) as Json;
  const lockBricks = (JSON.parse(files["project.json"]!) as { bricks: Array<{ id: string }> }).bricks.map((b) => `@tangebricks/${b.id}`);
  /** A package the app installs without mounting it as a brick (a peer of gateway-adapters). */
  const UNMOUNTED = "@tangebricks/credit-wallet";
  /** Every brick of the app at a new patch release built with `hono`; `held` ones also change their secrets. */
  const releases = (hono: string, held: string[] = []): Record<string, Release> =>
    Object.fromEntries(
      Object.keys(pkg.dependencies)
        .filter((name) => lockBricks.includes(name))
        .map((name) => [
          name,
          {
            version: bump(pinned(name), 2),
            hono,
            ...(held.includes(name) ? { manifest: (m: Record<string, unknown>) => void (m.secrets = [{ name: "NEW_SECRET", required: true }]) } : {}),
          },
        ]),
    );
  /** The app with its hono set to `spec` (and other package.json changes), and a lockfile that holds `locked`. */
  function appWith(spec: string | undefined, change: (p: Json) => unknown = () => {}, locked = START): string {
    const dir = app();
    const p = json(dir);
    if (spec === undefined) delete p.dependencies.hono;
    else p.dependencies.hono = spec;
    change(p);
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(p, null, 2)}\n`);
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/hono": { version: locked } } }));
    return dir;
  }

  test("an older pin is raised with the bricks, shown in the preview, and nothing else in package.json changes", () => {
    const dir = appWith(START, (p) => delete p.dependencies[UNMOUNTED]);
    const start = read(dir, "package.json");
    const registry = fakeRegistry(releases(NEWER));
    const dry = run(dir, [], registry);
    expect(dry.out).toContain(`hono ${START} -> ${NEWER} (the app's own pin, to match `);
    expect(dry.out).not.toContain("npm dependencies changed");
    expect(read(dir, "package.json")).toBe(start);
    const r = run(dir, ["--apply"], registry);
    expect(r.code).toBe(0);
    expect(json(dir).dependencies.hono).toBe(NEWER);
    expect(json(dir).overrides).toBeUndefined();
    expect(r.ran).not.toContain("npm update hono --no-audit --no-fund");
    // The same text but for the pins.
    const unpinned = (text: string) => text.replace(/": "\d[^"]*"/g, '": ""');
    expect(unpinned(read(dir, "package.json"))).toBe(unpinned(start));
  });

  test("a brick held back at the older hono gets the app's copy through an npm override", () => {
    const dir = app();
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER, [PATCH])));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`every package uses the app's copy, not a second one (${PATCH} ${pinned(PATCH)}, ${UNMOUNTED} ${pinned(UNMOUNTED)})`);
    expect(json(dir).dependencies.hono).toBe(NEWER);
    expect(json(dir).overrides).toEqual({ hono: "$hono" });
    // The next run keeps the override and does not list it again.
    const again = run(dir, [], fakeRegistry(releases(NEWER, [PATCH])));
    expect(again.out).not.toContain('adds "overrides"');
  });

  test("nothing moves: the app's hono stays as it is", () => {
    const dir = app();
    const r = run(dir, ["--apply"], fakeRegistry({}));
    expect(r.out).toContain("nothing to do");
    expect(read(dir, "package.json")).toBe(files["package.json"]);
    // Only a held brick has the newer hono: the app stays with the ones it has.
    const held = run(dir, ["--apply"], fakeRegistry({ [PATCH]: releases(NEWER, [PATCH])[PATCH]! }));
    expect(held.code).toBe(1);
    expect(read(dir, "package.json")).toBe(files["package.json"]);
  });

  test("bricks upgraded earlier while hono stayed behind: the pin alone is raised", () => {
    const dir = appWith("4.0.0", undefined, "4.0.0");
    expect(run(dir, [], fakeRegistry({})).out).toContain("Dry run: nothing was changed. To write:");
    const r = run(dir, ["--apply"], fakeRegistry({}));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Upgraded the app's hono; installed");
    expect(json(dir).dependencies.hono).toBe(START);
    expect(run(dir, ["--apply"], fakeRegistry({})).out).toContain("nothing to do");
  });

  test("a newer version of the user's own is kept, and the bricks use it", () => {
    const mine = bump(START, 1);
    const dir = appWith(mine);
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)));
    expect(r.code).toBe(0);
    expect(json(dir).dependencies.hono).toBe(mine);
    expect(json(dir).overrides).toEqual({ hono: "$hono" });
  });

  test("a range that takes the new version is kept; the lockfile's older copy is updated within it", () => {
    const dir = appWith(`^${START}`);
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)));
    expect(r.code).toBe(0);
    expect(json(dir).dependencies.hono).toBe(`^${START}`);
    expect(json(dir).overrides).toEqual({ hono: "$hono" });
    expect(r.ran.filter((l) => /^np[mx]/.test(l))).toEqual([
      "npm install --no-audit --no-fund",
      "npm update hono --no-audit --no-fund",
      "npx wrangler d1 migrations apply DB --local",
      "npm run typecheck",
    ]);
  });

  test("a range that stops short of it is raised and keeps its operator", () => {
    const dir = appWith("~4.1.0", undefined, "4.1.0");
    expect(run(dir, ["--apply"], fakeRegistry(releases(NEWER))).code).toBe(0);
    expect(json(dir).dependencies.hono).toBe(`~${NEWER}`);
  });

  test("an older major is reported, not raised, until --accept-major hono", () => {
    const dir = appWith("3.12.0", undefined, "3.12.0");
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)));
    expect(r.out).toContain(`left alone: hono: 3.12.0 is an older major than ${NEWER}`);
    expect(r.out).toContain("--accept-major hono");
    expect(json(dir).dependencies.hono).toBe("3.12.0");
    expect(json(dir).overrides).toBeUndefined();
    expect(run(dir, ["--apply", "--accept-major", "hono"], fakeRegistry(releases(NEWER))).code).toBe(0);
    expect(json(dir).dependencies.hono).toBe(NEWER);
  });

  test("a newer major, a tag, the user's own override and an app without hono are left as they are", () => {
    const cases: Array<[string | undefined, (p: Json) => unknown, string | undefined]> = [
      ["5.0.0", () => {}, "is a newer major"],
      ["latest", () => {}, '"latest" is not an exact version or a simple range'],
      [START, (p) => (p.overrides = { hono: START }), "has its own overrides for hono"],
      [undefined, () => {}, undefined],
    ];
    for (const [spec, change, said] of cases) {
      const dir = appWith(spec, change);
      const before = json(dir);
      const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)));
      expect(r.code).toBe(0);
      expect(json(dir).dependencies.hono).toBe(spec);
      expect(json(dir).overrides).toEqual(before.overrides);
      if (said) expect(r.out).toContain(said);
      else expect(r.out).not.toMatch(/hono(:| \d)/);
    }
  });

  /** Adds packages to the app's lockfile. */
  const locked = (dir: string, packages: Record<string, object>) => {
    const lock = JSON.parse(read(dir, "package-lock.json")) as { packages: object };
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ ...lock, packages: { ...lock.packages, ...packages } }));
  };

  test("a >= range, which also takes the next major, is reported and never updated or overridden", () => {
    const dir = appWith(">=4.12.0");
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`">=4.12.0" also takes the next major`);
    expect(r.out).toContain(`set it to "^${NEWER}"`);
    expect(r.ran.some((l) => l.startsWith("npm update"))).toBe(false);
    expect(json(dir)).toMatchObject({ dependencies: { hono: ">=4.12.0" } });
    expect(json(dir).overrides).toBeUndefined();
  });

  test("no override when another package in the app does not take its hono; one that does changes nothing", () => {
    const dir = appWith(START);
    locked(dir, { "node_modules/old-lib": { version: "1.0.0", dependencies: { hono: "^3.0.0" } } });
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER, [PATCH])));
    expect(r.out).toContain('No npm override is added, because old-lib 1.0.0 takes hono "^3.0.0"');
    expect(json(dir).dependencies.hono).toBe(NEWER);
    expect(json(dir).overrides).toBeUndefined();
    const fine = appWith(START);
    locked(fine, { "node_modules/new-lib": { version: "1.0.0", peerDependencies: { hono: "^4" } } });
    expect(run(fine, ["--apply"], fakeRegistry(releases(NEWER, [PATCH]))).code).toBe(0);
    expect(json(fine).overrides).toEqual({ hono: "$hono" });
  });

  test("an accepted major with a brick held on the old one is raised, and the second copy is named", () => {
    const dir = appWith(START);
    const next = bump(START, 0);
    const r = run(dir, ["--apply", "--accept-major", `hono@${next.split(".")[0]}`], fakeRegistry(releases(next, [PATCH])));
    expect(json(dir).dependencies.hono).toBe(next);
    expect(json(dir).overrides).toBeUndefined();
    expect(r.out).toContain("can keep a second copy");
    expect(r.out).toContain(`built with another major than ${next}`);
  });

  test("only the lockfile is behind: npm update hono runs, no file is written", () => {
    const dir = appWith("^4.0.0", (p) => (p.overrides = { hono: "$hono" }), "4.0.1");
    const before = snapshot(dir);
    expect(run(dir, [], fakeRegistry({})).out).toContain("Dry run: nothing was changed. To write:");
    const r = run(dir, ["--apply"], fakeRegistry({}));
    expect(r.code).toBe(0);
    expect(r.ran).toContain("npm update hono --no-audit --no-fund");
    expect(snapshot(dir)).toEqual(before);
  });

  test("the user's other overrides stay beside the new one", () => {
    const dir = appWith(START, (p) => (p.overrides = { esbuild: "0.25.0" }));
    expect(run(dir, ["--apply"], fakeRegistry(releases(NEWER, [PATCH]))).code).toBe(0);
    expect(json(dir).overrides).toEqual({ esbuild: "0.25.0", hono: "$hono" });
  });

  test("only hono's own values change in package.json: layout, order and line ends stay", () => {
    const plan = { pin: { from: "4.13.20", to: "4.13.26" }, override: true, update: false, lines: [], leftAlone: undefined };
    const mine = [
      "{",
      '\t"files": ["a", "b"],',
      '\t"devDependencies": { "hono": "4.13.20" },',
      '\t"dependencies": { "x":"1.0.0", "hono":"4.13.20" },',
      '\t"overrides": { "y": { "hono": "4.13.20" } }',
      "}",
    ];
    const text = withHono(mine.join("\r\n"), plan);
    expect(text).toBe(
      mine.join("\r\n").replace('"hono":"4.13.20" },', '"hono":"4.13.26" },').replace('"hono": "4.13.20" } }', '"hono": "4.13.20" },\r\n\t\t"hono": "$hono" }'),
    );
    expect(JSON.parse(text)).toMatchObject({ devDependencies: { hono: "4.13.20" }, dependencies: { hono: "4.13.26" }, overrides: { hono: "$hono" } });
    const bare = { dependencies: { hono: "4.13.20" } };
    for (const start of [bare, { ...bare, overrides: {} }])
      expect(withHono(`${JSON.stringify(start, null, 2)}\n`, plan)).toBe(
        `${JSON.stringify({ dependencies: { hono: "4.13.26" }, overrides: { hono: "$hono" } }, null, 2)}\n`,
      );
  });

  test("a failed npm update hono puts every file back and installs again", () => {
    const dir = appWith(`^${START}`);
    const before = snapshot(dir);
    const t = tools();
    const exec = t.exec;
    t.exec = (command, args) => (args[0] === "update" ? { status: 1, output: "npm error" } : exec(command, args));
    const r = run(dir, ["--apply"], fakeRegistry(releases(NEWER)), t);
    expect(r.code).toBe(1);
    expect(snapshot(dir)).toEqual(before);
    expect(r.ran.filter((l) => l.startsWith("npm install"))).toHaveLength(2);
  });

  test("the specs it reads", () => {
    expect(["4.13.20", "^4", "~4.13", "4.x", "4.13.x", ">=4.13.20", "~4"].map((s) => readSpec(s)?.range)).toEqual([
      "4.13.20",
      "^4.0.0",
      "~4.13.0",
      "^4.0.0",
      "~4.13.0",
      ">=4.13.20",
      "^4.0.0",
    ]);
    for (const other of ["*", "latest", "4.14.0-rc.1", "^4 || ^5", "<5", "github:honojs/hono", "file:../hono"]) expect(readSpec(other)).toBeUndefined();
  });
});
