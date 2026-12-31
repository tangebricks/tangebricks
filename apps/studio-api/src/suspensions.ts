// Story 16.7, part C: an operator suspends a person or an organization, and undoes it. For a Studio that is run for other
// people: without a row in studio_suspensions nothing here has an effect.
//
// The checks are conditions inside queries that Studio makes anyway (the token lookup, the session read, the project's
// authorisation), so no request makes a round trip more. A suspension deletes nothing: its undo deletes the row.
// docs/sign-up-controls.md describes it for operators.
import { getPath } from "hono/utils/url";
import { sha256Hex } from "@tangebricks/assembler";
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { DurableSandboxPlatform } from "./sandbox-do.ts";
import type { SandboxDoNamespace } from "./sandbox-do.ts";
import { closeProjectSockets } from "./socket-access.ts";
import { orgStoppedSql, orgSuspendedSql } from "./suspension-sql.ts";

type SuspendedKind = "person" | "organization";

export interface SuspensionSettings {
  /** How a suspended person reaches the operator: an address or a sentence, shown as text. Unset: nothing is said about it. */
  PX_STUDIO_CONTACT?: string;
}

export const contactOf = (env: SuspensionSettings): string | null => env.PX_STUDIO_CONTACT?.trim().slice(0, 300) || null;
const askThere = (env: SuspensionSettings): string => {
  const contact = contactOf(env);
  return contact ? ` To ask about it: ${contact}` : "";
};

export const accountSuspended = (env: SuspensionSettings, who: "you" | "token" = "you") => ({
  code: "ACCOUNT_SUSPENDED" as const,
  message:
    who === "you"
      ? `Your account is suspended by the people who run this Studio. Nothing was deleted.${askThere(env)}`
      : `This agent token does not work: the person it acts for, or who made it, is suspended by the people who run this Studio.${askThere(env)}`,
});
/** For a new account with the address of a suspended one. It does not say why: whoever types an address may not own it. */
export const addressRefused = (env: SuspensionSettings) => ({
  code: "ADDRESS_NOT_ACCEPTED" as const,
  message: `This Studio takes no new account with this address.${askThere(env)}`,
});
export const organizationSuspended = (env: SuspensionSettings = {}) => ({
  code: "ORGANIZATION_SUSPENDED" as const,
  message: `This organization is suspended by the people who run this Studio. Nothing was deleted. Your other organizations still work.${askThere(env)}`,
});

/** For /api/auth/me: what Studio shows a suspended person in place of everything else. */
export const suspendedNote = (env: SuspensionSettings) => ({ suspended: { contact: contactOf(env) } });

/** The organization in the address of a route under /api/orgs/:orgId. Hono's own reading of it: it decodes before it routes. */
export function orgOfPath(request: Request): string | null {
  const segment = /^\/api\/orgs\/([^/]+)/.exec(getPath(request))?.[1];
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** What a suspended person may still send to the sign-in routes: signing in (perhaps as someone else), looking, signing out. */
export const AUTH_WHILE_SUSPENDED = /^\/api\/auth\/(login|logout|signup|sign-in\/.+|sign-up\/.+|sign-out|me|methods|get-session|error|ok|callback\/.+)\/?$/;

/** Keyed with Studio's own secret, so a copy of the table does not say whose address it was. Each use has digests of its own. */
export const addressDigest = (
  env: { BETTER_AUTH_SECRET?: string },
  email: string,
  use: "suspended-address" | "used" = "suspended-address",
): Promise<string> => {
  if (!env.BETTER_AUTH_SECRET) throw new Error("Missing required secret BETTER_AUTH_SECRET");
  return sha256Hex(JSON.stringify([use, env.BETTER_AUTH_SECRET, email.trim().toLowerCase()]));
};

/** The tokens a person made (those of an organization they left were revoked): they may hold the secret of one that acts for somebody else. */
export const TOKENS_MADE_BY = `SELECT json_extract(a.details_json, '$.tokenId') AS id FROM studio_audit_logs a
  WHERE a.action = 'org.mcp_token.create' AND a.status = 'succeeded' AND a.actor_type = 'human' AND a.actor_id = ?1
    AND a.org_id IN (SELECT org_id FROM studio_org_members WHERE user_id = ?1)`;

/** For the batch that records a token's maker: a suspension that came while it was made did not see it. */
export const suspendNewTokenStatement = (db: D1Like, tokenId: string, makerId: string): D1Statement =>
  db
    .prepare(
      `INSERT OR IGNORE INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by, address_digest, person)
       SELECT 'token', ?1, '', suspended_at, suspended_by, NULL, id FROM studio_suspensions WHERE kind = 'person' AND id = ?2`,
    )
    .bind(tokenId, makerId);

export interface SuspensionTarget {
  kind: SuspendedKind;
  id: string;
  /** A person's address, for the digest that keeps a new account with it out. */
  email?: string;
}

export async function suspendStatements(
  env: StudioApiEnv,
  target: SuspensionTarget,
  by: { operatorId: string; reason: string; at: string },
): Promise<D1Statement[]> {
  const db = env.STUDIO_DB;
  const digest = target.email ? await addressDigest(env, target.email) : null;
  const first = db
    .prepare(
      `INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by, address_digest, person) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)
       ON CONFLICT(kind, id) DO UPDATE SET reason = ?3, suspended_at = ?4, suspended_by = ?5,
         address_digest = COALESCE(?6, address_digest)`,
    )
    .bind(target.kind, target.id, by.reason, by.at, by.operatorId, digest);
  if (target.kind === "organization") return [first];
  return [
    first,
    db
      .prepare(
        `INSERT OR IGNORE INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by, address_digest, person)
         SELECT 'token', t.id, '', ?2, ?3, NULL, ?1 FROM studio_mcp_tokens t WHERE t.revoked_at IS NULL AND t.id IN (${TOKENS_MADE_BY})`,
      )
      .bind(target.id, by.at, by.operatorId),
  ];
}

export const undoStatements = (db: D1Like, target: SuspensionTarget): D1Statement[] => [
  db.prepare("DELETE FROM studio_suspensions WHERE kind = ? AND id = ?").bind(target.kind, target.id),
  ...(target.kind === "person" ? [db.prepare("DELETE FROM studio_suspensions WHERE kind = 'token' AND person = ?").bind(target.id)] : []),
];

export interface SuspensionEffect {
  /** Live connections that were closed, and projects where that failed. */
  connections: { closed: number; failedProjects: number };
  /** Sandboxes that do not answer now, and those that could not be told. */
  sandboxes: { stopped: number; failed: number };
}

/** How many sandboxes are told at the same time. */
const AT_ONCE = 20;

/** Makes the sandboxes of these organizations look again whether they may answer. */
export async function refreshSandboxes(env: StudioApiEnv, orgIds: readonly string[]): Promise<SuspensionEffect["sandboxes"]> {
  const namespace = env.SANDBOX_DO as unknown as SandboxDoNamespace | undefined;
  const result = { stopped: 0, failed: 0 };
  if (!namespace || orgIds.length === 0) return result;
  // A sandbox that is being deployed has no row in studio_sandboxes yet.
  const { results } = await env.STUDIO_DB.prepare(
    `WITH orgs AS (SELECT value AS id FROM json_each(?1))
     SELECT project_id, sandbox_id FROM studio_sandboxes WHERE org_id IN (SELECT id FROM orgs) AND status NOT IN ('expired', 'destroyed')
     UNION SELECT d.project_id, d.sandbox_id FROM sandbox_deploys d JOIN projects p ON p.project_id = d.project_id
       WHERE p.org_id IN (SELECT id FROM orgs) AND d.status = 'running'
     UNION SELECT d.project_id, d.sandbox_id FROM sandbox_deploys d JOIN studio_project_purges g ON g.project_id = d.project_id
       WHERE g.org_id IN (SELECT id FROM orgs)`,
  )
    .bind(JSON.stringify(orgIds))
    .all<{ project_id: string; sandbox_id: string }>();
  const rows = results ?? [];
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    const told = await Promise.allSettled(
      rows.slice(i, i + AT_ONCE).map((row) => new DurableSandboxPlatform(namespace, row.project_id).refreshStopped(row.sandbox_id)),
    );
    for (const answer of told) {
      if (answer.status === "rejected") {
        result.failed += 1;
        console.error("a sandbox could not be told of a suspension:", answer.reason instanceof Error ? answer.reason.message : "unknown error");
      } else if (answer.value) result.stopped += 1;
    }
  }
  return result;
}

const orgsOf = async (db: D1Like, target: SuspensionTarget): Promise<string[]> =>
  target.kind === "organization"
    ? [target.id]
    : ((await db.prepare("SELECT org_id FROM studio_org_members WHERE user_id = ?").bind(target.id).all<{ org_id: string }>()).results ?? []).map(
        (row) => row.org_id,
      );

/** After the row is written or deleted: closes what is open (new ones are refused by the row) and tells the sandboxes. */
export async function applySuspension(env: StudioApiEnv, target: SuspensionTarget, suspended: boolean): Promise<SuspensionEffect> {
  const db = env.STUDIO_DB;
  const orgIds = await orgsOf(db, target);
  let connections = { closed: 0, failedProjects: 0 };
  if (suspended) {
    const projects = await db
      .prepare("SELECT project_id FROM projects WHERE org_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(orgIds))
      .all<{ project_id: string }>();
    const tokens = await db.prepare("SELECT id FROM studio_suspensions WHERE kind = 'token' AND person = ?").bind(target.id).all<{ id: string }>();
    connections = await closeProjectSockets(
      env,
      (projects.results ?? []).map((row) => row.project_id),
      target.kind === "organization" ? { all: true } : { userId: target.id, tokenIds: (tokens.results ?? []).map((row) => row.id) },
    );
  }
  return { connections, sandboxes: await refreshSandboxes(env, orgIds) };
}

/** The organizations a person is in, for the operator: which of them stop with the person, and which only they own. */
export async function organizationsOf(db: D1Like, personId: string) {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.name, m.role,
         (SELECT COUNT(*) FROM studio_org_members x WHERE x.org_id = o.id AND x.user_id <> m.user_id) AS others,
         (SELECT COUNT(*) FROM studio_org_members x WHERE x.org_id = o.id AND x.user_id <> m.user_id AND x.role = 'owner') AS other_owners,
         ${orgStoppedSql("o.id")} AS stopped, ${orgSuspendedSql("o.id")} AS suspended
       FROM studio_org_members m JOIN studio_orgs o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY o.created_at`,
    )
    .bind(personId)
    .all<{ id: string; name: string; role: string; others: number; other_owners: number; stopped: number; suspended: number }>();
  return (results ?? []).map((o) => ({
    id: o.id,
    name: o.name,
    role: o.role,
    otherMembers: Number(o.others),
    onlyOwner: o.role === "owner" && Number(o.other_owners) === 0,
    stopped: Number(o.stopped) === 1,
    suspended: Number(o.suspended) === 1,
  }));
}
