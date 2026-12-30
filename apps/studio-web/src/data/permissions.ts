import { getActiveOrg, useStudioStore, type StudioState } from "../store.ts";
import type { StudioOrgRole } from "../types.ts";

// AD-13: role gating has one helper. `can(action, role)` answers whether the active org role may do something Studio
// offers, and why not when it may not. The role comes from the server (the session's org membership, AD-S12), and the
// server stays the authority: this only decides what the UI offers, so a control is never enabled for a call the
// server would refuse. Every control that changes state asks here, and every sheet or dialog that changes state asks
// again where it opens.

/** What Studio lets a person do today. The list is closed: a new action is added here, with its row in the matrix. */
export const STUDIO_ACTIONS = [
  "edit_blueprint",
  "review_proposals",
  "approve_requests",
  "run_tests",
  "edit_records",
  "deploy",
  "rollback",
  "manage_secrets",
  "manage_connections",
  "create_project",
  "import_api",
  "apply_template",
  "manage_retention",
  "move_sandbox_to_byoc",
  "manage_members",
  "manage_agents",
  "delete_project",
  "repair_environments",
] as const;

export type StudioAction = (typeof STUDIO_ACTIONS)[number];

export const STUDIO_ROLES: readonly StudioOrgRole[] = ["owner", "admin", "builder", "viewer"];

/**
 * The matrix: which roles may do each action. It mirrors studio-api's checks: changing a project needs owner, admin or
 * builder (`canMutateProject`), and managing the organization's members needs owner or admin (`canManageOrg`).
 */
export const PERMISSIONS: Record<StudioAction, readonly StudioOrgRole[]> = {
  edit_blueprint: ["owner", "admin", "builder"],
  review_proposals: ["owner", "admin", "builder"],
  approve_requests: ["owner", "admin", "builder"],
  run_tests: ["owner", "admin", "builder"],
  edit_records: ["owner", "admin", "builder"],
  deploy: ["owner", "admin", "builder"],
  rollback: ["owner", "admin", "builder"],
  manage_secrets: ["owner", "admin", "builder"],
  manage_connections: ["owner", "admin", "builder"],
  create_project: ["owner", "admin", "builder"],
  import_api: ["owner", "admin", "builder"],
  apply_template: ["owner", "admin", "builder"],
  manage_retention: ["owner", "admin", "builder"],
  move_sandbox_to_byoc: ["owner", "admin", "builder"],
  manage_members: ["owner", "admin"],
  // Story 11.13: the org's agents (MCP tokens): their scopes and revoke, as the mcp-tokens API allows.
  manage_agents: ["owner", "admin"],
  // Story 11.18: deleting a project (Settings, Danger zone), as DELETE /api/projects/:project allows.
  delete_project: ["owner", "admin"],
  // Story 14.30: removing deploy settings recorded under another organization, as POST .../environment-repair allows.
  repair_environments: ["owner"],
};

/** What each action is, as the end of "Viewers can't …". */
const ACTION_PHRASE: Record<StudioAction, string> = {
  edit_blueprint: "change this project",
  review_proposals: "accept or reject suggested changes",
  approve_requests: "approve or reject approval requests",
  run_tests: "run tests",
  edit_records: "edit records",
  deploy: "deploy",
  rollback: "roll back a deploy",
  manage_secrets: "change secrets",
  manage_connections: "change connections",
  create_project: "create projects",
  import_api: "import APIs",
  apply_template: "apply templates",
  manage_retention: "change data retention",
  move_sandbox_to_byoc: "move the sandbox",
  manage_members: "manage members",
  manage_agents: "manage agents",
  delete_project: "delete this project",
  repair_environments: "remove saved deploy settings",
};

const ROLE_PLURAL: Record<StudioOrgRole, string> = { owner: "Owners", admin: "Admins", builder: "Builders", viewer: "Viewers" };

export const ROLE_NOT_LOADED = "Your role in this organization hasn't loaded yet.";
export const NO_ORGANIZATION = "Join or create an organization first.";
export const NOT_A_MEMBER = "You're not a member of this organization.";

/**
 * Why there is no role: the session or its orgs are still loading, the signed-in user belongs to no organization, or the
 * selected organization is not one of theirs. Only "loading" is temporary.
 */
export type RoleAbsence = "loading" | "no-org" | "not-member";

const ABSENCE_REASON: Record<RoleAbsence, string> = {
  loading: ROLE_NOT_LOADED,
  "no-org": NO_ORGANIZATION,
  "not-member": NOT_A_MEMBER,
};

export interface Permission {
  allowed: boolean;
  /** Why not, in a plain sentence naming the role; null when allowed. */
  reason: string | null;
}

const ALLOWED: Permission = { allowed: true, reason: null };

function orList(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

function isRole(role: unknown): role is StudioOrgRole {
  return typeof role === "string" && (STUDIO_ROLES as readonly string[]).includes(role);
}

/** May `role` do `action`? An absent role may do nothing, with the reason it is absent; an unknown one counts as loading. */
export function can(action: StudioAction, role: StudioOrgRole | RoleAbsence | null | undefined): Permission {
  if (role === "no-org" || role === "not-member") return { allowed: false, reason: ABSENCE_REASON[role] };
  if (!isRole(role)) return { allowed: false, reason: ROLE_NOT_LOADED };
  const roles = PERMISSIONS[action];
  if (roles.includes(role)) return ALLOWED;
  return { allowed: false, reason: `${ROLE_PLURAL[role]} can't ${ACTION_PHRASE[action]}. Ask an ${orList([...roles])}.` };
}

/**
 * The active org's role as the server gave it, or why there is none. The session sets the user and their orgs together,
 * so a signed-in user with no orgs has none to load; a selected org id missing from the user's orgs is not theirs.
 */
export function activeRoleOf(state: Pick<StudioState, "user" | "orgs" | "activeOrgId">): StudioOrgRole | RoleAbsence {
  if (state.orgs.length === 0) return state.user ? "no-org" : "loading";
  if (state.activeOrgId && !state.orgs.some((o) => o.id === state.activeOrgId)) return "not-member";
  return getActiveOrg(state)?.role ?? "loading";
}

/** `can(action)` for the active org's role, re-rendering when the role changes. */
export function useCan(action: StudioAction): Permission {
  const role = useStudioStore((s) => activeRoleOf(s));
  return can(action, role);
}
