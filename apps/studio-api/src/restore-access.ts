// Story 16.10: after Studio's database was put back to an earlier moment, everything somebody lost since then is back too: a
// revoked token, an ended session, a removed member, a suspension that is gone, a deleted organization. The database cannot
// say so itself. So the operator takes a list of who has access from the database as it is BEFORE the restore, and gives it
// back after it. Both happen while Studio is closed (closed.ts), so nothing changes in between. docs/bad-days.md has the order.
//
// With a list as it was taken, nothing here gives access to somebody who did not have it then.
import { z } from "zod";
import { isPlatformOperator } from "@tangebricks/sdk";
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { deleteOrganizationsStatements } from "./organization-deletion.ts";
import { personGoesStatements } from "./person-deletion.ts";
import { deleteProjectRows } from "./project-purge.ts";
import { MADE_BEFORE_IDS } from "./project-signing.ts";
import { addressDigest } from "./suspensions.ts";

const id = z.string().min(1).max(500);
const text = z.string().max(5000);

export const AccessListSchema = z.strictObject({
  version: z.literal(1),
  takenAt: text,
  /** Passwords changed from here on are in `passwords`. */
  since: text,
  /** Organization, person, role. */
  members: z.array(z.tuple([id, id, z.enum(["owner", "admin", "builder", "viewer"])])),
  /** The id of each way to sign in ("account"), and when it was last changed. */
  signIns: z.array(z.tuple([id, text])),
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
const SIGN_INS = `SELECT "id" AS id, "userId" AS person, CAST("updatedAt" AS TEXT) AS changed, "password" IS NOT NULL AS has_password FROM "account"`;
const CLOUDFLARE = "SELECT token_ref, org_id, account_id FROM deploy_tokens WHERE status <> 'revoked'";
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
    signIns: (await read(db, SIGN_INS)).map((a) => [a.id, a.changed]),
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
  membersRemoved: Array<{ organization: string; person: string }>;
  rolesChanged: number;
  signInsRemoved: Array<{ person: string; id: string }>;
  passwordsPutBack: number;
  cloudflareDisconnected: Array<{ organization: string; account: string }>;
  suspendedAgain: number;
  organizationsDeleted: string[];
  /** Deleted accounts that were back. */
  peopleDeleted: string[];
  /** A project had been deleted and its name used again. The old one is taken out of the database; its contents were gone. */
  projectNamesUsedAgain: string[];
  projectsDeleted: string[];
  /** The app runs something that Studio has no record of now. The next deploy uploads all of it again. */
  deployedSince: Array<{ project: string; environment: string }>;
  /** For the operator to look at: nothing was done about these. */
  look: {
    /** Suspended in the restored database, but not when the list was taken. */
    suspendedOnlyInRestored: Array<{ kind: string; id: string }>;
    /** They joined since and are out again. */
    membersToInviteAgain: Array<{ organization: string; person: string }>;
    organizationsWithoutOwner: string[];
    /** They are not in the restored database at all. */
    organizationsMadeSince: string[];
    /** Their contents are still there, until somebody makes a project of that name. */
    projectsMadeSince: Array<{ project: string; organization: string; uniqueId: string | null }>;
  };
}

export interface Comparison {
  found: Differences;
  /** The list would take away more than half of something: it may come from the damaged database. */
  doubtful: boolean;
  removals: number;
  /** Passwords differ that the list has no new hash for: it was taken for a later moment than the one restored to. */
  tooShort: boolean;
  /** The projects under projectNamesUsedAgain, with the organization that has them now. */
  replaced: Array<{ project: string; organization: string }>;
  statements: D1Statement[];
}

/** What separates the restored database from the list, and the statements that take back what must not have come back. */
export async function compareWithList(env: StudioApiEnv, list: AccessList, now: string): Promise<Comparison> {
  const db = env.STUDIO_DB;
  const key = (...parts: unknown[]) => JSON.stringify(parts);
  const ids = async (sql: string) => new Set((await read(db, sql)).map((row) => String(Object.values(row)[0])));

  const members = await read(db, MEMBERS);
  const orgs = await ids("SELECT id FROM studio_orgs");
  const roles = new Map(list.members.map(([org, person, role]) => [key(org, person), role]));
  const membersHere = new Set(members.map((m) => key(m.org_id, m.user_id)));
  // Studio drops an unused personal organization when its person joins another, without a trace. One that the list knows
  // nothing of may be back; one that has members in it, or was deleted, is treated as any other.
  const orgsWithMembers = new Set(list.members.map(([org]) => org));
  const deletedOf = (kind: string) => new Set(list.deletions.filter((d) => d.kind === kind).map((d) => d.id));
  const deletedOrgs = deletedOf("organization");
  const personal = (org: string, person: string) =>
    (org === `org_personal_${person}` || org.startsWith(`org_personal_${person}_`)) && !orgsWithMembers.has(org) && !deletedOrgs.has(org);
  const removed = members.filter((m) => !roles.has(key(m.org_id, m.user_id)) && !personal(m.org_id, m.user_id)).map((m) => [m.org_id, m.user_id]);
  const changed = members.flatMap((m) => {
    const role = roles.get(key(m.org_id, m.user_id));
    return role && role !== m.role ? [[m.org_id, m.user_id, role]] : [];
  });
  const owned = new Set([
    ...list.members.filter(([org, person, role]) => role === "owner" && membersHere.has(key(org, person))).map(([org]) => org),
    ...members.filter((m) => personal(m.org_id, m.user_id)).map((m) => m.org_id as string),
  ]);

  const signInRows = await read(db, SIGN_INS);
  const signIns = new Set(signInRows.map((a) => a.id as string));
  const listedSignIns = new Map(list.signIns);
  const signInsRemoved = [...signIns].filter((a) => !listedSignIns.has(a));
  const passwords = list.passwords.filter(([a]) => signIns.has(a));
  const hasNewPassword = new Set(passwords.map(([a]) => a));
  const tooShort = signInRows.some(
    (a) => Number(a.has_password) === 1 && listedSignIns.has(a.id) && listedSignIns.get(a.id) !== a.changed && !hasNewPassword.has(a.id),
  );
  const cloudflare = await read(db, CLOUDFLARE);
  const listedCloudflare = new Set(list.cloudflare);
  const disconnected = cloudflare.filter((t) => !listedCloudflare.has(t.token_ref));

  const suspensions = await read(db, "SELECT kind, id FROM studio_suspensions");
  // PX_PLATFORM_OPERATORS decides about operators, as in the suspension routes.
  const toSuspend = list.suspensions.filter((s) => !(s.kind === "person" && isPlatformOperator(env, s.id)));
  const suspendedNow = new Set(suspensions.map((s) => key(s.kind, s.id)));
  const suspendedThen = new Set(list.suspensions.map((s) => key(s.kind, s.id)));

  const deletedProjects = deletedOf("project");
  const people = await ids(`SELECT "id" FROM "user"`);
  const deletedPeople = [...deletedOf("person")].filter((p) => people.has(p));

  const projects = await read(db, PROJECTS);
  const projectsHere = new Set(projects.map((p) => p.project_id as string));
  const listedProjects = new Map(list.projects.map(([project, , uniqueId]) => [project, uniqueId]));
  // A project from before these ids got one when it was first needed.
  const same = (now: string | null, then: string | null | undefined) => now === then || (now === null && then?.startsWith(MADE_BEFORE_IDS) === true);
  const usedAgain = projects.filter((p) => listedProjects.has(p.project_id) && !same(p.unique_id, listedProjects.get(p.project_id)));
  const usedAgainNames = new Set(usedAgain.map((p) => p.project_id as string));
  const goneProjects = projects
    .filter((p) => deletedProjects.has(p.project_id) && !listedProjects.has(p.project_id) && !deletedOrgs.has(p.org_id))
    .map((p) => p.project_id as string);

  const deployed = new Map((await read(db, ENVIRONMENTS)).map((e) => [key(e.project_id, e.env_name, e.account_id), e]));
  const deployedSince = list.environments.flatMap(([project, environment, account, what, secrets]) => {
    const row = deployed.get(key(project, environment, account));
    return row && row.deployed !== what && listedProjects.has(project) && projectsHere.has(project) && !usedAgainNames.has(project)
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
    ...inParts(
      disconnected.map((t) => t.token_ref as string),
      (json) => [
        db
          .prepare(
            `UPDATE deploy_tokens SET status = 'revoked', ciphertext = NULL, iv = NULL, wrapped_dek = NULL, dek_iv = NULL, revoked_at = ?2 WHERE token_ref IN (${LISTED})`,
          )
          .bind(json, now),
      ],
    ),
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

  // What goes with a deleted organization or person is right anyway, and is gone when the same request is sent again.
  const goesAnyway = new Set(deletedPeople);
  const stays = (org: unknown, person: unknown) => !deletedOrgs.has(org as string) && !goesAnyway.has(person as string);
  const membersOnly = members.filter((m) => stays(m.org_id, m.user_id) && !personal(m.org_id, m.user_id));
  const removedOnly = removed.filter(([org, person]) => stays(org, person));
  const signInRowsOnly = signInRows.filter((a) => stays(null, a.person));
  const signInsOnly = signInRowsOnly.filter((a) => !listedSignIns.has(a.id));
  const cloudflareOnly = cloudflare.filter((t) => stays(t.org_id, null));
  const disconnectedOnly = disconnected.filter((t) => stays(t.org_id, null));
  const some = (less: number, all: number) => less * 2 > all;

  return {
    doubtful:
      some(removedOnly.length, membersOnly.length) || some(signInsOnly.length, signInRowsOnly.length) || some(disconnectedOnly.length, cloudflareOnly.length),
    removals: removedOnly.length + signInsOnly.length + disconnectedOnly.length,
    tooShort,
    replaced: usedAgain.map((p) => ({ project: p.project_id as string, organization: p.org_id as string })),
    statements,
    found: {
      membersRemoved: removed.map(([organization, person]) => ({ organization: organization as string, person: person as string })),
      rolesChanged: changed.length,
      signInsRemoved: signInRows.filter((a) => !listedSignIns.has(a.id)).map((a) => ({ person: a.person as string, id: a.id as string })),
      passwordsPutBack: passwords.length,
      cloudflareDisconnected: disconnected.map((t) => ({ organization: t.org_id as string, account: t.account_id as string })),
      suspendedAgain: toSuspend.filter((s) => !suspendedNow.has(key(s.kind, s.id))).length,
      organizationsDeleted: [...deletedOrgs].filter((org) => orgs.has(org)),
      peopleDeleted: deletedPeople,
      projectNamesUsedAgain: [...usedAgainNames],
      projectsDeleted: goneProjects,
      deployedSince: deployedSince.map(({ project, environment }) => ({ project, environment })),
      look: {
        suspendedOnlyInRestored: suspensions
          .filter((s) => s.kind !== "token" && !suspendedThen.has(key(s.kind, s.id)))
          .map((s) => ({ kind: s.kind as string, id: s.id as string })),
        membersToInviteAgain: list.members
          .filter(([org, person]) => orgs.has(org) && !membersHere.has(key(org, person)))
          .map(([organization, person]) => ({ organization, person })),
        organizationsWithoutOwner: [...orgs].filter((org) => !deletedOrgs.has(org) && !owned.has(org)),
        organizationsMadeSince: [...orgsWithMembers].filter((org) => !orgs.has(org)),
        projectsMadeSince: list.projects
          .filter(([project]) => !projectsHere.has(project) || usedAgainNames.has(project))
          .map(([project, organization, uniqueId]) => ({ project, organization, uniqueId })),
      },
    },
  };
}

/**
 * Takes a project out of the database whose name another one has now. Before the organizations, and with no mark for a purge:
 * a purge would empty the Durable Objects, and they hold the later project.
 */
export async function removeReplacedProject(db: D1Like, { project, organization }: { project: string; organization: string }): Promise<void> {
  // The rows first: when this is cut off, the project is still there and is found again.
  await deleteProjectRows(db, project, organization);
  await db.prepare("DELETE FROM projects WHERE project_id = ? AND org_id = ?").bind(project, organization).run();
}

/** The tombstone as it was, by whom and when: the statements of the first deletion go by it. */
const tombstoneAgain = (db: D1Like, list: AccessList, kind: "organization" | "person", which: string) => {
  const first = list.deletions.find((d) => d.kind === kind && d.id === which)!;
  const person = first.by_person ?? which;
  const statement = db
    .prepare("INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person, cloudflare_not_confirmed) VALUES (?, ?, ?, ?, ?)")
    .bind(kind, which, first.at, person, first.cloudflare_not_confirmed);
  return { person, at: first.at, statement };
};

/** Nothing is asked again of what the first deletion asked, such as whether the caller may: they could, then. */
export async function deleteOrganizationAgain(db: D1Like, list: AccessList, orgId: string): Promise<void> {
  const { person, at, statement } = tombstoneAgain(db, list, "organization", orgId);
  await db.batch([statement, ...deleteOrganizationsStatements(db, person, at)]);
}

/** After the organizations that went with them. One in which they were alone back then, and which others have now, stays. */
export async function deletePersonAgain(env: StudioApiEnv, list: AccessList, personId: string): Promise<void> {
  const db = env.STUDIO_DB;
  const row = await db.prepare(`SELECT "email" AS email FROM "user" WHERE "id" = ?`).bind(personId).first<{ email: string }>();
  if (!row) return;
  const { at, statement } = tombstoneAgain(db, list, "person", personId);
  // Their own organization may have been dropped before that, unused and without a trace (`personal` above).
  const own = db
    .prepare(
      `INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) SELECT 'organization', o.id, ?2, ?1 FROM studio_orgs o
       WHERE (o.id = 'org_personal_' || ?1 OR o.id GLOB 'org_personal_' || ?1 || '_*') AND o.id NOT IN (SELECT json_extract(value, '$[0]') FROM json_each(?3))
         AND NOT EXISTS (SELECT 1 FROM studio_org_members m WHERE m.org_id = o.id AND m.user_id <> ?1)`,
    )
    .bind(personId, at, JSON.stringify(list.members.filter(([org]) => org.startsWith(`org_personal_${personId}`))));
  await db.batch([statement, own, ...personGoesStatements(db, personId, at, await addressDigest(env, row.email, "used"))]);
}
