// Story 14.30: how an organization comes to hold a project name (`projects.project_id`), and how a write makes sure it still
// does. The rule: only a write that really happens takes a name, so a refused request leaves no project.
//  - authorizeProjectAccess (auth.ts) never creates a row. Mode "read" or "mutate" on a project that does not exist is a 404.
//    Mode "create" is for the few routes a first write may go to; it only says the name could be taken.
//  - The row is made here (claimProject), at the write: by the project's Blueprint object once the change has passed its
//    checks, or by the routes that save a first secret, connection or connection request. Project create (auth.ts) makes its
//    own, and also removes what an earlier project of that name left.
//  - The Blueprint object asks before it writes whether the caller's organization still holds the project
//    (refuseOtherHolder), and its update of the row asks for the organization again.
import { createEmptyBlueprint, semanticHash } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { hasLeftoverProjectState } from "./project-purge.ts";
import { writeProject } from "./usage-limits.ts";
import type { LimitRefusal, UsageLimitSettings } from "./usage-limits.ts";

/**
 * Slugs no new project may take. `default` is the project id that connection rows carry when no project is given, so a
 * project with that slug would see them as its own.
 */
export const RESERVED_PROJECT_SLUGS: ReadonlySet<string> = new Set(["default"]);

export function reservedProjectSlugError(project: string): { code: "PROJECT_SLUG_RESERVED"; message: string } {
  return { code: "PROJECT_SLUG_RESERVED", message: `The project name "${project}" is reserved; choose a different name` };
}

type ProjectNameRefusal = { ok: false; status: 400 | 403 | 404 | 409; error: { code: string; message: string } };
export type ProjectClaimRefusal = ProjectNameRefusal | ({ ok: false } & LimitRefusal);

/** Whose place under the usage limits a new project takes (usage-limits.ts). Every route and object that claims one says so. */
export interface ProjectClaimer {
  env: UsageLimitSettings;
  person: string | undefined;
}

const FORBIDDEN_ORG: ProjectClaimRefusal = {
  ok: false,
  status: 403,
  error: { code: "FORBIDDEN_ORG", message: "Access denied: project belongs to another organization" },
};

/** The MCP tools whose first use may create the project: each changes its blueprint, proposes a change or asks for a connection. */
export const FIRST_WRITE_TOOLS: ReadonlySet<string> = new Set(["apply_ops", "enable_brick", "define_entity", "import_api", "request_connection"]);

/** Why a write of `orgId` may not take the free name `project`, or null. Changes nothing. */
export async function refuseProjectName(db: D1Like, project: string, orgId: string): Promise<ProjectNameRefusal | null> {
  if (RESERVED_PROJECT_SLUGS.has(project)) return { ok: false, status: 400, error: reservedProjectSlugError(project) };
  // A slug that still carries a deleted project's state (a purge marker, or another org's history or rows) is claimed only
  // through project create, which purges it first (project-purge.ts). A write here would land on that state.
  // What another first write of the same organization has just saved is not a leftover: the project is there then.
  if ((await hasLeftoverProjectState(db, project, orgId)) && (await holderOf(db, project)) !== orgId) {
    return {
      ok: false,
      status: 409,
      error: { code: "PROJECT_NOT_CREATED", message: `Project "${project}" does not exist; create the project first` },
    };
  }
  return null;
}

async function holderOf(db: D1Like, project: string): Promise<string | null> {
  const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
  return row?.org_id ?? null;
}

/** Whether `orgId` holds the project now. */
export async function holdsProject(db: D1Like, project: string, orgId: string): Promise<boolean> {
  return (await holderOf(db, project)) === orgId;
}

/**
 * Takes the free name `project` for `orgId`, or says why not. A row the organization already has is left as it is; of two
 * organizations at once, one gets the name and the other is refused.
 */
export async function claimProject(
  db: D1Like,
  project: string,
  orgId: string,
  by: ProjectClaimer = { env: {}, person: undefined },
): Promise<ProjectClaimRefusal | null> {
  const refusal = await refuseProjectName(db, project, orgId);
  if (refusal) return refusal;
  // A delete writes its purge marker as it removes the row, so the insert asks for the marker once more.
  const { refusal: limit } = await writeProject(db, by.env, {
    project,
    orgId,
    person: by.person,
    semanticHash: semanticHash(createEmptyBlueprint(project)),
    nowIso: new Date().toISOString(),
    unlessPurging: true,
  });
  const holder = await holderOf(db, project);
  if (holder === orgId) return null;
  if (holder === null && limit) return { ok: false, ...limit };
  return holder === null ? projectRemoved(project) : FORBIDDEN_ORG;
}

export function projectRemoved(project: string): ProjectNameRefusal {
  return {
    ok: false,
    status: 404,
    error: { code: "PROJECT_NOT_FOUND", message: `Project "${project}" not found: it was removed meanwhile, and this change went with it` },
  };
}

/** The Blueprint object's refusal of a write as a validation issue, for the MCP tools: they read `issues`. */
export function refusalAsIssues(error: unknown): unknown {
  const { code, message, issues } = (error ?? {}) as { code?: string; message?: string; issues?: unknown };
  return issues !== undefined || !message ? error : { code: "VALIDATION_FAILED", issues: [{ code: code ?? "REFUSED", path: "project", message }] };
}

/**
 * Before a write to the project's Blueprint object: null when `orgId` holds the project. With `create`, a name nobody holds
 * is taken, but only once `check` (the same change, tried without keeping it) has passed.
 */
export async function refuseOtherHolder<R>(
  db: D1Like,
  p: { project: string; orgId: string; create: boolean; by: ProjectClaimer },
  check: () => Promise<R | null>,
): Promise<ProjectClaimRefusal | R | null> {
  const holder = await holderOf(db, p.project);
  if (holder === p.orgId) return null;
  if (holder !== null) return FORBIDDEN_ORG;
  if (!p.create) return projectRemoved(p.project);
  return (await check()) ?? (await claimProject(db, p.project, p.orgId, p.by));
}
