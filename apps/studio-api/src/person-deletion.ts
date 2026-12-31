// Story 16.8: a person deletes their own account.
//
//  1. They prove that it is them: with their password, or, when they have none, with a sign-in of the last ten minutes.
//  2. One D1 batch (a transaction) does everything that is in the database. Its first statement writes the person's tombstone
//     (studio_deletions) only while nothing speaks against it: no organization would be left without an owner, nothing is
//     suspended, no deploy runs in an organization that goes too. Every other statement asks for that tombstone. So a member,
//     an owner or a deploy that changes at the same moment is either there before it, or meets the tombstone.
//     Organizations they are alone in go with all they hold (organization-deletion.ts). In the others the person is taken out
//     as a removed member is; what the organization needs to work stays. stored-data.ts says it for each table.
//     Their row, address, name and ways to sign in go in the same batch: there is no half-deleted account.
//  3. What is outside the database follows: live connections, Cloudflare, the contents of projects. Each has a row until it is
//     done. Nobody can sign in as this person to go on with it, so an operator does, or the daily clean-up (finishOpenDeletions).
import { effectiveRateLimit, hitRateLimit, rateLimitStorageKey } from "@tangebricks/sdk";
import type { D1Like, D1Statement, RateLimitRule } from "@tangebricks/sdk";
import { createStudioBetterAuth, normalizeStudioAuthHeaders } from "./auth.ts";
import type { StudioCaller } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import {
  APPS_NOTE,
  BUDGET,
  LIVE_SIGN_IN,
  NOT_CONFIRMED_NOTE,
  addressesOutOf,
  deleteOrganizationsStatements,
  endSignIns,
  errorText,
  purgeOrganization,
} from "./organization-deletion.ts";
import type { DeletionBudget, PurgeOptions } from "./organization-deletion.ts";
import { finishPeople, openPartsOf } from "./person-leftovers.ts";
import { deployRunningSince, noDeployRunning } from "./project-purge.ts";
import { LOGS_WITH_ADDRESSES, jsonText, loggedAccount, loggedEmail } from "./stored-data.ts";
import { closeProjectSockets } from "./socket-access.ts";
import { accountSuspended, addressDigest, organizationsOf, refreshSandboxes } from "./suspensions.ts";
import { orgSuspendedSql, personSuspendedSql } from "./suspension-sql.ts";
import { COUNTED_AFTER_DELETION } from "./usage-limits.ts";

const PROOF_RATE_LIMIT = { bucket: "delete-account", limit: 10, windowSeconds: 3600, key: "user" } satisfies RateLimitRule;
/** Without a password: how old the sign-in may be that stands for it. */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

type Person = Extract<StudioCaller, { kind: "session" }>;
type Answer = { status: 200 | 202 | 400 | 401 | 403 | 409 | 429; body: Record<string, unknown> };
const refused = (status: 400 | 401 | 403 | 409 | 429, code: string, message: string, more: Record<string, unknown> = {}): Answer => ({
  status,
  body: { error: { code, message, ...more } },
});

export interface PersonDeletion {
  env: StudioApiEnv;
  request: Request;
  caller: Person;
  password: string | null;
  /** The organizations the person was told would go too: when another one would, nothing is deleted. Null: they were told of none by name. */
  organizations?: string[] | null;
  options: PurgeOptions;
  budget?: DeletionBudget;
}

/** Null when it is them. */
async function refusedProof({ env, request, caller, password }: PersonDeletion): Promise<Answer | null> {
  const db = env.STUDIO_DB;
  const { limit, windowSeconds } = effectiveRateLimit(PROOF_RATE_LIMIT, env.PX_RATE_LIMITS);
  const tries = await hitRateLimit(db, await rateLimitStorageKey(PROOF_RATE_LIMIT.bucket, caller.userId), limit, windowSeconds);
  if (!tries.allowed) return refused(429, "RATE_LIMITED", "You tried this many times. Wait an hour, then try again.");
  const row = await db
    .prepare(
      `SELECT s."createdAt" AS signed_in, EXISTS (SELECT 1 FROM "account" a WHERE a."userId" = s."userId" AND a."password" IS NOT NULL) AS has_password
       FROM "session" s WHERE s."id" = ? AND s."userId" = ?`,
    )
    .bind(caller.sessionId, caller.userId)
    .first<{ signed_in: string; has_password: number }>();
  if (Number(row?.has_password) === 1) {
    if (!password) return refused(400, "ACCOUNT_PASSWORD_NEEDED", "Give your password to delete your account.");
    const { headers } = normalizeStudioAuthHeaders(request.headers);
    const right = await createStudioBetterAuth(env, request.url)
      .api.verifyPassword({ body: { password }, headers })
      .then(
        ({ status }) => status,
        (error: unknown) => {
          if ((error as { statusCode?: number } | null)?.statusCode === 400) return false;
          throw error;
        },
      );
    return right ? null : refused(403, "ACCOUNT_PASSWORD_WRONG", "That password is wrong. Nothing was deleted.");
  }
  const age = Date.now() - Date.parse(String(row?.signed_in));
  return age >= 0 && age < FRESH_SIGN_IN_MS
    ? null
    : refused(403, "ACCOUNT_SIGN_IN_AGAIN", "Sign out and in again, then delete your account within ten minutes. Nothing was deleted.");
}

// Binds of every statement below: ?1 the person, ?2 the time, which names this deletion.
const GONE = "EXISTS (SELECT 1 FROM studio_deletions WHERE kind = 'person' AND id = ?1 AND at = ?2)";
const ADDRESS = `(SELECT lower("email") FROM "user" WHERE "id" = ?1)`;
const OTHERS = "SELECT 1 FROM studio_org_members x WHERE x.org_id = m.org_id AND x.user_id <> ?1";
/** Organizations `m` they are alone in: they go too. */
const ALONE_IN = `SELECT m.org_id FROM studio_org_members m WHERE m.user_id = ?1 AND NOT EXISTS (${OTHERS})`;
/** Organizations with others in them that would have no owner. */
const ONLY_OWNER_OF = `SELECT m.org_id FROM studio_org_members m WHERE m.user_id = ?1 AND m.role = 'owner' AND EXISTS (${OTHERS}) AND NOT EXISTS (${OTHERS} AND x.role = 'owner')`;
const deployRunningIn = (org: string) => `EXISTS (SELECT 1 FROM projects p WHERE p.org_id = ${org} AND NOT (${noDeployRunning("p.project_id", "?2", "?3")}))`;

/** Organizations they were in that go on. */
const LEFT = "(SELECT org_id FROM studio_person_closings WHERE person = ?1)";

/**
 * Where the person's address may be in a text of an organization: Cloudflare names an account after its owner's address. Only
 * rows of theirs, or of organizations they were in or connected an account for: nobody else's text is touched, whatever address somebody signs up with.
 */
const TEXTS_WITH_ADDRESSES = [
  {
    table: "project_environments",
    column: "account_name",
    theirs: `(org_id IN ${LEFT} OR token_ref IN (SELECT token_ref FROM deploy_tokens WHERE created_by = ?1))`,
  },
  { table: "deploy_tokens", column: "account_name", theirs: `(org_id IN ${LEFT} OR created_by = ?1)` },
  { table: "studio_orgs", column: "name", theirs: `id IN ${LEFT}` },
  { table: "studio_beta_cohort_partners", column: "org_name", theirs: `org_id IN ${LEFT}` },
  { table: "onboarding_funnel_events", column: "metadata_json", json: true, theirs: `(org_id IN ${LEFT} OR actor_id = ?1)` },
  { table: "studio_onboarding_events", column: "metadata_json", json: true, theirs: `(org_id IN ${LEFT} OR actor_id = ?1)` },
  {
    table: "studio_approval_requests",
    column: "summary_json",
    json: true,
    theirs: `(org_id IN ${LEFT} OR org_id IN (SELECT org_id FROM deploy_tokens WHERE created_by = ?1))`,
  },
];

/** Where the address is in `text`, as a whole: not as a part of a longer one. */
function addressIn(text: string) {
  const at = `instr(lower(${text}), ${ADDRESS})`;
  const rest = `substr(${text}, ${at} + length(${ADDRESS}))`;
  return {
    found: `(${at} > 0 AND (${at} = 1 OR substr(${text}, ${at} - 1, 1) NOT GLOB '[a-zA-Z0-9._%+''-]')
      AND ${rest} NOT GLOB '[a-zA-Z0-9]*' AND ${rest} NOT GLOB '[.-][a-zA-Z0-9]*')`,
    without: `(substr(${text}, 1, ${at} - 1) || '(deleted account)' || ${rest})`,
  };
}

function deletePersonStatements(db: D1Like, caller: Person, at: string, nowMs: number, countsAs: string, told: string[] | null): D1Statement[] {
  const { sandbox, environment } = deployRunningSince(nowMs);
  return [
    db
      .prepare(
        `INSERT INTO studio_deletions (kind, id, at, by_person) SELECT 'person', ?1, ?4, ?1
         WHERE EXISTS (SELECT 1 FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE s."id" = ?5 AND s."userId" = ?1)
           AND NOT ${personSuspendedSql("?1")}
           AND NOT EXISTS (${ONLY_OWNER_OF})
           AND NOT EXISTS (SELECT 1 FROM (${ALONE_IN}) a WHERE ${orgSuspendedSql("a.org_id")} OR ${deployRunningIn("a.org_id")})
           AND (?6 IS NULL OR NOT EXISTS (SELECT 1 FROM (${ALONE_IN}) a WHERE a.org_id NOT IN (SELECT value FROM json_each(?6))))`,
      )
      .bind(caller.userId, sandbox, environment, at, caller.sessionId, told === null ? null : JSON.stringify(told)),
    db
      .prepare(`INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) SELECT 'organization', a.org_id, ?2, ?1 FROM (${ALONE_IN}) a WHERE ${GONE}`)
      .bind(caller.userId, at),
    ...personGoesStatements(db, caller.userId, at, countsAs),
  ];
}

/**
 * Everything after the tombstones that a person wrote at `at`. Also for the operator who deletes somebody once more after the
 * database was put back to before the deletion (restore-access.ts).
 */
export function personGoesStatements(db: D1Like, person: string, at: string, countsAs: string): D1Statement[] {
  const gone = (sql: string) => db.prepare(`${sql} AND ${GONE}`).bind(person, at);
  const log = `org_id IN (SELECT org_id FROM studio_person_closings WHERE person = ?1 UNION SELECT id FROM studio_deletions WHERE by_person = ?1 AND at = ?2 AND kind = 'organization')`;
  return [
    // For the answer, read before they go: the organizations, and the Cloudflare accounts the person connected for the others.
    gone(
      `SELECT o.id, o.name, EXISTS (SELECT 1 FROM studio_deletions d WHERE d.kind = 'organization' AND d.id = o.id) AS goes
       FROM studio_org_members m JOIN studio_orgs o ON o.id = m.org_id WHERE m.user_id = ?1`,
    ),
    gone(
      `SELECT t.org_id AS orgId, t.account_name AS accountName FROM deploy_tokens t JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = ?1
       WHERE t.created_by = ?1 AND t.status = 'active' AND t.pending_at IS NULL AND t.org_id NOT IN (SELECT id FROM studio_deletions WHERE kind = 'organization' AND by_person = ?1 AND at = ?2)`,
    ),
    ...deleteOrganizationsStatements(db, person, at),

    // From here on only organizations that go on are left. The tokens are theirs and those they made for others, whose secret
    // they may know: the rule of a removed member (removeMember in auth.ts).
    gone(
      `INSERT INTO studio_person_closings (person, org_id, token_ids) SELECT ?1, m.org_id,
         (SELECT json_group_array(t.id) FROM studio_mcp_tokens t WHERE t.org_id = m.org_id AND t.revoked_at IS NULL AND (t.user_id = ?1 OR t.id IN (
            SELECT json_extract(a.details_json, '$.tokenId') FROM studio_audit_logs a
            WHERE a.org_id = m.org_id AND a.action = 'org.mcp_token.create' AND a.status = 'succeeded' AND a.actor_type = 'human' AND a.actor_id = ?1)))
       FROM studio_org_members m WHERE m.user_id = ?1`,
    ),
    gone(
      `INSERT INTO studio_audit_logs (id, ts, org_id, actor_type, actor_id, actor, action, status, target_ref, metadata_json, details_json, created_at)
       SELECT 'audit_' || lower(hex(randomblob(16))), ?2, o.org_id, 'human', ?1, 'user:' || ?1, o.action, 'succeeded', o.target, o.details, o.details, ?2
       FROM (SELECT org_id, 'org.member.remove' AS action, ?1 AS target, json_object('targetUserId', ?1, 'reason', 'account_deleted') AS details
               FROM studio_person_closings WHERE person = ?1
             UNION ALL SELECT id, 'org.delete', id, json_object('deletedOrgId', id, 'reason', 'account_deleted')
               FROM studio_deletions WHERE by_person = ?1 AND at = ?2 AND kind = 'organization') o WHERE 1`,
    ),
    gone(
      `INSERT INTO studio_audit_log (id, org_id, project_id, actor_type, actor_id, action, status, details_json, created_at)
       SELECT id, org_id, project_id, actor_type, actor_id, action, status, details_json, created_at FROM studio_audit_logs
       WHERE ${log} AND ts = ?2 AND actor_id = ?1 AND json_extract(details_json, '$.reason') = 'account_deleted'`,
    ),
    gone(
      `UPDATE studio_mcp_tokens SET revoked_at = ?2 WHERE user_id <> ?1 AND revoked_at IS NULL
         AND id IN (SELECT j.value FROM studio_person_closings c, json_each(c.token_ids) j WHERE c.person = ?1)`,
    ),
    gone("DELETE FROM studio_mcp_tokens WHERE user_id = ?1"),
    gone("DELETE FROM studio_push_sends WHERE subscription_id IN (SELECT id FROM studio_push_subscriptions WHERE user_id = ?1)"),
    gone("DELETE FROM studio_push_subscriptions WHERE user_id = ?1"),
    gone("DELETE FROM cloudflare_sign_ins WHERE user_id = ?1"),
    gone("DELETE FROM studio_oauth_states WHERE created_by = ?1"),
    // A connection to Cloudflare they did not finish: nobody else can. A sign-in's row stays until Cloudflare was told.
    gone(`DELETE FROM deploy_tokens WHERE created_by = ?1 AND pending_at IS NOT NULL AND NOT ${LIVE_SIGN_IN}`),
    gone("UPDATE deploy_tokens SET status = 'revoked' WHERE created_by = ?1 AND pending_at IS NOT NULL"),
    gone("DELETE FROM studio_org_members WHERE user_id = ?1"),

    // Their address, wherever it is, and last of all the person.
    gone(`DELETE FROM studio_org_invites WHERE (email = ${ADDRESS} OR responded_by = ?1)`),
    gone(`UPDATE studio_beta_cohort_partners SET owner_email = '' WHERE (owner_user_id = ?1 OR lower(owner_email) = ${ADDRESS})`),
    // Studio made the name of a personal organization from the person's.
    gone(
      `UPDATE studio_orgs SET name = 'Shared organization', slug = 'org-' || lower(hex(randomblob(6)))
       WHERE (id = 'org_personal_' || ?1 OR id GLOB 'org_personal_' || ?1 || '_*') AND name GLOB '*''s Org'`,
    ),
    ...TEXTS_WITH_ADDRESSES.map(({ table, column, theirs, json }) => {
      const { found, without } = addressIn(json ? jsonText(column, "accountName") : column);
      return gone(`UPDATE ${table} SET ${column} = ${json ? `json_set(${column}, '$.accountName', ${without})` : without} WHERE ${theirs} AND ${found}`);
    }),
    ...Object.entries(LOGS_WITH_ADDRESSES).flatMap(([table, columns]) => [
      gone(addressesOutOf(table, columns, `${loggedEmail(columns[0])} = ${ADDRESS}`)),
      gone(
        addressesOutOf(
          table,
          columns,
          `${loggedAccount(columns[0])} AND (actor_id = ?1 OR org_id IN ${LEFT}) AND ${addressIn(jsonText(columns[0], "accountName")).found}`,
        ),
      ),
    ]),
    gone(`DELETE FROM studio_sign_up_list WHERE email = ${ADDRESS}`),
    db.prepare(`UPDATE studio_limit_uses SET person = ?3 WHERE person = ?1 AND kind IN ${COUNTED_AFTER_DELETION} AND ${GONE}`).bind(person, at, countsAs),
    gone(`DELETE FROM "verification" WHERE (instr("value", ?1) > 0 OR instr(lower("value"), '"' || ${ADDRESS} || '"') > 0)`),
    gone("DELETE FROM studio_terms_acceptances WHERE user_id = ?1"),
    gone(`DELETE FROM "session" WHERE "userId" = ?1`),
    gone(`DELETE FROM "account" WHERE "userId" = ?1`),
    gone(`DELETE FROM "user" WHERE "id" = ?1`),
  ];
}

/** Why the batch changed nothing. */
async function whyNot({ env, caller, organizations: told }: PersonDeletion, nowMs: number): Promise<Answer> {
  const db = env.STUDIO_DB;
  const { sandbox, environment } = deployRunningSince(nowMs);
  const row = await db
    .prepare(`SELECT EXISTS (SELECT 1 FROM "session" WHERE "id" = ?2 AND "userId" = ?1) AS signed_in, ${personSuspendedSql("?1")} AS suspended`)
    .bind(caller.userId, caller.sessionId)
    .first<{ signed_in: number; suspended: number }>();
  if (row?.suspended) return { status: 401, body: { error: accountSuspended(env) } };
  if (!row?.signed_in) return refused(401, "UNAUTHORIZED", "Invalid or expired session credentials");
  const orgs = await organizationsOf(db, caller.userId);
  const listed = (some: typeof orgs) => ({
    organizations: some.map(({ id, name, otherMembers, suspended }) => ({ id, name, otherMembers, ...(suspended ? { suspended } : {}) })),
  });
  const ownedAlone = orgs.filter((org) => org.onlyOwner && org.otherMembers > 0);
  if (ownedAlone.length > 0)
    return refused(
      409,
      "ACCOUNT_ONLY_OWNER",
      "You are the only owner of organizations that other people are in, so nothing was deleted. In each of them, make somebody else an owner, or delete the organization. Then try again.",
      listed(ownedAlone),
    );
  const suspended = orgs.filter((org) => org.otherMembers === 0 && org.suspended);
  if (suspended.length > 0)
    return refused(
      409,
      "ACCOUNT_ORGANIZATION_SUSPENDED",
      "An organization that would be deleted with your account is suspended by the people who run this Studio, so nothing was deleted. Ask them about it.",
      listed(suspended),
    );
  const { results } = await db
    .prepare(`SELECT a.org_id AS id FROM (${ALONE_IN}) a WHERE ${deployRunningIn("a.org_id")}`)
    .bind(caller.userId, sandbox, environment)
    .all<{ id: string }>();
  const busy = new Set((results ?? []).map((org) => org.id));
  if (busy.size > 0)
    return refused(
      409,
      "ACCOUNT_DEPLOY_RUNNING",
      "A deploy or rollback is running in an organization that would be deleted with your account, so nothing was deleted. Wait until it has ended, then try again. One that was cut off stops counting after five minutes.",
      listed(orgs.filter((org) => busy.has(org.id))),
    );
  const notTold = orgs.filter((org) => org.otherMembers === 0 && told && !told.includes(org.id));
  if (notTold.length > 0)
    return refused(
      409,
      "ACCOUNT_ORGANIZATIONS_CHANGED",
      "You are the only member of more organizations now, and they would be deleted with your account, so nothing was deleted. Look at the list again.",
      listed(notTold),
    );
  return refused(409, "ACCOUNT_CHANGED", "Something about your account changed at the same moment, so nothing was deleted. Try again.");
}

export async function deletePerson(deletion: PersonDeletion): Promise<Answer> {
  const { env, caller } = deletion;
  const db = env.STUDIO_DB;
  const noProof = await refusedProof(deletion);
  if (noProof) return noProof;

  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  let failure: unknown = null;
  const results = await db
    .batch(deletePersonStatements(db, caller, at, nowMs, await addressDigest(env, caller.email, "used"), deletion.organizations ?? null))
    .catch((error: unknown) => {
      failure = error;
      return null;
    });
  // Asked again, because the answer of a batch that went through can get lost.
  const done = await db.prepare("SELECT 1 AS n FROM studio_deletions WHERE kind = 'person' AND id = ? AND at = ?").bind(caller.userId, at).first();
  if (!done) {
    if (failure) throw failure;
    return whyNot(deletion, nowMs);
  }
  const orgs = (results?.[2]?.results ?? []) as Array<{ id: string; name: string; goes: number }>;
  const named = (goes: number) => orgs.filter((org) => Number(org.goes) === goes).map(({ id, name }) => ({ id, name }));
  const kept = results
    ? {
        deletedOrganizations: named(1),
        leftOrganizations: named(0),
        cloudflareAccountsKept: results[3]?.results ?? [],
        environmentsKept: results[5]?.results ?? [],
      }
    : {};
  return finishPerson(deletion, at, kept);
}

/** Everything outside the database, within one budget for all organizations. What fails has its row and is done later. */
async function finishPerson({ env, caller, options, budget = BUDGET }: PersonDeletion, at: string, more: Record<string, unknown>): Promise<Answer> {
  const db = env.STUDIO_DB;
  const until = Date.now() + budget.ms;
  const { results } = await db
    .prepare("SELECT id FROM studio_deletions WHERE kind = 'organization' AND by_person = ? AND at = ?")
    .bind(caller.userId, at)
    .all<{ id: string }>();
  const orgs = (results ?? []).map((row) => row.id);

  const purge = async () => {
    if (orgs.length > 1) {
      // Access to all of them ends before the contents of the first are removed.
      const open = await db
        .prepare("SELECT project_id FROM studio_project_purges WHERE org_id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(orgs))
        .all<{ project_id: string }>();
      await closeProjectSockets(
        env,
        (open.results ?? []).map((row) => row.project_id),
        { all: true },
      );
      await refreshSandboxes(env, orgs);
    }
    const sum = { deleted: [] as string[], left: [] as string[], answering: 0 };
    for (const org of orgs) {
      const round = await purgeOrganization(env, org, options, { projects: budget.projects - sum.deleted.length - sum.left.length, ms: until - Date.now() });
      sum.deleted.push(...round.deleted);
      sum.left.push(...round.left);
      sum.answering += round.answering;
    }
    return sum;
  };
  const endAll = async () => {
    const sum = { notConfirmed: 0, left: 0 };
    for (const ended of await Promise.all(orgs.map((org) => endSignIns(env, org)))) {
      sum.notConfirmed += ended.notConfirmed;
      sum.left += ended.left;
    }
    return sum;
  };
  const [purged, ended, own] = await Promise.allSettled([purge(), endAll(), finishPeople(env, 1000, until, caller.userId)]);
  for (const part of [purged, ended, own]) if (part.status === "rejected") console.error("the deletion of an account is not finished:", errorText(part.reason));
  const contents = purged.status === "fulfilled" ? purged.value : null;
  const signIns = ended.status === "fulfilled" ? ended.value : null;
  const ownLeft = await openPartsOf(db, caller.userId).catch(() => 1);
  const notConfirmed = (signIns?.notConfirmed ?? 0) + (own.status === "fulfilled" ? own.value.notConfirmed : 0);
  const finished = contents?.left.length === 0 && signIns?.left === 0 && ownLeft === 0;
  const note = `${APPS_NOTE}${notConfirmed > 0 ? ` ${NOT_CONFIRMED_NOTE}` : ""}`;
  const message = finished
    ? `Your account is deleted. ${note}`
    : `Your account is deleted and nobody can use it any more. Some contents of what was deleted with it must still be removed from this Studio. You can't do that yourself any more and don't have to: the people who run this Studio finish it, or its daily clean-up does if they turned that on. ${note}`;
  return {
    status: finished ? 200 : 202,
    body: {
      ok: true,
      finished,
      ...more,
      deletedProjects: contents?.deleted ?? [],
      ...(contents ? { pendingPurges: contents.left, previewsMayAnswer: contents.answering } : {}),
      ...(notConfirmed > 0 ? { cloudflareNotConfirmed: notConfirmed } : {}),
      message,
    },
  };
}
