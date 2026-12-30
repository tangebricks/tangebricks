// Story 4.6: one reference page per published brick (docs/bricks/<id>.md) and an index (docs/bricks/README.md). Every
// page is generated from the brick's manifest and README and from evidence/brick-tiers.json, evidence/tier-evidence.json,
// evidence/cross-tenant-fuzz.json and the attack suite's known-failures registry; nothing in it is typed by hand. The
// published set is the production- and beta-tier bricks, the same set the publish list uses. Values that change on every
// refresh (git SHAs, run times, generatedAt) are left out, so the pages change only when what they describe changes.
// Generic: nothing here names a brick.
//
// Usage: node scripts/generate-brick-docs.ts [--check] [--root <dir>]
//   (no flag)  write docs/bricks/*.md, deleting pages of bricks that are no longer published
//   --check    exit 1 when a page is missing, extra or differs from what would be generated (pnpm docs:bricks:check)
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..");

export const BRICK_DOCS_DIR = "docs/bricks";
const INDEX_FILE = "README.md";
const KNOWN_FAILURES_REL = "packages/assembler/test/attack-suite.known-failures.json";
const PUBLISHED_TIERS = new Set(["production", "beta"]);

// ---------------------------------------------------------------------------------------------------------------------
// Inputs

interface HttpRoute {
  method: string;
  path: string;
  summary?: string;
}

interface SettingSpec {
  type?: string;
  default?: unknown;
  values?: unknown[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
}

type SecretSpec = string | { name: string; optional?: boolean; generate?: string };

export interface BrickManifest {
  id: string;
  version?: string;
  ui?: { displayName?: string; summary?: string; category?: string };
  httpRoutes?: HttpRoute[];
  routePrefixes?: string[];
  settings?: Record<string, SettingSpec>;
  secrets?: SecretSpec[];
  migrations?: string[];
  worker?: { routes?: Array<{ mountAt?: string; guardPaths?: string[] }>; mcpOAuth?: { export: string } };
}

interface TierEntry {
  id: string;
  tier: string;
  reason?: string | null;
  blockers?: string[];
}

interface ConformanceEntry {
  id: string;
  behaviourTest?: string;
  executed?: boolean;
  passed?: boolean;
  testsRun?: number;
  testsSkipped?: number;
  assertionCount?: number;
  skipped?: Array<{ check: string; reason: string }>;
}

export interface FuzzRoute {
  route: string;
  method: string;
  cases: number;
  failures: string[];
}

export interface NotAttacked {
  method: string;
  route: string;
  attack: string;
  reason: string;
}

interface FuzzFile {
  routes?: FuzzRoute[];
  notAttacked?: NotAttacked[];
}

export interface KnownFailure {
  route: string;
  method: string;
  attack: string;
  story: string;
  reason?: string;
}

export interface BrickDocsInputs {
  /** The published bricks (production and beta tier), sorted by id. */
  published: TierEntry[];
  /** Every brick's manifest, published or not (route ownership needs them all), keyed by id. */
  manifests: Map<string, BrickManifest>;
  /** README.md text of each brick that has one. */
  readmes: Map<string, string>;
  conformance: Map<string, ConformanceEntry>;
  fuzz: FuzzFile;
  knownFailures: KnownFailure[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function loadBrickDocsInputs(targetRoot: string, fallbackRoot: string = repoRoot): BrickDocsInputs {
  const tiers = readJson<{ bricks?: TierEntry[] }>(join(targetRoot, "evidence", "brick-tiers.json")).bricks ?? [];
  const published = tiers
    .filter((b) => PUBLISHED_TIERS.has(b.tier))
    .map((b) => ({ id: b.id, tier: b.tier, reason: b.reason ?? null, blockers: b.blockers ?? [] }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const manifests = new Map<string, BrickManifest>();
  const readmes = new Map<string, string>();
  // A --root copy that holds only evidence (proof-check's tamper tests) reads the bricks from the fallback root.
  const bricksDir = existsSync(join(targetRoot, "bricks")) ? join(targetRoot, "bricks") : join(fallbackRoot, "bricks");
  for (const entry of existsSync(bricksDir) ? readdirSync(bricksDir).sort() : []) {
    const manifestPath = join(bricksDir, entry, "brick.manifest.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson<BrickManifest>(manifestPath);
    manifests.set(manifest.id, manifest);
    const readmePath = join(bricksDir, entry, "README.md");
    if (existsSync(readmePath)) readmes.set(manifest.id, readFileSync(readmePath, "utf8").replace(/\r\n/g, "\n"));
  }
  const conformance = new Map(
    (readJson<{ data?: ConformanceEntry[] }>(join(targetRoot, "evidence", "tier-evidence.json")).data ?? []).map((d) => [d.id, d] as const),
  );
  const knownPath = existsSync(join(targetRoot, KNOWN_FAILURES_REL)) ? join(targetRoot, KNOWN_FAILURES_REL) : join(fallbackRoot, KNOWN_FAILURES_REL);
  return {
    published,
    manifests,
    readmes,
    conformance,
    fuzz: readJson<FuzzFile>(join(targetRoot, "evidence", "cross-tenant-fuzz.json")),
    knownFailures: readJson<{ entries?: KnownFailure[] }>(knownPath).entries ?? [],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Route ownership: cross-tenant-fuzz.json has no brick key, so each attacked route is mapped to the brick that mounts it.

/** The mount of a brick's routes: its first route's `mountAt`, as the assembler resolves routePrefixes and httpRoutes. */
function mountOf(manifest: BrickManifest): string | undefined {
  const routes = manifest.worker?.routes ?? [];
  if (routes.length === 0) return undefined;
  return (routes[0]?.mountAt ?? "/api").replace(/\/+$/, "");
}

/** `:name` path parameters compared by position only. */
function normalisePath(path: string): string {
  return path.replace(/:[A-Za-z][A-Za-z0-9_]*/g, ":");
}

function declaredCovers(fullPath: string, route: string): boolean {
  if (fullPath.endsWith("/*")) return route.startsWith(fullPath.slice(0, -1));
  return normalisePath(fullPath) === normalisePath(route);
}

function prefixLength(manifest: BrickManifest, route: string): number {
  const mount = mountOf(manifest);
  if (mount === undefined) return -1;
  let best = -1;
  for (const prefix of manifest.routePrefixes ?? []) {
    const base = `${mount}/${prefix.replace(/^\/+|\/+$/g, "")}`;
    if (route === base || route.startsWith(`${base}/`)) best = Math.max(best, base.length);
  }
  return best;
}

/** Whether a brick serves declared entities under `<mount>/{entity}` (guard paths name `{entity}`). */
function servesEntities(manifest: BrickManifest): boolean {
  return (manifest.worker?.routes ?? []).some((r) => (r.guardPaths ?? []).some((g) => g.includes("{entity}")));
}

/**
 * The brick that mounts `route`, or undefined (platform routes such as /healthz, or an ambiguous route). In order:
 *  1. a route a brick declares one by one in `httpRoutes` (its mount + path; a trailing `/*` covers what is below it);
 *  2. a `routePrefixes` match of a brick that declares no httpRoutes (it serves everything under its prefixes);
 *  3. a `routePrefixes` match of a brick that does declare httpRoutes;
 *  4. a route under the mount that no brick's prefix reserves, owned by the brick serving declared entities.
 * Within a step the longest prefix wins; a tie leaves the route unowned.
 */
export function ownerOfRoute(route: string, manifests: ReadonlyMap<string, BrickManifest>): string | undefined {
  const all = [...manifests.values()];
  // The assembler mounts these two for the one brick that declares `worker.mcpOAuth`, outside any route prefix.
  if (/^\/\.well-known\/oauth-(protected-resource\/mcp|authorization-server)$/.test(route)) return all.find((m) => m.worker?.mcpOAuth)?.id;
  const declared = all.filter((m) => {
    const mount = mountOf(m);
    return mount !== undefined && (m.httpRoutes ?? []).some((r) => declaredCovers(mount + r.path, route));
  });
  if (declared.length === 1) return declared[0]!.id;
  if (declared.length > 1) return undefined;
  const byPrefix = (candidates: BrickManifest[]): string | undefined | null => {
    const scored = candidates.map((m) => ({ id: m.id, len: prefixLength(m, route) })).filter((s) => s.len >= 0);
    if (scored.length === 0) return null;
    const top = Math.max(...scored.map((s) => s.len));
    const winners = scored.filter((s) => s.len === top);
    return winners.length === 1 ? winners[0]!.id : undefined;
  };
  const undeclared = byPrefix(all.filter((m) => (m.httpRoutes ?? []).length === 0));
  if (undeclared !== null) return undeclared;
  const declaring = byPrefix(all.filter((m) => (m.httpRoutes ?? []).length > 0));
  if (declaring !== null) return declaring;
  const entityBricks = all.filter((m) => servesEntities(m) && mountOf(m) !== undefined && route.startsWith(`${mountOf(m)}/`));
  return entityBricks.length === 1 ? entityBricks[0]!.id : undefined;
}

export interface FuzzByBrick {
  routes: Map<string, FuzzRoute[]>;
  notAttacked: Map<string, NotAttacked[]>;
  /** Attacked routes no brick owns (platform routes such as /healthz), as `METHOD /path`. */
  unowned: string[];
}

/** Groups the attacked and not-attacked routes of cross-tenant-fuzz.json by the brick that mounts them (file order kept). */
export function mapFuzzRoutesToBricks(fuzz: FuzzFile, manifests: ReadonlyMap<string, BrickManifest>): FuzzByBrick {
  const out: FuzzByBrick = { routes: new Map(), notAttacked: new Map(), unowned: [] };
  for (const r of fuzz.routes ?? []) {
    const owner = ownerOfRoute(r.route, manifests);
    if (owner === undefined) {
      out.unowned.push(`${r.method} ${r.route}`);
      continue;
    }
    const list = out.routes.get(owner) ?? [];
    list.push(r);
    out.routes.set(owner, list);
  }
  for (const n of fuzz.notAttacked ?? []) {
    const owner = ownerOfRoute(n.route, manifests);
    if (owner === undefined) continue;
    const list = out.notAttacked.get(owner) ?? [];
    list.push(n);
    out.notAttacked.set(owner, list);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function code(text: string): string {
  return `\`${text.replace(/`/g, "'")}\``;
}

function formatValue(value: unknown): string {
  if (value === undefined) return "—";
  if (typeof value === "string") return value === "" ? '`""`' : code(value);
  return code(JSON.stringify(value));
}

/**
 * The README's lead paragraph: the first paragraph of prose after the title, joined onto one line. Relative links are
 * rewritten so they still resolve from docs/bricks/ (an anchor points into the brick's README).
 */
export function readmeLead(readme: string, brickId: string): string | undefined {
  const lines = readme.replace(/\r\n/g, "\n").split("\n");
  // Only the paragraph between the title and the first heading after it: a subsection's prose is not the lead.
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i += 1;
  if (i < lines.length && lines[i]!.startsWith("# ")) i += 1;
  while (i < lines.length && lines[i]!.trim() === "") i += 1;
  const para: string[] = [];
  for (; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "" || line.startsWith("#") || line.startsWith("```")) break;
    para.push(line.trim());
  }
  if (para.length === 0) return undefined;
  const brickDir = `bricks/${brickId}`;
  return para.join(" ").replace(/\]\(([^)\s]+)\)/g, (match, target: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return match;
    if (target.startsWith("#")) return `](../../${brickDir}/README.md${target})`;
    const [path, anchor] = target.split("#", 2) as [string, string | undefined];
    const fromRoot = posix.normalize(posix.join(brickDir, path));
    const rel = posix.relative(BRICK_DOCS_DIR, fromRoot);
    return `](${rel}${anchor !== undefined ? `#${anchor}` : ""})`;
  });
}

function allowedText(spec: SettingSpec): string {
  if (spec.values && spec.values.length > 0) return spec.values.map((v) => formatValue(v)).join(", ");
  const parts: string[] = [];
  if (spec.min !== undefined && spec.max !== undefined) parts.push(`${spec.min} to ${spec.max}`);
  else if (spec.min !== undefined) parts.push(`at least ${spec.min}`);
  else if (spec.max !== undefined) parts.push(`at most ${spec.max}`);
  if (spec.minLength !== undefined) parts.push(`min length ${spec.minLength}`);
  if (spec.maxLength !== undefined) parts.push(`max length ${spec.maxLength}`);
  if (spec.pattern !== undefined) parts.push(`pattern ${code(spec.pattern)}`);
  if (spec.format !== undefined) parts.push(`format ${spec.format}`);
  return parts.length > 0 ? parts.join("; ") : "—";
}

function failureAttack(failure: string): string | undefined {
  return /^\[([^\]]+)\]/.exec(failure)?.[1];
}

export interface AttackSummary {
  /** Not applicable (no routes), not covered, or a result line. */
  kind: "not-applicable" | "not-covered" | "covered";
  routes: number;
  cases: number;
  failures: number;
  knownFailures: number;
  notAttacked: number;
}

function isKnown(route: FuzzRoute, failure: string, known: readonly KnownFailure[]): KnownFailure | undefined {
  const attack = failureAttack(failure);
  return known.find((k) => k.method === route.method && k.route === route.route && k.attack === attack);
}

function hasRoutes(manifest: BrickManifest): boolean {
  return (manifest.httpRoutes ?? []).length > 0 || (manifest.worker?.routes ?? []).length > 0;
}

export function attackSummary(
  manifest: BrickManifest,
  fuzzRoutes: readonly FuzzRoute[],
  notAttacked: readonly NotAttacked[],
  known: readonly KnownFailure[],
): AttackSummary {
  let failures = 0;
  let knownFailures = 0;
  for (const r of fuzzRoutes) {
    for (const f of r.failures) {
      if (isKnown(r, f, known)) knownFailures += 1;
      else failures += 1;
    }
  }
  const kind = !hasRoutes(manifest) ? "not-applicable" : fuzzRoutes.length === 0 ? "not-covered" : "covered";
  return { kind, routes: fuzzRoutes.length, cases: fuzzRoutes.reduce((n, r) => n + r.cases, 0), failures, knownFailures, notAttacked: notAttacked.length };
}

export function attackSummaryText(s: AttackSummary): string {
  if (s.kind === "not-applicable") return "not applicable (no HTTP routes)";
  if (s.kind === "not-covered") return "not covered: the attack suite mounts none of this brick's routes";
  const failText = s.failures + s.knownFailures === 0 ? "0 failures" : `${s.failures} failures, ${s.knownFailures} known failures`;
  return `${s.cases} cases over ${s.routes} routes, ${failText}`;
}

const EVIDENCE_FILES = ["evidence/brick-tiers.json", "evidence/tier-evidence.json", "evidence/cross-tenant-fuzz.json", KNOWN_FAILURES_REL];

function generatedComment(): string {
  return "<!-- Generated by `pnpm docs:bricks` (scripts/generate-brick-docs.ts). Do not edit by hand: `pnpm docs:bricks:check` (part of `pnpm proof:check`) fails on any difference. -->";
}

/** One brick's page, deterministic for the same inputs. */
export function renderBrickPage(
  brick: TierEntry,
  inputs: BrickDocsInputs,
  fuzzByBrick: FuzzByBrick = mapFuzzRoutesToBricks(inputs.fuzz, inputs.manifests),
): string {
  const manifest = inputs.manifests.get(brick.id);
  if (!manifest) throw new Error(`published brick ${brick.id} has no bricks/${brick.id}/brick.manifest.json`);
  const readme = inputs.readmes.get(brick.id);
  const readmeText = readme ? readmeLead(readme, brick.id) : undefined;
  const sameText = (a: string, b: string) => a.trim().replace(/\.$/, "") === b.trim().replace(/\.$/, "");
  // A README lead that only repeats the summary is left out, so the sentence is not printed twice.
  const lead = readmeText !== undefined && !sameText(readmeText, manifest.ui?.summary ?? "") ? readmeText : undefined;
  const summary = manifest.ui?.summary ?? "";
  const L: string[] = [];
  L.push(generatedComment());
  L.push("");
  L.push(`# ${manifest.ui?.displayName ?? brick.id}`);
  L.push("");
  L.push(
    `\`@tangebricks/${brick.id}\` · version ${manifest.version ?? "unversioned"} · ${brick.tier} tier${manifest.ui?.category ? ` · ${manifest.ui.category}` : ""}`,
  );
  L.push("");
  if (summary) {
    L.push(`> ${summary}`);
    L.push("");
  }
  if (lead) {
    L.push(lead);
    L.push("");
  }
  if (readme) {
    L.push(`More in the brick's [README](../../bricks/${brick.id}/README.md).`);
  } else {
    L.push("This brick has no README; the summary above is from its manifest.");
  }
  L.push("");

  L.push("## Maturity");
  L.push("");
  L.push(`- Tier: **${brick.tier}** (what the tiers mean: [maturity tiers](../maturity-tiers.md)).`);
  if (brick.reason) L.push(`- Reason: ${brick.reason}`);
  const blockers = brick.blockers ?? [];
  L.push(blockers.length > 0 ? `- Blockers: ${blockers.map((b) => code(b)).join(", ")}.` : "- Blockers: none.");
  L.push("");

  L.push("## HTTP routes");
  L.push("");
  const mount = mountOf(manifest);
  const declared = manifest.httpRoutes ?? [];
  const attacked = (fuzzByBrick.routes.get(brick.id) ?? []).length > 0 ? " The routes the attack suite reached are listed under Attack tests." : "";
  if (declared.length > 0) {
    L.push("| Method | Path | Summary |");
    L.push("| :-- | :-- | :-- |");
    for (const r of declared) L.push(`| ${r.method} | ${code((mount ?? "") + r.path)} | ${cell(r.summary ?? "")} |`);
  } else if (mount !== undefined && (manifest.routePrefixes ?? []).length > 0) {
    L.push(
      `The manifest declares no routes one by one; the brick serves everything under ${(manifest.routePrefixes ?? []).map((p) => code(`${mount}/${p}`)).join(", ")}.${attacked}`,
    );
  } else if (mount !== undefined) {
    const guards = [...new Set((manifest.worker?.routes ?? []).flatMap((r) => r.guardPaths ?? []))];
    L.push(
      `The manifest declares no routes one by one; the brick is mounted at ${code(mount)}${guards.length > 0 ? `, behind guards on ${guards.map((g) => code(g)).join(", ")}` : ""}.${attacked}`,
    );
  } else {
    L.push("No HTTP routes.");
  }
  L.push("");

  L.push("## Settings");
  L.push("");
  const settings = Object.entries(manifest.settings ?? {});
  if (settings.length === 0) {
    L.push("No settings.");
  } else {
    L.push("| Name | Type | Default | Allowed |");
    L.push("| :-- | :-- | :-- | :-- |");
    for (const [name, spec] of settings) L.push(`| ${code(name)} | ${spec.type ?? "—"} | ${cell(formatValue(spec.default))} | ${cell(allowedText(spec))} |`);
  }
  L.push("");

  L.push("## Secrets");
  L.push("");
  const secrets = (manifest.secrets ?? []).map((s) => (typeof s === "string" ? { name: s } : s));
  if (secrets.length === 0) {
    L.push("No secrets.");
  } else {
    L.push("| Name | Required |");
    L.push("| :-- | :-- |");
    for (const s of secrets) {
      const req = s.generate ? `generated (${s.generate})` : s.optional ? "optional" : "required";
      L.push(`| ${code(s.name)} | ${req} |`);
    }
  }
  L.push("");

  L.push("## Migrations");
  L.push("");
  const migrations = manifest.migrations ?? [];
  if (migrations.length === 0) L.push("No migrations.");
  else for (const m of migrations) L.push(`- ${code(posix.basename(m))}`);
  L.push("");

  L.push("## Conformance");
  L.push("");
  const conf = inputs.conformance.get(brick.id);
  if (!conf) {
    L.push("No conformance record in `evidence/tier-evidence.json`.");
  } else {
    const ran = conf.executed ? (conf.passed ? "executed and passed" : "executed and **failed**") : "**not executed**";
    L.push(
      `Behaviour test ${conf.behaviourTest ? code(conf.behaviourTest) : "(none)"}: ${ran}; ${conf.testsRun ?? 0} tests run, ${conf.testsSkipped ?? 0} skipped, ${conf.assertionCount ?? 0} assertions. The checks are described in the [brick conformance kit](../brick-conformance-kit.md).`,
    );
    const skipped = conf.skipped ?? [];
    L.push("");
    if (skipped.length === 0) {
      L.push("Skipped conformance checks: none.");
    } else {
      L.push("Skipped conformance checks:");
      L.push("");
      for (const s of skipped) L.push(`- ${code(s.check)}: ${s.reason}`);
    }
  }
  L.push("");

  L.push("## Attack tests");
  L.push("");
  const fuzzRoutes = fuzzByBrick.routes.get(brick.id) ?? [];
  const notAttacked = fuzzByBrick.notAttacked.get(brick.id) ?? [];
  const summaryLine = attackSummary(manifest, fuzzRoutes, notAttacked, inputs.knownFailures);
  L.push(`Cross-tenant attack suite: ${attackSummaryText(summaryLine)}. What it attacks: [threat model](../threat-model.md).`);
  if (fuzzRoutes.length > 0) {
    L.push("");
    L.push("| Method | Route | Cases | Failures |");
    L.push("| :-- | :-- | --: | :-- |");
    for (const r of fuzzRoutes) {
      const fails =
        r.failures.length === 0
          ? "0"
          : r.failures
              .map((f) => {
                const k = isKnown(r, f, inputs.knownFailures);
                return k ? `${f} (known, story ${k.story})` : f;
              })
              .join("; ");
      L.push(`| ${r.method} | ${code(r.route)} | ${r.cases} | ${cell(fails)} |`);
    }
  }
  if (notAttacked.length > 0) {
    L.push("");
    L.push("Not attacked:");
    L.push("");
    L.push("| Method | Route | Attack | Reason |");
    L.push("| :-- | :-- | :-- | :-- |");
    for (const n of notAttacked) L.push(`| ${n.method} | ${code(n.route)} | ${n.attack} | ${cell(n.reason)} |`);
  }
  L.push("");

  L.push("---");
  L.push("");
  const sources = [`bricks/${brick.id}/brick.manifest.json`, ...(readme ? [`bricks/${brick.id}/README.md`] : []), ...EVIDENCE_FILES];
  L.push(`Generated from ${sources.map((s) => code(s)).join(", ")}.`);
  L.push("");
  return L.join("\n");
}

/** The index page: every published brick with its tier and attack-test result. */
export function renderBrickIndex(inputs: BrickDocsInputs, fuzzByBrick: FuzzByBrick = mapFuzzRoutesToBricks(inputs.fuzz, inputs.manifests)): string {
  const L: string[] = [];
  L.push(generatedComment());
  L.push("");
  L.push("# Brick reference");
  L.push("");
  const counts = new Map<string, number>();
  for (const b of inputs.published) counts.set(b.tier, (counts.get(b.tier) ?? 0) + 1);
  L.push(
    `${inputs.published.length} published bricks (${[...counts.entries()].map(([t, n]) => `${t} ${n}`).join(", ")}). Experimental bricks are not published and have no page. What the tiers mean: [maturity tiers](../maturity-tiers.md).`,
  );
  L.push("");
  L.push("| Brick | Name | Tier | Attack tests |");
  L.push("| :-- | :-- | :-- | :-- |");
  for (const b of inputs.published) {
    const manifest = inputs.manifests.get(b.id);
    if (!manifest) throw new Error(`published brick ${b.id} has no bricks/${b.id}/brick.manifest.json`);
    const s = attackSummary(manifest, fuzzByBrick.routes.get(b.id) ?? [], fuzzByBrick.notAttacked.get(b.id) ?? [], inputs.knownFailures);
    L.push(`| [${b.id}](${b.id}.md) | ${cell(manifest.ui?.displayName ?? b.id)} | ${b.tier} | ${cell(attackSummaryText(s))} |`);
  }
  L.push("");
  L.push("---");
  L.push("");
  L.push(`Generated from \`bricks/*/brick.manifest.json\`, ${EVIDENCE_FILES.map((s) => code(s)).join(", ")}.`);
  L.push("");
  return L.join("\n");
}

/** Every file docs/bricks/ should hold, by file name. */
export function renderBrickDocs(inputs: BrickDocsInputs): Map<string, string> {
  const fuzzByBrick = mapFuzzRoutesToBricks(inputs.fuzz, inputs.manifests);
  const files = new Map<string, string>();
  files.set(INDEX_FILE, renderBrickIndex(inputs, fuzzByBrick));
  for (const b of inputs.published) files.set(`${b.id}.md`, renderBrickPage(b, inputs, fuzzByBrick));
  return files;
}

function existingPages(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort();
}

/** Errors (empty when in sync) for docs/bricks/ under `targetRoot`: a missing, extra or differing page. */
export function checkBrickDocs(targetRoot: string, fallbackRoot: string = repoRoot): string[] {
  let expected: Map<string, string>;
  try {
    expected = renderBrickDocs(loadBrickDocsInputs(targetRoot, fallbackRoot));
  } catch (err) {
    return [`${BRICK_DOCS_DIR} cannot be generated: ${(err as Error).message}`];
  }
  const dir = join(targetRoot, BRICK_DOCS_DIR);
  const errors: string[] = [];
  for (const [name, text] of expected) {
    const path = join(dir, name);
    const rel = `${BRICK_DOCS_DIR}/${name}`;
    if (!existsSync(path)) {
      errors.push(`${rel} is missing (run pnpm docs:bricks)`);
      continue;
    }
    const current = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    if (current === text) continue;
    const a = current.split("\n");
    const b = text.split("\n");
    const firstDiff = a.findIndex((line, i) => line !== b[i]);
    const idx = firstDiff < 0 ? Math.min(a.length, b.length) : firstDiff;
    errors.push(
      `${rel} differs from what the generator writes (run pnpm docs:bricks); first difference at line ${idx + 1}:\n      committed: ${a[idx] ?? "<end>"}\n      expected:  ${b[idx] ?? "<end>"}`,
    );
  }
  for (const name of existingPages(dir)) {
    if (!expected.has(name)) errors.push(`${BRICK_DOCS_DIR}/${name} is not a published brick's page (run pnpm docs:bricks to delete it)`);
  }
  return errors;
}

/** Writes docs/bricks/ and deletes pages that are not expected; returns the changed file names. */
export function writeBrickDocs(targetRoot: string, fallbackRoot: string = repoRoot): string[] {
  const expected = renderBrickDocs(loadBrickDocsInputs(targetRoot, fallbackRoot));
  const dir = join(targetRoot, BRICK_DOCS_DIR);
  mkdirSync(dir, { recursive: true });
  const changed: string[] = [];
  for (const [name, text] of expected) {
    const path = join(dir, name);
    const current = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : undefined;
    if (current === text) continue;
    writeFileSync(path, text, "utf8");
    changed.push(name);
  }
  for (const name of existingPages(dir)) {
    if (expected.has(name)) continue;
    rmSync(join(dir, name));
    changed.push(name);
  }
  return changed;
}

export function runGenerateBrickDocsCli(argv: string[] = process.argv.slice(2)): number {
  let targetRoot = repoRoot;
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      targetRoot = resolve(argv[i + 1]!);
      i += 1;
    } else if (argv[i] === "--check") {
      check = true;
    }
  }
  if (check) {
    const errors = checkBrickDocs(targetRoot);
    if (errors.length > 0) {
      console.error("docs:bricks:check FAILED:");
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }
    console.log(`docs:bricks:check passed: ${BRICK_DOCS_DIR} matches the manifests and evidence.`);
    return 0;
  }
  const changed = writeBrickDocs(targetRoot);
  console.log(
    changed.length > 0 ? `Updated ${changed.length} file(s) in ${BRICK_DOCS_DIR}: ${changed.join(", ")}` : `${BRICK_DOCS_DIR} is already up to date.`,
  );
  return 0;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exit(runGenerateBrickDocsCli());
}
