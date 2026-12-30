// Story 16.8: deleting an organization completely.
//
//  1. One D1 batch (a transaction) ends every access to it and deletes what stored-data.ts lists under "now". Its first
//     statement writes the tombstone (studio_deletions) only while the caller is still an owner, nobody suspended the
//     organization and no deploy or rollback of its projects runs; every other statement asks for that tombstone. A deploy
//     takes its place with one insert, so it is either there before this batch, which then changes nothing, or it is refused.
//  2. Its live connections are closed and its sandboxes stop answering.
//  3. Cloudflare is told that Studio's sign-ins there ended. It is asked once: one that does not confirm it does not hold the
//     deletion up, and the answer says so.
//  4. The contents of each project are purged (project-purge.ts). Until that is over its marker stays in
//     studio_project_purges, and the answer is a 202 that says what is left. The person who deleted the organization goes on
//     with the same request (its id is never used again), and so can an operator (finishOpenDeletions).
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { studioAuditLogStatements } from "./auth.ts";
import type { StudioCaller, StudioOrgRole } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { deployRunningSince, noDeployRunning, purgeDeletedProjects, retryPendingProjectPurges } from "./project-purge.ts";
import type { PurgeProjectStateOptions } from "./project-purge.ts";
import { endSignInAtCloudflare, toTheEnd } from "./security/cloudflare-sign-in.ts";
import { closeProjectSockets } from "./socket-access.ts";
import { STORED_TABLES, jsonWithoutAddress } from "./stored-data.ts";
import { orgSuspendedSql, personSuspendedSql } from "./suspension-sql.ts";
import { accountSuspended, organizationSuspended, refreshSandboxes } from "./suspensions.ts";

type PurgeOptions = Omit<PurgeProjectStateOptions, "claimedByOrgId">;

/** What one request purges. A project takes some 40 reads and writes, and a Worker may do 1,000 of them on the free plan. */
export interface DeletionBudget {
  projects: number;
  ms: number;
}
const BUDGET: DeletionBudget = { projects: 20, ms: 20_000 };

const APPS_NOTE = "Apps in your own Cloudflare account keep running and are not deleted. Delete them there if you don't want them any more.";

const NOT_CONFIRMED_NOTE =
  "Cloudflare did not confirm that Studio's access there has ended. Open Manage OAuth authorizations in your Cloudflare profile and revoke Studio.";

const quoted = (name: string) => `"${name}"`;

/** Binds of every statement below: ?1 the organization, ?2 the person, ?3 the time, which names this deletion. */
const OURS = "EXISTS (SELECT 1 FROM studio_deletions WHERE kind = 'organization' AND id = ?1 AND by_person = ?2 AND at = ?3)";

/** A row of deploy_tokens with which Studio may still have access at Cloudflare. */
const LIVE_SIGN_IN = "(auth_kind = 'oauth' AND ciphertext IS NOT NULL)";

function deleteOrganizationStatements(db: D1Like, orgId: string, person: string, at: string, nowMs: number): D1Statement[] {
  const now = Object.entries(STORED_TABLES).filter(([, stored]) => stored.orgDelete === "now" && stored.org);
  const { sandbox, environment } = deployRunningSince(nowMs);
  const ours = (sql: string) => db.prepare(`${sql} AND ${OURS}`).bind(orgId, person, at);
  const inLogs = (table: string, columns: string[]) =>
    ours(
      `UPDATE ${table} SET ${columns.map((column) => `${column} = ${jsonWithoutAddress(column)}`).join(", ")}
       WHERE org_id = ?1 AND (${columns.map((column) => `CASE WHEN json_valid(${column}) THEN json_type(${column}, '$.email') END IS NOT NULL`).join(" OR ")})`,
    );
  return [
    db
      .prepare(
        `INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) SELECT 'organization', ?1, ?3, ?2
         WHERE EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ?1 AND user_id = ?2 AND role = 'owner')
           AND EXISTS (SELECT 1 FROM studio_orgs WHERE id = ?1)
           AND NOT ${orgSuspendedSql("?1")} AND NOT ${personSuspendedSql("?2")}
           AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.org_id = ?1 AND NOT (${noDeployRunning("p.project_id", "?4", "?5")}))`,
      )
      .bind(orgId, person, at, sandbox, environment),
    // For the answer, read before they go.
    ours("SELECT COUNT(*) AS others FROM studio_org_members WHERE org_id = ?1 AND user_id IS NOT ?2"),
    ours("SELECT project_id AS project, env_name AS envName, account_name AS accountName FROM project_environments WHERE org_id = ?1"),
    ours("INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) SELECT 'project', project_id, ?3, ?2 FROM projects WHERE org_id = ?1"),
    db
      .prepare(
        `INSERT INTO studio_project_purges (project_id, org_id, requested_at) SELECT project_id, org_id, ?3 FROM projects WHERE org_id = ?1 AND ${OURS}
         ON CONFLICT(project_id) DO UPDATE SET org_id = excluded.org_id, requested_at = excluded.requested_at`,
      )
      .bind(orgId, person, at),
    // These two find their rows through another table, so they go before it.
    ours("DELETE FROM connected_project_groups WHERE project_id IN (SELECT id FROM connected_projects WHERE org_id = ?1)"),
    ours(
      `DELETE FROM studio_push_sends WHERE (project_id IN (SELECT project_id FROM projects WHERE org_id = ?1)
         OR subscription_id IN (SELECT id FROM studio_push_subscriptions WHERE org_id = ?1))`,
    ),
    ours("UPDATE deploy_tokens SET status = 'revoked' WHERE org_id = ?1"),
    ...now.map(([table, stored]) =>
      ours(`DELETE FROM ${quoted(table)} WHERE ${quoted(stored.org!)} = ?1${table === "deploy_tokens" ? ` AND NOT ${LIVE_SIGN_IN}` : ""}`),
    ),
    ours("DELETE FROM studio_limit_uses WHERE org = ?1 AND kind IN ('organization', 'project', 'sandbox')"),
    inLogs("studio_audit_logs", ["details_json", "metadata_json"]),
    inLogs("studio_audit_log", ["details_json"]),
    ours("DELETE FROM studio_orgs WHERE id = ?1"),
  ];
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const pendingOf = async (db: D1Like, orgId: string): Promise<string[]> =>
  (
    (await db.prepare("SELECT project_id FROM studio_project_purges WHERE org_id = ? ORDER BY attempts, project_id").bind(orgId).all<{ project_id: string }>())
      .results ?? []
  ).map((row) => row.project_id);

/** Ends the sign-ins of a deleted organization at Cloudflare, each once, and deletes them here whatever Cloudflare says. */
async function endSignIns(env: StudioApiEnv, orgId: string): Promise<{ notConfirmed: number; left: number }> {
  const db = env.STUDIO_DB;
  const { results } = await db.prepare(`SELECT token_ref FROM deploy_tokens WHERE org_id = ? AND ${LIVE_SIGN_IN}`).bind(orgId).all<{ token_ref: string }>();
  let notConfirmed = 0;
  let left = 0;
  const end = async (tokenRef: string) => {
    const ended = await endSignInAtCloudflare(env, tokenRef, orgId);
    await db.prepare("DELETE FROM deploy_tokens WHERE token_ref = ? AND org_id = ?").bind(tokenRef, orgId).run();
    if (ended && !ended.told) notConfirmed += 1;
  };
  for (const answer of await Promise.allSettled((results ?? []).map((row) => toTheEnd(end(row.token_ref))))) {
    if (answer.status === "fulfilled") continue;
    left += 1;
    console.error("a Cloudflare sign-in of a deleted organization not ended:", errorText(answer.reason));
  }
  return { notConfirmed, left };
}

/** Closes what is open, then purges projects of a deleted organization while the budget lasts. */
async function purgeOrganization(env: StudioApiEnv, orgId: string, options: PurgeOptions, budget: DeletionBudget) {
  const until = Date.now() + budget.ms;
  const projects = await pendingOf(env.STUDIO_DB, orgId);
  const purge = async () => {
    const { failed } = await refreshSandboxes(env, [orgId]);
    return { answering: failed, left: await purgeDeletedProjects(env, projects, orgId, options, { until, atMost: budget.projects }) };
  };
  // At the same time: a Cloudflare that is slow to answer keeps nothing else open.
  const [{ answering, left }, signIns] = await Promise.all([purge(), endSignIns(env, orgId)]);
  return { deleted: projects.filter((project) => !left.includes(project)), left, until, answering, signIns };
}

type Answer = { status: 200 | 202 | 401 | 403 | 404 | 409; body: Record<string, unknown> };
const refused = (status: 403 | 404 | 409, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });
const NOT_A_MEMBER = refused(403, "FORBIDDEN_ORG", "Caller is not a member of this organization");
const NOT_AN_OWNER = refused(403, "FORBIDDEN_ROLE", "Only an organization owner can delete an organization");

export interface OrganizationDeletion {
  env: StudioApiEnv;
  request: Request;
  caller: StudioCaller;
  orgId: string;
  options: PurgeOptions;
  budget?: DeletionBudget;
}

export async function deleteOrganization(deletion: OrganizationDeletion): Promise<Answer> {
  const { env, caller, orgId } = deletion;
  const db = env.STUDIO_DB;
  const roleNow = async () =>
    (
      await db
        .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
        .bind(orgId, caller.userId)
        .first<{ role: StudioOrgRole }>()
    )?.role;
  const role = await roleNow();
  if (role === undefined) {
    const theirs =
      caller.kind === "session" &&
      (await db.prepare("SELECT 1 AS n FROM studio_deletions WHERE kind = 'organization' AND id = ? AND by_person = ?").bind(orgId, caller.userId).first());
    return theirs ? finish(deletion) : NOT_A_MEMBER;
  }
  if (role !== "owner" || caller.kind !== "session") {
    await logged(deletion, "org.delete", "forbidden", { callerRole: role });
    return NOT_AN_OWNER;
  }

  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  let failure: unknown = null;
  const results = await db
    .batch([
      ...deleteOrganizationStatements(db, orgId, caller.userId, at, nowMs),
      ...(await studioAuditLogStatements(db, entryOf(deletion, "org.delete", "succeeded", { deletedOrgId: orgId }), {
        sql: OURS,
        binds: [orgId, caller.userId, at],
      })),
    ])
    .catch((error: unknown) => {
      failure = error;
      return null;
    });
  // Asked again, because the answer of a batch that went through can get lost.
  const done = await db
    .prepare("SELECT 1 AS n FROM studio_deletions WHERE kind = 'organization' AND id = ? AND by_person = ? AND at = ?")
    .bind(orgId, caller.userId, at)
    .first();
  if (!done) {
    if (failure) throw failure;
    const still = await roleNow();
    if (still === undefined) return NOT_A_MEMBER;
    if (still !== "owner") return NOT_AN_OWNER;
    const suspended = await db
      .prepare(`SELECT ${orgSuspendedSql("?1")} AS org, ${personSuspendedSql("?2")} AS person`)
      .bind(orgId, caller.userId)
      .first<{ org: number; person: number }>();
    if (suspended?.person) return { status: 401, body: { error: accountSuspended(env) } };
    if (suspended?.org) return { status: 401, body: { error: organizationSuspended(env) } };
    await logged(deletion, "org.delete", "forbidden", { code: "ORG_DEPLOY_RUNNING" });
    return refused(
      409,
      "ORG_DEPLOY_RUNNING",
      "A deploy or rollback of one of this organization's projects is running, so nothing was deleted. Wait until it has ended, then try again. One that was cut off stops counting after five minutes.",
    );
  }
  const others = results?.[1]?.results?.[0]?.others;
  return finish(deletion, {
    ...(others === undefined ? {} : { membersWithoutAccess: Number(others) }),
    ...(results ? { environmentsKept: results[2]?.results ?? [] } : {}),
  });
}

async function finish(deletion: OrganizationDeletion, more: Record<string, unknown> = {}): Promise<Answer> {
  const { env, orgId, options, budget = BUDGET } = deletion;
  let round: Awaited<ReturnType<typeof purgeOrganization>> | null = null;
  try {
    round = await purgeOrganization(env, orgId, options, budget);
    if (round.deleted.length > 0 || round.signIns.notConfirmed > 0)
      await logged(deletion, "org.delete.contents", "succeeded", {
        deletedProjects: round.deleted,
        pendingPurges: round.left,
        cloudflareNotConfirmed: round.signIns.notConfirmed,
      });
  } catch (error) {
    console.error("the contents of a deleted organization are not all removed:", errorText(error));
  }
  const notConfirmed = round?.signIns.notConfirmed ?? 0;
  const note = `${APPS_NOTE}${notConfirmed > 0 ? ` ${NOT_CONFIRMED_NOTE}` : ""}`;
  const body = {
    ok: true,
    ...more,
    ...(notConfirmed > 0 ? { cloudflareNotConfirmed: notConfirmed } : {}),
    deletedProjects: round?.deleted ?? [],
    ...(round ? { pendingPurges: round.left } : {}),
  };
  if (!round || round.left.length > 0 || round.signIns.left > 0) {
    const what =
      round && round.left.length > 0 ? `the contents of ${round.left.length === 1 ? "1 project" : `${round.left.length} projects`}` : "some of its contents";
    const previews = round?.answering
      ? ` ${round.answering === 1 ? "1 preview" : `${round.answering} previews`} could not be stopped and may still answer.`
      : "";
    const message = `Nobody can open the organization or its projects in Studio any more, but it is not completely deleted yet: ${what} must still be removed.${previews} Send this request again to finish. ${note}`;
    return { status: 202, body: { ...body, finished: false, orgId, message } };
  }
  // Studio has no scheduled handler: a few purges of others that failed are tried again here, fewest attempts first.
  if (Date.now() < round.until)
    await retryPendingProjectPurges(env, options, 3).catch((error: unknown) => console.error("retry of pending project purges failed:", errorText(error)));
  return { status: 200, body: { ...body, finished: true, deletedOrgId: orgId, message: `The organization is deleted. ${note}` } };
}

const entryOf = ({ caller, orgId, request }: OrganizationDeletion, action: string, status: "forbidden" | "succeeded", details: Record<string, unknown>) => ({
  orgId,
  actorType: caller.author.type,
  actorId: caller.author.id,
  action,
  status,
  targetRef: orgId,
  details,
  request,
});

async function logged(deletion: OrganizationDeletion, action: string, status: "forbidden" | "succeeded", details: Record<string, unknown>): Promise<void> {
  const db = deletion.env.STUDIO_DB;
  await db.batch(await studioAuditLogStatements(db, entryOf(deletion, action, status, details)));
}

/** Deleted organizations whose sign-ins at Cloudflare were not ended yet. */
const WITH_SIGN_INS = `SELECT DISTINCT org_id FROM deploy_tokens WHERE ${LIVE_SIGN_IN} AND org_id IN (SELECT id FROM studio_deletions WHERE kind = 'organization')`;

/** How many deleted projects still have contents, and deleted organizations a sign-in at Cloudflare. */
export async function openDeletions(db: D1Like): Promise<number> {
  const row = await db.prepare(`SELECT (SELECT COUNT(*) FROM studio_project_purges) + (SELECT COUNT(*) FROM (${WITH_SIGN_INS})) AS n`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** For an operator, and for a job that runs by itself: goes on with deletions that are not finished, whoever began them. */
export async function finishOpenDeletions(env: StudioApiEnv, options: PurgeOptions, budget: DeletionBudget = BUDGET): Promise<{ left: number }> {
  // First what the deletion itself may not have reached: nothing of a deleted organization answers anybody.
  const { results } = await env.STUDIO_DB.prepare(
    `SELECT g.project_id, g.org_id FROM studio_project_purges g JOIN studio_deletions d ON d.kind = 'organization' AND d.id = g.org_id
     WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.project_id = g.project_id) ORDER BY g.attempts LIMIT 200`,
  ).all<{ project_id: string; org_id: string }>();
  const open = results ?? [];
  await closeProjectSockets(
    env,
    open.map((row) => row.project_id),
    { all: true },
  );
  await refreshSandboxes(env, [...new Set(open.map((row) => row.org_id))]);
  const signedIn = await env.STUDIO_DB.prepare(`${WITH_SIGN_INS} LIMIT 20`).all<{ org_id: string }>();
  for (const { org_id } of signedIn.results ?? []) await endSignIns(env, org_id);
  await retryPendingProjectPurges(env, options, budget.projects, Date.now() + budget.ms);
  return { left: await openDeletions(env.STUDIO_DB) };
}
