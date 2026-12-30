// Issue #218: the brick locks of the builds an environment runs and has run, moved from index.ts.
import type { D1Like } from "@tangebricks/sdk";
import { isReadableLock } from "@tangebricks/assembler";
import type { ProjectLock } from "@tangebricks/assembler";
import { DEPLOYMENT_OF_PROJECT_ORG } from "../project-org.ts";
import type { DeployContext } from "./context.ts";

// Story 6.3: how many build locks one app keeps, and how many past builds the high-water marks look at.
const BUILD_LOCK_CACHE_MAX = 2000;
const DEPLOYED_LOCK_HISTORY_LIMIT = 500;

/**
 * Story 6.1: the lock (project.json) of the build an environment runs. No build hash: nothing deployed ("none"). A build
 * hash whose build is missing, does not parse, or whose lock is not `bricks: [{ id, version }]` is "unreadable": the
 * upgrade checks then refuse rather than pass (they cannot tell what would move).
 */
export async function deployedLockOf(
  db: D1Like,
  project: string,
  buildHash: string | null | undefined,
): Promise<
  { state: "none"; lock: null } | { state: "ok"; lock: ProjectLock; files: Record<string, string> } | { state: "unreadable"; lock: null; why: string }
> {
  if (!buildHash) return { state: "none", lock: null };
  const row = await db
    .prepare("SELECT files_json FROM builds WHERE build_hash = ? AND project_id = ? LIMIT 1")
    .bind(buildHash, project)
    .first<{ files_json: string }>();
  if (!row) return { state: "unreadable", lock: null, why: `the deployed build ${buildHash} is not stored` };
  let files: unknown;
  try {
    files = JSON.parse(row.files_json);
  } catch {
    return { state: "unreadable", lock: null, why: `the files of the deployed build ${buildHash} do not parse` };
  }
  const text = files && typeof files === "object" ? (files as Record<string, unknown>)["project.json"] : undefined;
  if (typeof text !== "string") return { state: "unreadable", lock: null, why: `the deployed build ${buildHash} has no project.json` };
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch {
    return { state: "unreadable", lock: null, why: `the project.json of the deployed build ${buildHash} does not parse` };
  }
  if (!isReadableLock(lock)) return { state: "unreadable", lock: null, why: `the project.json of the deployed build ${buildHash} has no valid bricks list` };
  // story 6.3: the build's files too (the upgrade review compares its migrations with the next build's)
  return { state: "ok", lock, files: files as Record<string, string> };
}

/** Story 6.1: the locks of every build an environment has run (its deployments), the readable ones. */
/**
 * Story 6.1: the locks of the builds an environment has run (its deployments), the readable ones. Story 6.3: bounded and
 * cheap, as GET upgrades asks it: only the distinct build hashes of its latest DEPLOYED_LOCK_HISTORY_LIMIT deployments,
 * and of each build only its project.json (extracted in SQL), cached per build hash (a build's files never change).
 */
export async function deployedLockHistory(db: D1Like, project: string, envName: string, deployContext: DeployContext): Promise<ProjectLock[]> {
  const { buildLockCache } = deployContext;
  const hashes = (
    (
      await db
        .prepare(
          `SELECT build_hash FROM deployments WHERE project_id = ? AND env_name = ? AND build_hash IS NOT NULL AND ${DEPLOYMENT_OF_PROJECT_ORG} GROUP BY build_hash ORDER BY MAX(created_at) DESC LIMIT ?`,
        )
        .bind(project, envName, DEPLOYED_LOCK_HISTORY_LIMIT)
        .all<{ build_hash: string }>()
    ).results ?? []
  ).map((r) => r.build_hash);
  const missing = hashes.filter((h) => !buildLockCache.has(`${project}:${h}`));
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const rows = await db
      .prepare(
        `SELECT build_hash, json_extract(files_json, '$."project.json"') AS lock_json FROM builds WHERE project_id = ? AND build_hash IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(project, ...chunk)
      .all<{ build_hash: string; lock_json: string | null }>();
    const found = new Map((rows.results ?? []).map((r) => [r.build_hash, r.lock_json]));
    for (const hash of chunk) {
      let lock: ProjectLock | null = null;
      try {
        const parsed = JSON.parse(String(found.get(hash) ?? "null")) as unknown;
        lock = isReadableLock(parsed) ? parsed : null;
      } catch {
        // an unreadable old build adds no high-water mark
      }
      if (buildLockCache.size >= BUILD_LOCK_CACHE_MAX) buildLockCache.delete(buildLockCache.keys().next().value!);
      buildLockCache.set(`${project}:${hash}`, lock);
    }
  }
  return hashes.map((h) => buildLockCache.get(`${project}:${h}`)).filter((l): l is ProjectLock => Boolean(l));
}

export function deployedLockUnreadable(envName: string, why: string) {
  return {
    code: "DEPLOYED_LOCK_UNREADABLE",
    message: `The lock of the build deployed to ${envName} cannot be read (${why}), so the brick moves of this deploy cannot be checked. Nothing was deployed.`,
    remediation: "Roll the environment back to a deployment whose build Studio still holds, or redeploy it from Studio, then try again.",
  };
}
