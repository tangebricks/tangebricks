// Story 16.10: whether Studio's database and its Durable Objects fit together, above all after the database alone was put back
// to an earlier moment. It only looks: it changes nothing, makes nothing and shows nothing of what a project holds.
//
// Some projects at a time, in the order of their names, so one request stays far below what a Worker may do.
import type { D1Like } from "@tangebricks/sdk";
import type { BlueprintHead, StudioApiEnv } from "./blueprint-do.ts";
import { openDeletions } from "./organization-deletion.ts";
import { defaultSandboxIdFor } from "./project-purge.ts";
import { DurableSandboxPlatform } from "./sandbox-do.ts";
import type { SandboxDoNamespace } from "./sandbox-do.ts";

const PROJECTS_PER_STEP = 40;
const AT_ONCE = 8;
const STEP_MS = 20_000;

export interface Finding {
  /** For the test and for scripts: which of the cases below it is. */
  kind: string;
  project?: string;
  organization?: string;
  /** What does not fit, and what to do, for an operator. */
  problem: string;
  todo: string;
}

interface ProjectRow {
  project_id: string;
  org_id: string;
  current_revision: number;
  semantic_hash: string | null;
}
interface SandboxRow {
  project_id: string;
  sandbox_id: string;
  dispatch_namespace: string;
  build_hash: string;
  status: string;
  expires_at: string;
}
interface EnvironmentRow {
  project_id: string;
  env_name: string;
  deployed_rev: number | null;
  unproven: number;
}

const rowsOf = async <T>(db: D1Like, sql: string, projects: string[]): Promise<T[]> =>
  ((await db.prepare(sql).bind(JSON.stringify(projects)).all()).results ?? []) as T[];

function contentsFindings(row: ProjectRow, head: BlueprintHead, environments: EnvironmentRow[]): Array<Omit<Finding, "project" | "organization">> {
  const revision = Number(row.current_revision);
  if (!head.holds) {
    if (revision === 0) return []; // never edited: there was nothing to lose
    return [
      {
        kind: "PROJECT_EMPTY",
        problem: `Studio's database has the project at version ${revision}, but its contents are gone. It was probably deleted after the moment you went back to.`,
        todo: "It cannot be brought back. Do not let anybody work in it. Ask an owner of the organization to delete it under Settings, or tell them that it is lost.",
      },
    ];
  }
  if (head.orgId !== null && head.orgId !== row.org_id) {
    return [
      {
        kind: "PROJECT_OF_ANOTHER_ORGANIZATION",
        problem: `The contents belong to another organization (${head.orgId}). The name was probably used again after the moment you went back to.`,
        todo: "Studio refuses to show them here. Do not delete the project: that deletes the contents of the other one. Ask both organizations first which of them keeps the name.",
      },
    ];
  }
  const found: Array<Omit<Finding, "project" | "organization">> = [];
  if (head.revision < revision) {
    found.push({
      kind: "CONTENTS_OLDER",
      problem: `Studio's database has version ${revision}, but the contents are at version ${head.revision}. Changes are missing.`,
      todo: "Ask the people of the project to look at it, and to make the missing changes again. Tell them before they deploy.",
    });
  } else if (head.revision > revision || (row.semantic_hash && head.semanticHash !== row.semantic_hash)) {
    found.push({
      kind: "CONTENTS_NEWER",
      problem: `The contents are at version ${head.revision}, and Studio's database still says ${revision}. Usually that is only the number.`,
      todo: "Usually nothing: the number is right again after the next change. If the project was deleted and made again after that moment, these are the contents of the later one.",
    });
  }
  for (const env of environments) {
    if (env.deployed_rev !== null && Number(env.deployed_rev) > head.revision) {
      found.push({
        kind: "APP_NEWER_THAN_CONTENTS",
        problem: `The app in ${env.env_name} was deployed from version ${env.deployed_rev}, which the project no longer has.`,
        todo: "The app keeps running. Tell the people of the project: the next deploy puts the older contents there.",
      });
    }
  }
  return found;
}

function sandboxFinding(
  row: SandboxRow | undefined,
  live: { buildHash: string; expiresAt: string } | null,
  now: string,
): Omit<Finding, "project" | "organization"> | null {
  const saysRunning = row !== undefined && row.status === "active" && row.expires_at > now;
  const runs = live !== null && live.expiresAt > now;
  if (saysRunning && !runs) {
    return {
      kind: "SANDBOX_GONE",
      problem: "Studio's database says that the sandbox runs, but it has ended.",
      todo: "Nothing is needed. A new deploy to the sandbox makes it again, with an empty database.",
    };
  }
  if (!saysRunning && runs) {
    return {
      kind: "SANDBOX_NOT_ON_RECORD",
      problem: `A sandbox runs that Studio's database does not know. It ends by itself on ${live.expiresAt.slice(0, 10)}.`,
      todo: "Ask the people of the project to deploy to the sandbox again if they need it. If they must not have it, suspend the organization.",
    };
  }
  if (saysRunning && live && live.buildHash !== row.build_hash) {
    return {
      kind: "SANDBOX_NEWER",
      problem: "The sandbox runs another version than Studio's database says.",
      todo: "Ask the people of the project to deploy to the sandbox again. That puts the record right.",
    };
  }
  return null;
}

export interface CheckStep {
  checked: number;
  findings: Finding[];
  /** Send it as `after` to go on; null when every project was looked at. */
  next: string | null;
}

export async function checkStep(env: StudioApiEnv, after: string | null, limit = PROJECTS_PER_STEP): Promise<CheckStep> {
  const db = env.STUDIO_DB;
  const until = Date.now() + STEP_MS;
  const now = new Date().toISOString();
  const { results } = await db
    .prepare("SELECT project_id, org_id, current_revision, semantic_hash FROM projects WHERE project_id > ? ORDER BY project_id LIMIT ?")
    .bind(after ?? "", limit + 1)
    .all<ProjectRow>();
  const page = (results ?? []).slice(0, limit);
  const more = (results ?? []).length > limit;
  const names = page.map((p) => p.project_id);
  const environments = await rowsOf<EnvironmentRow>(
    db,
    `SELECT e.project_id, e.env_name, e.deployed_rev, EXISTS (SELECT 1 FROM environment_deploy_claims c WHERE c.project_id = e.project_id AND c.env_name = e.env_name
       AND c.account_id = e.account_id AND c.changed_since IS NOT NULL) AS unproven
     FROM project_environments e WHERE e.project_id IN (SELECT value FROM json_each(?1))`,
    names,
  );
  const sandboxes = await rowsOf<SandboxRow>(
    db,
    "SELECT project_id, sandbox_id, dispatch_namespace, build_hash, status, expires_at FROM studio_sandboxes WHERE project_id IN (SELECT value FROM json_each(?1))",
    names,
  );

  const findings: Finding[] = [];
  if (after === null) {
    const open = await openDeletions(db);
    if (open > 0) {
      findings.push({
        kind: "DELETIONS_LEFT",
        problem: `${open} ${open === 1 ? "deletion is" : "deletions are"} not finished.`,
        todo: "First put back the projects under projectsMadeSince that somebody needs. Then send POST /api/admin/deletions/finish until it answers 200.",
      });
    }
  }

  const look = async (row: ProjectRow): Promise<Finding[]> => {
    const about = { project: row.project_id, organization: row.org_id };
    const could = (what: string): Finding => ({
      kind: "COULD_NOT_LOOK",
      ...about,
      problem: `${what} did not answer, so nothing is known about it.`,
      todo: "Run the check again. If it stays like this, look at the errors of the Worker in the Cloudflare dashboard.",
    });
    const mine = environments.filter((e) => e.project_id === row.project_id);
    const found: Finding[] = [];
    try {
      const stub = env.BLUEPRINT_DO.get(env.BLUEPRINT_DO.idFromName(row.project_id));
      const answer = await stub.fetch(`http://blueprint-do/head?project=${encodeURIComponent(row.project_id)}`);
      if (!answer.ok) throw new Error(`status ${answer.status}`);
      found.push(...contentsFindings(row, (await answer.json()) as BlueprintHead, mine).map((f) => ({ ...about, ...f })));
    } catch (error) {
      console.error("restore check: a project did not answer:", error instanceof Error ? error.message : "unknown error");
      found.push(could("The project's contents"));
    }
    for (const e of mine.filter((one) => Number(one.unproven) === 1)) {
      found.push({
        kind: "DEPLOY_AGAIN",
        ...about,
        problem: `Studio does not know what the app in ${e.env_name} runs now: a deploy did not end well, or was made after the moment you went back to.`,
        todo: `The app keeps running. Ask the people of the project to deploy to ${e.env_name} again.`,
      });
    }
    const namespace = env.SANDBOX_DO as unknown as SandboxDoNamespace | undefined;
    if (namespace) {
      const platform = new DurableSandboxPlatform(namespace, row.project_id);
      const rows = sandboxes.filter((s) => s.project_id === row.project_id);
      const usual = defaultSandboxIdFor(row.project_id);
      for (const sandboxId of new Set([...rows.map((s) => s.sandbox_id), usual])) {
        try {
          const sandbox = rows.find((s) => s.sandbox_id === sandboxId);
          const worker = await platform.getWorker(sandbox?.dispatch_namespace ?? "px-sandboxes", sandboxId);
          const finding = sandboxFinding(sandbox, worker, now);
          if (finding) found.push({ ...about, ...finding });
        } catch (error) {
          console.error("restore check: a sandbox did not answer:", error instanceof Error ? error.message : "unknown error");
          found.push(could("The sandbox"));
        }
      }
    }
    return found;
  };

  let checked = 0;
  while (checked < page.length && (checked === 0 || Date.now() < until)) {
    const some = page.slice(checked, checked + AT_ONCE);
    findings.push(...(await Promise.all(some.map(look))).flat());
    checked += some.length;
  }
  return { checked, findings, next: checked < page.length || more ? page[checked - 1]!.project_id : null };
}
