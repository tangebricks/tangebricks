// Story 16.10: after Studio's database was put back to an earlier moment, everything somebody lost since then is back too: a
// revoked token, an ended session, a removed member, a suspension that is gone, a deleted organization. The database cannot
// say so itself. So the operator takes a list of who has access from the database as it is BEFORE the restore, and gives it
// back after it. Both happen while Studio is closed (closed.ts), so nothing changes in between. docs/bad-days.md has the order.
//
// Nothing here gives access to somebody who did not have it when the list was taken.
import { z } from "zod";
import { isPlatformOperator } from "@tangebricks/sdk";
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { deleteOrganizationStatements } from "./organization-deletion.ts";

const id = z.string().min(1).max(500);
const text = z.string().max(5000);

export const AccessListSchema = z.strictObject({
  version: z.literal(1),
  takenAt: text,
  /** Passwords changed from here on are in `passwords`. */
  since: text,
  /** Organization, person, role. */
  members: z.array(z.tuple([id, id, z.enum(["owner", "admin", "builder", "viewer"])])),
  /** The ids of the ways to sign in ("account"). */
  signIns: z.array(id),
  /** Id of a way to sign in, and the hash of its new password. */
  passwords: z.array(z.tuple([id, text])),
  suspensions: z.array(
    z.strictObject({
      kind: z.enum(["person", "organization", "token"]),
      id,
      reason: text,
      suspended_at: text,
      suspended_by: text,
      address_digest: text.nullable(),
      person: text.nullable(),
    }),
  ),
  deletions: z.array(
    z.strictObject({
      kind: z.enum(["person", "organization", "project"]),
      id,
      at: text,
      by_person: text.nullable(),
      cloudflare_not_confirmed: z.number().int().min(0),
    }),
  ),
  /** Cloudflare connections that Studio may use. */
  cloudflare: z.array(id),
  switches: z.array(z.strictObject({ name: z.enum(["sign_ups", "deploys"]), stopped_at: text, stopped_by: text })),
  /** Project, organization, and the id that tells it from another project of the same name. */
  projects: z.array(z.tuple([id, id, text.nullable()])),
  /** Project, environment, account, what is deployed (a fingerprint), and the names of the app's secrets. */
  environments: z.array(z.tuple([id, id, id, text, z.array(text)])),
});
export type AccessList = z.infer<typeof AccessListSchema>;

type Row = Record<string, any>;
const read = async (db: D1Like, sql: string): Promise<Row[]> => (await db.prepare(sql).all<Row>()).results ?? [];

const MEMBERS = "SELECT org_id, user_id, role FROM studio_org_members";
const SIGN_INS = `SELECT "id" AS id FROM "account"`;
const CLOUDFLARE = "SELECT token_ref FROM deploy_tokens WHERE status <> 'revoked'";
const PROJECTS = "SELECT project_id, org_id, unique_id FROM projects";
const ENVIRONMENTS = `SELECT project_id, env_name, account_id,
    COALESCE(deployed_rev, '') || ' ' || COALESCE(build_hash, '') || ' ' || COALESCE(code_hash, '') || ' ' || updated_at AS deployed,
    CASE WHEN json_valid(deployed_state_json) THEN (SELECT json_group_array(key) FROM json_each(deployed_state_json, '$.secretHashes')) ELSE '[]' END AS secrets
  FROM project_environments`;

export async function takeAccessList(db: D1Like, since: string): Promise<AccessList> {
  const takenAt = new Date().toISOString();
  const changedSince = (at: unknown) => !(new Date(at as string).getTime() < Date.parse(since)); // a date that cannot be read counts
  const list = {
    version: 1,
    takenAt,
    since,
    members: (await read(db, MEMBERS)).map((m) => [m.org_id, m.user_id, m.role]),
    signIns: (await read(db, SIGN_INS)).map((a) => a.id),
    passwords: (await read(db, `SELECT "id" AS id, "password" AS password, "updatedAt" AS at FROM "account" WHERE "password" IS NOT NULL`))
      .filter((a) => changedSince(a.at))
      .map((a) => [a.id, a.password]),
    suspensions: await read(db, "SELECT kind, id, reason, suspended_at, suspended_by, address_digest, person FROM studio_suspensions"),
    deletions: await read(db, "SELECT kind, id, at, by_person, cloudflare_not_confirmed FROM studio_deletions"),
    cloudflare: (await read(db, CLOUDFLARE)).map((t) => t.token_ref),
    switches: await read(db, "SELECT name, stopped_at, stopped_by FROM studio_switches"),
    projects: (await read(db, PROJECTS)).map((p) => [p.project_id, p.org_id, p.unique_id]),
    environments: (await read(db, ENVIRONMENTS)).map((e) => [e.project_id, e.env_name, e.account_id, e.deployed, JSON.parse(e.secrets)]),
  };
  // A list that could not be given back later is found out now.
  return AccessListSchema.parse(list);
}

/**
 * Nobody is signed in any more, no agent token works, and nothing that was offered or allowed earlier can still be used: an
 * invitation, an approval, a code, a sign-in elsewhere that has begun. People sign in again; tokens are made again.
 */
export const endAllAccessStatements = (db: D1Like, now: string): D1Statement[] => [
  db.prepare(`DELETE FROM "session"`),
  db.prepare("UPDATE studio_mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL").bind(now),
  db.prepare("UPDATE studio_org_invites SET status = 'cancelled', responded_at = ? WHERE status = 'pending'").bind(now),
  db.prepare("UPDATE studio_approval_requests SET expires_at = ?1 WHERE expires_at > ?1").bind(now),
  // Back on the waiting list: an operator can invite them again from there.
  db.prepare("UPDATE studio_sign_up_list SET state = 'waiting' WHERE state = 'invited'"),
  db.prepare("DELETE FROM studio_sign_up_codes"),
  db.prepare(`DELETE FROM "verification"`),
  db.prepare("DELETE FROM studio_oauth_states"),
  db.prepare("UPDATE cloudflare_sign_ins SET expires_at = ?1 WHERE expires_at > ?1").bind(now),
  // A browser asks for them again at its next sign-in.
  db.prepare("DELETE FROM studio_push_subscriptions"),
];

/** Rows of one statement: a value in D1 holds at most 2 MB. */
const ROWS_PER_STATEMENT = 1_000;
const inParts = <T>(rows: T[], make: (json: string) => D1Statement[]): D1Statement[] => {
  const statements: D1Statement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) statements.push(...make(JSON.stringify(rows.slice(i, i + ROWS_PER_STATEMENT))));
  return statements;
};
const LISTED = "SELECT value FROM json_each(?1)";
const part = (n: number) => `json_extract(j.value, '$[${n}]')`;
const fields = (names: string[]) => names.map((name) => `json_extract(value, '$.${name}')`).join(", ");
const SUSPENSION = ["kind", "id", "reason", "suspended_at", "suspended_by", "address_digest", "person"];
const DELETION = ["kind", "id", "at", "by_person", "cloudflare_not_confirmed"];

export interface Differences {
  membersRemoved: number;
  rolesChanged: number;
  signInsRemoved: number;
  passwordsPutBack: number;
  cloudflareDisconnected: number;
  suspendedAgain: number;
  organizationsDeleted: string[];
  projectsDeleted: string[];
  /** The app runs something that Studio has no record of now. The next deploy uploads all of it again. */
  deployedSince: Array<{ project: string; environment: string }>;
  /** For the operator to look at: nothing was done about these. */
  look: {
    /** Deleted accounts that are back. Nobody can sign in to them, but their name and address are there again. */
    peopleDeletedSince: string[];
    /** Suspended in the restored database, but not when the list was taken. */
    suspendedOnlyInRestored: Array<{ kind: string; id: string }>;
    /** They joined since and are out again. */
    membersToInviteAgain: Array<{ organization: string; person: string }>;
    organizationsWithoutOwner: string[];
    /** Their contents are still there, until somebody makes a project of that name. */
    projectsMadeSince: Array<{ project: string; organization: string; uniqueId: string | null }>;
    /** The name was free and was used again since: the contents belong to the later project. */
    projectNamesUsedAgain: string[];
  };
}

/** What separates the restored database from the list, and the statements that take back what must not have come back. */
export async function compareWithList(
  env: StudioApiEnv,
  list: AccessList,
  now: string,
): Promise<{ found: Differences; doubtful: boolean; statements: D1Statement[] }> {
  const db = env.STUDIO_DB;
  const key = (...parts: unknown[]) => JSON.stringify(parts);
  const ids = async (sql: string) => new Set((await read(db, sql)).map((row) => String(Object.values(row)[0])));

  const members = await read(db, MEMBERS);
  const orgs = await ids("SELECT id FROM studio_orgs");
  const roles = new Map(list.members.map(([org, person, role]) => [key(org, person), role]));
  const membersHere = new Set(members.map((m) => key(m.org_id, m.user_id)));
  // Studio drops an unused personal organization when its person joins another: nobody else was ever in it, so it may be back.
  const personal = (org: string, person: string) => org === `org_personal_${person}` || org.startsWith(`org_personal_${person}_`);
  const removed = members.filter((m) => !roles.has(key(m.org_id, m.user_id)) && !personal(m.org_id, m.user_id)).map((m) => [m.org_id, m.user_id]);
  const changed = members.flatMap((m) => {
    const role = roles.get(key(m.org_id, m.user_id));
    return role && role !== m.role ? [[m.org_id, m.user_id, role]] : [];
  });
  const owned = new Set([
    ...list.members.filter(([org, person, role]) => role === "owner" && membersHere.has(key(org, person))).map(([org]) => org),
    ...members.filter((m) => personal(m.org_id, m.user_id)).map((m) => m.org_id as string),
  ]);

  const signIns = await ids(SIGN_INS);
  const listedSignIns = new Set(list.signIns);
  const signInsRemoved = [...signIns].filter((a) => !listedSignIns.has(a));
  const passwords = list.passwords.filter(([a]) => signIns.has(a));
  const listedCloudflare = new Set(list.cloudflare);
  const disconnected = [...(await ids(CLOUDFLARE))].filter((t) => !listedCloudflare.has(t));

  const suspensions = await read(db, "SELECT kind, id FROM studio_suspensions");
  // PX_PLATFORM_OPERATORS decides about operators, as in the suspension routes.
  const toSuspend = list.suspensions.filter((s) => !(s.kind === "person" && isPlatformOperator(env, s.id)));
  const suspendedNow = new Set(suspensions.map((s) => key(s.kind, s.id)));
  const suspendedThen = new Set(list.suspensions.map((s) => key(s.kind, s.id)));

  const deletedOf = (kind: string) => new Set(list.deletions.filter((d) => d.kind === kind).map((d) => d.id));
  const deletedOrgs = deletedOf("organization");
  const deletedProjects = deletedOf("project");
  const people = await ids(`SELECT "id" FROM "user"`);
  const deletedPeople = [...deletedOf("person")].filter((p) => people.has(p));

  const projects = await read(db, PROJECTS);
  const projectsHere = new Set(projects.map((p) => p.project_id as string));
  const listedProjects = new Map(list.projects.map(([project, , uniqueId]) => [project, uniqueId]));
  const usedAgain = projects.filter((p) => listedProjects.has(p.project_id) && listedProjects.get(p.project_id) !== p.unique_id);
  const goneProjects = projects
    .filter((p) => deletedProjects.has(p.project_id) && !listedProjects.has(p.project_id) && !deletedOrgs.has(p.org_id))
    .map((p) => p.project_id as string);

  const deployed = new Map((await read(db, ENVIRONMENTS)).map((e) => [key(e.project_id, e.env_name, e.account_id), e]));
  const deployedSince = list.environments.flatMap(([project, environment, account, what, secrets]) => {
    const row = deployed.get(key(project, environment, account));
    return row && row.deployed !== what
      ? [{ project, environment, account, secrets: [...new Set([...(JSON.parse(row.secrets) as string[]), ...secrets])] }]
      : [];
  });

  const statements = [
    ...inParts(removed, (json) => [
      db
        .prepare(
          `DELETE FROM studio_org_members WHERE EXISTS (SELECT 1 FROM json_each(?1) AS j WHERE ${part(0)} = studio_org_members.org_id AND ${part(1)} = studio_org_members.user_id)`,
        )
        .bind(json),
    ]),
    ...inParts(changed, (json) => [
      db
        .prepare(
          `UPDATE studio_org_members SET role = ${part(2)} FROM json_each(?1) AS j WHERE studio_org_members.org_id = ${part(0)} AND studio_org_members.user_id = ${part(1)}`,
        )
        .bind(json),
    ]),
    ...inParts(signInsRemoved, (json) => [db.prepare(`DELETE FROM "account" WHERE "id" IN (${LISTED})`).bind(json)]),
    ...inParts(passwords, (json) => [
      db.prepare(`UPDATE "account" SET "password" = ${part(1)} FROM json_each(?1) AS j WHERE "account"."id" = ${part(0)}`).bind(json),
    ]),
    ...inParts(disconnected, (json) => [
      db
        .prepare(
          `UPDATE deploy_tokens SET status = 'revoked', ciphertext = NULL, iv = NULL, wrapped_dek = NULL, dek_iv = NULL, revoked_at = ?2 WHERE token_ref IN (${LISTED})`,
        )
        .bind(json, now),
    ]),
    ...inParts(toSuspend, (json) => [
      db.prepare(`INSERT OR REPLACE INTO studio_suspensions (${SUSPENSION.join(", ")}) SELECT ${fields(SUSPENSION)} FROM json_each(?1)`).bind(json),
    ]),
    ...inParts(list.switches, (json) => [
      db
        .prepare(
          `INSERT OR IGNORE INTO studio_switches (name, stopped_at, stopped_by) SELECT ${fields(["name", "stopped_at", "stopped_by"])} FROM json_each(?1)`,
        )
        .bind(json),
    ]),
    // From here on a new row of something deleted is refused again (stored-data.ts), a session of a deleted person too.
    ...inParts(list.deletions, (json) => [
      db.prepare(`INSERT OR IGNORE INTO studio_deletions (${DELETION.join(", ")}) SELECT ${fields(DELETION)} FROM json_each(?1)`).bind(json),
    ]),
    ...inParts(deletedPeople, (json) => [db.prepare(`DELETE FROM "account" WHERE "userId" IN (${LISTED})`).bind(json)]),
    // Their contents go with POST /api/admin/deletions/finish.
    ...inParts(goneProjects, (json) => [
      db
        .prepare(
          `INSERT INTO studio_project_purges (project_id, org_id, requested_at) SELECT project_id, org_id, ?2 FROM projects WHERE project_id IN (${LISTED})
           ON CONFLICT(project_id) DO UPDATE SET org_id = excluded.org_id, requested_at = excluded.requested_at`,
        )
        .bind(json, now),
      db.prepare(`DELETE FROM projects WHERE project_id IN (${LISTED})`).bind(json),
    ]),
    // The mark of a deploy that was not recorded: the next one trusts nothing it knows of the app (deploy/environment-claim.ts).
    ...inParts(
      deployedSince.map((d) => [d.project, d.environment, d.account, d.secrets]),
      (json) => [
        db
          .prepare(
            `INSERT INTO environment_deploy_claims (project_id, env_name, account_id, org_id, deploy_id, lease_until, changed_since, secret_names_json)
             SELECT e.project_id, e.env_name, e.account_id, e.org_id, 'restored', NULL, ?2, ${part(3)}
               FROM json_each(?1) AS j JOIN project_environments e ON e.project_id = ${part(0)} AND e.env_name = ${part(1)} AND e.account_id = ${part(2)}
             WHERE true
             ON CONFLICT(project_id, env_name, account_id) DO UPDATE SET deploy_id = 'restored', lease_until = NULL,
               changed_since = COALESCE(changed_since, excluded.changed_since),
               secret_names_json = (SELECT json_group_array(value) FROM (
                 SELECT value FROM json_each(environment_deploy_claims.secret_names_json) UNION SELECT value FROM json_each(excluded.secret_names_json)))`,
          )
          .bind(json, now),
      ],
    ),
  ];

  return {
    // A list from a database that had lost its members or sign-ins would put everybody out.
    doubtful: removed.length * 2 > members.filter((m) => !personal(m.org_id, m.user_id)).length || signInsRemoved.length * 2 > signIns.size,
    statements,
    found: {
      membersRemoved: removed.length,
      rolesChanged: changed.length,
      signInsRemoved: signInsRemoved.length,
      passwordsPutBack: passwords.length,
      cloudflareDisconnected: disconnected.length,
      suspendedAgain: toSuspend.filter((s) => !suspendedNow.has(key(s.kind, s.id))).length,
      organizationsDeleted: [...deletedOrgs].filter((org) => orgs.has(org)),
      projectsDeleted: goneProjects,
      deployedSince: deployedSince.map(({ project, environment }) => ({ project, environment })),
      look: {
        peopleDeletedSince: deletedPeople,
        suspendedOnlyInRestored: suspensions
          .filter((s) => s.kind !== "token" && !suspendedThen.has(key(s.kind, s.id)))
          .map((s) => ({ kind: s.kind as string, id: s.id as string })),
        membersToInviteAgain: list.members
          .filter(([org, person]) => orgs.has(org) && !membersHere.has(key(org, person)))
          .map(([organization, person]) => ({ organization, person })),
        organizationsWithoutOwner: [...orgs].filter((org) => !deletedOrgs.has(org) && !owned.has(org)),
        projectsMadeSince: list.projects
          .filter(([project]) => !projectsHere.has(project))
          .map(([project, organization, uniqueId]) => ({ project, organization, uniqueId })),
        projectNamesUsedAgain: usedAgain.map((p) => p.project_id as string),
      },
    },
  };
}

/** The deletion of an organization once more, as of the time and by the person of the first one (organization-deletion.ts). */
export async function deleteOrganizationAgain(db: D1Like, list: AccessList, orgId: string): Promise<void> {
  const first = list.deletions.find((d) => d.kind === "organization" && d.id === orgId)!;
  const person = first.by_person ?? "";
  // Without its first statement, which asks whether that person may delete it: they could, then.
  const [, ...rest] = deleteOrganizationStatements(db, orgId, person, first.at, Date.now());
  await db.batch([
    db
      .prepare("INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person, cloudflare_not_confirmed) VALUES ('organization', ?, ?, ?, ?)")
      .bind(orgId, first.at, person, first.cloudflare_not_confirmed),
    ...rest,
  ]);
}
