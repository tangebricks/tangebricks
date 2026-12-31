// Stories 4.31 and 14.18: the app, the registry and the stand-ins for npm and git that the upgrade command's tests share.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { planEject, withEnvironments } from "../src/index.ts";
import { ADD_ENTITY_SCRIPT } from "../src/ejected-files.ts";
import type { AddEntityConfig } from "../src/add-entity.ts";
import { upgradeApp } from "../src/app-upgrade.ts";
import type { Ran, UpgradeDeps } from "../src/app-upgrade.ts";
import type { UpgradeRegistry } from "../src/npm-registry.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", "b2b-workspace-app.blueprint.json"), "utf8")) as Record<string, unknown>;
const ejected = planEject({ blueprint, catalog, repoRoot, date: "2026-12-21", mode: "registry" });
if (!ejected.ok) throw new Error(ejected.errors.join("\n"));
/** eject's own package.json: `npm run deploy` is `wrangler deploy` there. npm create puts its deploy script in its place. */
export const EJECTED_PACKAGE_JSON = ejected.files["package.json"]!;
export const files: Record<string, string> = {
  ...ejected.files,
  "package.json": EJECTED_PACKAGE_JSON.replace('"deploy": "wrangler deploy"', '"deploy": "node scripts/deploy.mjs"'),
};
export const config = JSON.parse(/const config = (.*);\n/.exec(files[ADD_ENTITY_SCRIPT]!)![1]!) as AddEntityConfig;
export const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> };
export const pinned = (name: string) => pkg.dependencies[name]!;

/** Folders removed at the end. */
export const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The app as npm create writes it: eject's files with 4.30's env blocks, .dev.vars and a package-lock.json. */
export function app(options: { envBlocks?: boolean } = {}): string {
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
export function snapshot(dir: string, sub = ""): Record<string, string> {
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
  const hook = current.manifest[name];
  if (hook && out.has("brick.manifest.json")) {
    const m = JSON.parse(out.get("brick.manifest.json")!.toString("utf8")) as Record<string, unknown>;
    hook(m);
    out.set("brick.manifest.json", Buffer.from(JSON.stringify(m)));
  }
  if (current.peers[name]) setPeers(out, current.peers[name]);
  return out;
}

/** The package's peers, and none of the repository's own (`workspace:`) first-party ranges. */
function setPeers(out: Map<string, Buffer>, peers: Record<string, string>): void {
  const p = JSON.parse(out.get("package.json")!.toString("utf8")) as Record<string, unknown>;
  out.set("package.json", Buffer.from(JSON.stringify({ ...p, dependencies: {}, peerDependencies: peers })));
}

/** A change to the current version's manifest too (both versions then carry it), and its peers; reset after each use. */
export const current: { manifest: Record<string, (m: Record<string, unknown>) => void>; peers: Record<string, Record<string, string>> } = {
  manifest: {},
  peers: {},
};

export interface Release {
  version: string;
  notes?: string;
  migrations?: Record<string, string>;
  manifest?: (m: Record<string, unknown>) => void;
  /** The hono the release is built with. */
  hono?: string;
  peers?: Record<string, string>;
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
  if (r.peers) setPeers(out, r.peers);
  out.set(
    "CHANGELOG.md",
    Buffer.from(
      `# Changelog\n\n## ${r.version} — ${r.notes ?? "a fixture release"}\n\n- What changed.\n\n${(out.get("CHANGELOG.md") ?? "").toString().replace(/^# Changelog\n/, "")}`,
    ),
  );
  return out;
}

/** A registry whose `latest` is the pinned version, except for the releases given. */
export function fakeRegistry(releases: Record<string, Release>, offline: string[] = []): UpgradeRegistry & { packed: string[] } {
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
export function tools(fail?: "install" | "migrations" | "typecheck", git: { dirty?: string[]; repo?: boolean } = {}) {
  const ran: string[] = [];
  const exec = (command: "npm" | "npx" | "node", args: string[]): Ran => {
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

export function run(dir: string, argv: string[], registry: UpgradeRegistry, t = tools()): { code: number; out: string; ran: string[] } {
  const lines: string[] = [];
  const deps: UpgradeDeps = { registry, exec: t.exec, git: t.git, log: (l) => lines.push(l) };
  const code = upgradeApp(argv, dir, {}, deps);
  return { code, out: lines.join("\n"), ran: t.ran };
}

export const PATCH = "@tangebricks/audit-trail";
export const MAJOR = "@tangebricks/feature-flags";
export const bump = (v: string, part: 0 | 1 | 2) => {
  const p = v.split("-")[0]!.split(".").map(Number);
  p[part]! += 1;
  for (let i = part + 1; i < 3; i++) p[i] = 0;
  return p.join(".");
};
export const patch: Release = {
  version: bump(pinned(PATCH), 2),
  notes: "a fixture patch",
  migrations: { "0099_fixture_notes.sql": "CREATE TABLE IF NOT EXISTS audit_fixture (id TEXT PRIMARY KEY);\n" },
};
export const major: Release = { version: bump(pinned(MAJOR), 0), notes: "a fixture major: read before upgrading" };
export const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
