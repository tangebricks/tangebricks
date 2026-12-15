// Story 4.2: which workspace packages are published, computed in one place. The list is every production- and beta-tier
// brick (evidence/brick-tiers.json), the packages an app or a person uses directly (sdk, telemetry, cli, mcp-server and,
// story 4.4, create: `npm create @tangebricks`),
// and every @tangebricks package those need at run time (their `dependencies` and, story 4.5, `peerDependencies`,
// followed to the end). Experimental bricks,
// apps/* and the packages in NEVER_PUBLISHED never join it; a listed package that needs one of them fails, naming both.
// `pnpm registry:check` and `pnpm release -- <version> --publish-dry-run` publish this list and nothing else. Story 4.3:
// it lives in the command line so `tangebricks eject` (registry mode) can refuse a package that is never published;
// scripts/lib/publish-list.ts re-exports it.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The packages published whatever the tiers say: the SDK, telemetry, the command line, the MCP server and `npm create @tangebricks`. */
const PUBLISH_ROOTS = ["@tangebricks/sdk", "@tangebricks/telemetry", "@tangebricks/cli", "@tangebricks/mcp-server", "@tangebricks/create"] as const;

/** Workspace packages that are never published: the deploy tooling, the test harness and the integration importer. */
export const NEVER_PUBLISHED = new Set<string>(["@tangebricks/deploy", "@tangebricks/harness", "@tangebricks/integrations"]);

/** The tiers a brick is published at. */
const PUBLISHED_TIERS = new Set(["production", "beta"]);

export interface WorkspacePackage {
  name: string;
  /** Repo-relative folder, forward slashes (for example `packages/sdk`). */
  dir: string;
  /**
   * The @tangebricks packages its `dependencies` and `peerDependencies` name (devDependencies are not needed at run time).
   * Story 4.5: a brick names its first-party packages as peers (one copy per app), so the closure and the publish order
   * follow peers as they follow dependencies.
   */
  dependencies: string[];
}

export interface PublishedPackage {
  name: string;
  dir: string;
  /** Why it is listed: a brick's tier, a root, or the package that needs it. */
  reason: string;
}

export interface BrickTier {
  id: string;
  tier: string;
}

/** Every workspace package under apps/, packages/ and bricks/ (the folders pnpm-workspace.yaml names). */
export function readWorkspace(repoRoot: string): WorkspacePackage[] {
  const out: WorkspacePackage[] = [];
  for (const group of ["apps", "packages", "bricks"]) {
    const base = join(repoRoot, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base).sort()) {
      const file = join(base, entry, "package.json");
      if (!existsSync(file)) continue;
      const manifest = JSON.parse(readFileSync(file, "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (!manifest.name) continue;
      out.push({
        name: manifest.name,
        dir: `${group}/${entry}`,
        dependencies: [...new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})])]
          .filter((d) => d.startsWith("@tangebricks/"))
          .sort(),
      });
    }
  }
  return out;
}

/** The brick tiers recorded in evidence/brick-tiers.json. */
export function readBrickTiers(repoRoot: string): BrickTier[] {
  const json = JSON.parse(readFileSync(join(repoRoot, "evidence", "brick-tiers.json"), "utf8")) as { bricks?: BrickTier[] };
  return (json.bricks ?? []).map((b) => ({ id: b.id, tier: b.tier }));
}

/** Problems with a publish list: a listed package that is experimental-tier or under apps/, or that needs an unlisted one. */
export function publishListProblems(listed: readonly string[], workspace: readonly WorkspacePackage[], tiers: readonly BrickTier[]): string[] {
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const tierOf = new Map(tiers.map((t) => [`@tangebricks/${t.id}`, t.tier]));
  const set = new Set(listed);
  const problems: string[] = [];
  for (const name of listed) {
    const pkg = byName.get(name);
    if (!pkg) {
      problems.push(`${name} is listed but is not a workspace package`);
      continue;
    }
    if (pkg.dir.startsWith("apps/")) problems.push(`${name} (${pkg.dir}) is an app; apps are never published`);
    if (pkg.dir.startsWith("bricks/")) {
      const tier = tierOf.get(name);
      if (!tier || !PUBLISHED_TIERS.has(tier))
        problems.push(`${name} is ${tier ?? "not"}-tier${tier ? "" : " in evidence/brick-tiers.json"}; only production and beta bricks are published`);
    }
    if (NEVER_PUBLISHED.has(name)) problems.push(`${name} is never published`);
    for (const dep of pkg.dependencies)
      if (!set.has(dep)) problems.push(`${name} depends on ${dep}, which is not on the publish list (an installed ${name} could not resolve it)`);
  }
  return problems;
}

/** Orders packages so every one comes after the listed packages it depends on (ties by name); a cycle is a problem. */
function topologicalOrder(listed: readonly string[], workspace: readonly WorkspacePackage[]): { order: string[]; problems: string[] } {
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const set = new Set(listed);
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const problems: string[] = [];
  const visit = (name: string, path: string[]) => {
    const seen = state.get(name);
    if (seen === "done") return;
    if (seen === "visiting") {
      problems.push(`dependency cycle: ${[...path, name].join(" -> ")}`);
      return;
    }
    state.set(name, "visiting");
    for (const dep of byName.get(name)?.dependencies ?? []) if (set.has(dep)) visit(dep, [...path, name]);
    state.set(name, "done");
    order.push(name);
  };
  for (const name of [...listed].sort()) visit(name, []);
  return { order, problems };
}

/**
 * The publish list in publish (dependency) order: production and beta bricks, the roots, and every @tangebricks package
 * they depend on at run time. Following a dependency stops at apps, experimental bricks and NEVER_PUBLISHED packages,
 * which leaves the dependent listed with a missing dependency: publishListProblems then names both.
 */
export function computePublishList(workspace: readonly WorkspacePackage[], tiers: readonly BrickTier[]): { packages: PublishedPackage[]; problems: string[] } {
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const reasons = new Map<string, string>();
  const queue: string[] = [];
  const add = (name: string, reason: string) => {
    if (reasons.has(name)) return;
    reasons.set(name, reason);
    queue.push(name);
  };
  const problems: string[] = [];
  for (const t of tiers)
    if (PUBLISHED_TIERS.has(t.tier)) {
      const name = `@tangebricks/${t.id}`;
      if (byName.get(name)?.dir === `bricks/${t.id}`) add(name, `${t.tier}-tier brick`);
      else problems.push(`${name} is ${t.tier}-tier but bricks/${t.id} is not a workspace package`);
    }
  for (const root of PUBLISH_ROOTS) add(root, "published directly");
  while (queue.length > 0) {
    const name = queue.shift()!;
    for (const dep of byName.get(name)?.dependencies ?? []) {
      const pkg = byName.get(dep);
      if (!pkg || pkg.dir.startsWith("apps/") || pkg.dir.startsWith("bricks/") || NEVER_PUBLISHED.has(dep)) continue;
      add(dep, `needed by ${name}`);
    }
  }
  const listed = [...reasons.keys()];
  problems.push(...publishListProblems(listed, workspace, tiers));
  const { order, problems: cycles } = topologicalOrder(listed, workspace);
  problems.push(...cycles);
  return { packages: order.map((name) => ({ name, dir: byName.get(name)?.dir ?? "", reason: reasons.get(name)! })), problems };
}

/** The repository's publish list; throws naming every problem. */
export function publishList(repoRoot: string): PublishedPackage[] {
  const { packages, problems } = computePublishList(readWorkspace(repoRoot), readBrickTiers(repoRoot));
  if (problems.length > 0) throw new Error(`the publish list is wrong:\n  ${problems.join("\n  ")}`);
  return packages;
}
