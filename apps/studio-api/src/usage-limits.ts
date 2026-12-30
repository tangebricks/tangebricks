// Story 16.7, part B: how much one person, one organization and the whole Studio may use, for a Studio that is run for other
// people. Without PX_STUDIO_LIMITS nothing here runs. docs/sign-up-controls.md explains the setting.
//
// Each limit is one query that lists what counts, and for whom. The write that takes a place carries that count in its own
// condition, so two requests at once cannot both take the last one. The operator's overview counts with the same query.
//
// Studio's own tables do not say who made a project, a sandbox or an organization, and they lose what is deleted. So a write
// within the limits also leaves a row in studio_limit_uses, in the same transaction. That row stays when the thing is
// deleted: deleting makes room again under "at a time", never under "a day".
import { SANDBOX_TTL_MS } from "../../../packages/deploy/src/index.ts";
import type { D1Like, D1Statement } from "@tangebricks/sdk";

const DAY_MS = 86_400_000;
/** A sandbox deploy that has run for longer than this has died, and holds no place. */
const DEPLOY_ALIVE_MS = 10 * 60_000;
const PERSONAL_ORG = "org_personal_";

/** ISO times made here, never by a caller: they go into the SQL as text. */
interface Times {
  now: string;
  today: string;
  deploysSince: string;
  sandboxesSince: string;
}
const timesAt = (ms: number): Times => ({
  now: new Date(ms).toISOString(),
  today: new Date(ms - (ms % DAY_MS)).toISOString(),
  deploysSince: new Date(ms - DEPLOY_ALIVE_MS).toISOString(),
  sandboxesSince: new Date(ms - SANDBOX_TTL_MS).toISOString(),
});

/** What a sandbox is remembered by: two projects may each have one of the same id. */
export const sandboxRef = (project: string, sandboxId: string): string => `${project}/${sandboxId}`;
/**
 * Whether the studio_sandboxes row `s` runs. A redeploy moves the row's end, but the sandbox itself ends a week after it was
 * made, so when that is known (its use was remembered) it decides.
 */
const runs = (t: Times) =>
  `s.status = 'active' AND s.expires_at > '${t.now}' AND NOT EXISTS (SELECT 1 FROM studio_limit_uses l
     WHERE l.kind = 'sandbox' AND l.ref = s.project_id || '/' || s.sandbox_id AND l.at <= '${t.sandboxesSince}')`;
const deploying = (t: Times) => `d.status = 'running' AND d.started_at > '${t.deploysSince}' AND d.deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\'`;
/** Sandboxes that run now, and those a deploy is making now. */
const liveSandboxes = (t: Times) =>
  `SELECT s.project_id, s.sandbox_id, s.org_id FROM studio_sandboxes s WHERE ${runs(t)}
   UNION SELECT d.project_id, d.sandbox_id, p.org_id FROM sandbox_deploys d JOIN projects p ON p.project_id = d.project_id WHERE ${deploying(t)}`;

/** Conditions about one sandbox of a project, for the claim of a deploy (sandbox-deploy-guard.ts). */
export function sandboxConditions(project: string, sandboxId: string, dispatchNamespace: string, person: string, nowMs: number) {
  const t = timesAt(nowMs);
  const binds = [sandboxId, project];
  const placed = `EXISTS (SELECT 1 FROM sandbox_deploys d WHERE d.sandbox_id = ? AND d.project_id = ? AND ${deploying(t)})`;
  const row = `SELECT 1 FROM studio_sandboxes s WHERE s.sandbox_id = ? AND s.project_id = ? AND ${runs(t)}`;
  return {
    /** It runs. */
    running: { sql: `EXISTS (${row})`, binds },
    /** It runs in the namespace of this deploy, so nothing new is made. In another one it would be made again. */
    kept: { sql: `EXISTS (${row} AND s.dispatch_namespace = ?)`, binds: [...binds, dispatchNamespace] },
    /** It has its place already: an earlier deploy of it that never ended is counted. */
    placed: { sql: placed, binds },
    /** The same, and the place is this person's: nobody takes over the place of somebody else. */
    placedByPerson: {
      sql: `(${placed} AND EXISTS (SELECT 1 FROM studio_limit_uses o WHERE o.kind = 'sandbox' AND o.ref = ? AND o.person = ?))`,
      binds: [...binds, sandboxRef(project, sandboxId), person],
    },
    /** Another project has a sandbox of that id, or is making one. */
    taken: {
      sql: `(EXISTS (SELECT 1 FROM studio_sandboxes s WHERE s.sandbox_id = ? AND s.project_id <> ?)
             OR EXISTS (SELECT 1 FROM sandbox_deploys d WHERE d.sandbox_id = ? AND d.project_id <> ? AND ${deploying(t)}))`,
      binds: [...binds, ...binds],
    },
  };
}

const usedToday = (kind: UseKind, who: string) => (t: Times) => `SELECT ${who} AS who FROM studio_limit_uses WHERE kind = '${kind}' AND at >= '${t.today}'`;

type UseKind = "organization" | "project" | "sandbox" | "sandbox_deploy" | "new_sandbox" | "invitation";
type Scope = "person" | "organization" | "studio";
interface Limit {
  scope: Scope;
  /** The number docs/sign-up-controls.md suggests; it also stands in for one that cannot be read. */
  suggested: number;
  one: string;
  many: string;
  /** What a person can do about it. */
  advice: string;
  daily?: true;
  /** One row with `who` for each thing that counts. */
  counted: (t: Times) => string;
}

const TOMORROW = "The count starts again at 00:00 UTC.";

const LIMITS = {
  organizationsPerPerson: {
    scope: "person",
    suggested: 3,
    one: "organization",
    many: "organizations",
    advice: "Delete one you no longer need, then try again. Your personal organization does not count.",
    // Its maker's, also after they left it. Of one made before the limits, its owners'.
    counted: () =>
      `SELECT u.person AS who FROM studio_limit_uses u JOIN studio_orgs o ON o.id = u.ref WHERE u.kind = 'organization'
       UNION ALL SELECT m.user_id FROM studio_org_members m WHERE m.role = 'owner' AND substr(m.org_id, 1, ${PERSONAL_ORG.length}) <> '${PERSONAL_ORG}'
         AND NOT EXISTS (SELECT 1 FROM studio_limit_uses k WHERE k.kind = 'organization' AND k.ref = m.org_id)`,
  },
  // Those the person made, in organizations they are still in: nobody can delete what they no longer see.
  projectsPerPerson: {
    scope: "person",
    suggested: 5,
    one: "project",
    many: "projects",
    advice: "Delete one you made and no longer need, then try again.",
    counted: () =>
      `SELECT u.person AS who FROM studio_limit_uses u JOIN projects p ON p.project_id = u.ref AND p.org_id = u.org
       JOIN studio_org_members m ON m.org_id = p.org_id AND m.user_id = u.person WHERE u.kind = 'project'`,
  },
  projectsPerOrganization: {
    scope: "organization",
    suggested: 10,
    one: "project",
    many: "projects",
    advice: "Delete one that is no longer needed, then try again.",
    counted: () => "SELECT org_id AS who FROM projects",
  },
  sandboxesPerPerson: {
    scope: "person",
    suggested: 2,
    one: "running sandbox",
    many: "running sandboxes",
    advice: "Deploy to one that is running, wait until one ends, or delete a project whose sandbox you no longer need.",
    counted: (t) =>
      `SELECT u.person AS who FROM (${liveSandboxes(t)}) s JOIN studio_limit_uses u ON u.kind = 'sandbox' AND u.ref = s.project_id || '/' || s.sandbox_id
       JOIN studio_org_members m ON m.org_id = s.org_id AND m.user_id = u.person`,
  },
  sandboxesPerOrganization: {
    scope: "organization",
    suggested: 5,
    one: "running sandbox",
    many: "running sandboxes",
    advice: "Deploy to one that is running, wait until one ends, or delete a project whose sandbox is no longer needed.",
    counted: (t) => `SELECT org_id AS who FROM (${liveSandboxes(t)})`,
  },
  sandboxDeploysPerPersonPerDay: {
    scope: "person",
    suggested: 30,
    one: "sandbox deploy",
    many: "sandbox deploys",
    advice: `What is running keeps running. ${TOMORROW}`,
    daily: true,
    counted: usedToday("sandbox_deploy", "person"),
  },
  sandboxDeploysPerOrganizationPerDay: {
    scope: "organization",
    suggested: 60,
    one: "sandbox deploy",
    many: "sandbox deploys",
    advice: `What is running keeps running. ${TOMORROW}`,
    daily: true,
    counted: usedToday("sandbox_deploy", "org"),
  },
  newSandboxesPerDay: {
    scope: "studio",
    suggested: 100,
    one: "new sandbox",
    many: "new sandboxes",
    advice: `You can still deploy to a sandbox that is running. ${TOMORROW}`,
    daily: true,
    counted: usedToday("new_sandbox", "'studio'"),
  },
  agentTokensPerOrganization: {
    scope: "organization",
    suggested: 10,
    one: "agent token",
    many: "agent tokens",
    advice: "Revoke one that is no longer used, then try again.",
    counted: () => "SELECT org_id AS who FROM studio_mcp_tokens WHERE revoked_at IS NULL",
  },
  invitationsPerPersonPerDay: {
    scope: "person",
    suggested: 10,
    one: "invitation",
    many: "invitations",
    advice: `Those you sent still work. ${TOMORROW}`,
    daily: true,
    counted: usedToday("invitation", "person"),
  },
  invitationsPerOrganizationPerDay: {
    scope: "organization",
    suggested: 20,
    one: "invitation",
    many: "invitations",
    advice: `Those already sent still work. ${TOMORROW}`,
    daily: true,
    counted: usedToday("invitation", "org"),
  },
} satisfies Record<string, Limit>;

type LimitName = keyof typeof LIMITS;
const NAMES = Object.keys(LIMITS) as LimitName[];
/** Infinity: this one is off. */
type Numbers = Record<LimitName, number>;

export interface UsageLimitSettings {
  /**
   * Unset or "off": no limits. "on": the suggested numbers. A JSON object ({"projectsPerPerson": 3}) changes the ones it
   * names; "none" switches one off. What cannot be read never switches a limit off: the suggested number is used.
   */
  PX_STUDIO_LIMITS?: unknown;
}

/** The numbers in force and what is wrong with the setting, or null: no limits. */
export function studioLimits(env: UsageLimitSettings): { numbers: Numbers; problems: string[] } | null {
  let given = env.PX_STUDIO_LIMITS;
  const problems: string[] = [];
  if (given === undefined || given === null || given === false) return null;
  if (given === true) given = {};
  if (typeof given === "string") {
    const text = given.trim();
    if (["", "off", "false", "no", "0"].includes(text.toLowerCase())) return null;
    if (["on", "true", "yes", "1"].includes(text.toLowerCase())) given = {};
    else {
      try {
        given = JSON.parse(text);
      } catch {
        problems.push('PX_STUDIO_LIMITS is neither "on", "off" nor valid JSON.');
        given = {};
      }
    }
  }
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    problems.push('PX_STUDIO_LIMITS has to be "on", "off" or a JSON object.');
    given = {};
  }
  const numbers = Object.fromEntries(NAMES.map((name) => [name, LIMITS[name].suggested])) as Numbers;
  for (const [name, value] of Object.entries(given as Record<string, unknown>)) {
    if (!Object.hasOwn(LIMITS, name)) problems.push(`There is no limit called ${JSON.stringify(name)}.`);
    else if (value === "none") numbers[name as LimitName] = Infinity;
    else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) numbers[name as LimitName] = value;
    else problems.push(`${name} has to be a whole number, or "none". Its suggested number is used.`);
  }
  if (problems.length > 0) console.error("PX_STUDIO_LIMITS:", problems.join(" "));
  return { numbers, problems };
}

export interface LimitRefusal {
  status: 403 | 429;
  error: { code: "USAGE_LIMIT_REACHED"; message: string; limit: LimitName; max: number; used: number };
}

function refusalFor(name: LimitName, max: number, used: number): LimitRefusal {
  const limit: Limit = LIMITS[name];
  const day = limit.daily ? { verb: "has used", you: "have used", when: " today", per: " a day" } : { verb: "has", you: "have", when: "", per: "" };
  const who = { person: `You ${day.you}`, organization: `This organization ${day.verb}`, studio: `This Studio ${day.verb}` }[limit.scope];
  const each = limit.scope === "studio" ? "" : ` for each ${limit.scope}`;
  const message =
    max === 0
      ? `This Studio allows no ${limit.many}${each} for now. Ask the people who run it.`
      : `${who} ${used} ${used === 1 ? limit.one : limit.many}${day.when}, and this Studio allows ${max}${day.per}${each}. ${limit.advice}`;
  return { status: limit.daily ? 429 : 403, error: { code: "USAGE_LIMIT_REACHED", message, limit: name, max, used } };
}

/** Who takes a place. Without a person (nobody named the author of the write) only the other limits hold. */
interface Taker {
  person: string | undefined;
  org: string;
}
interface Condition {
  sql: string;
  binds: unknown[];
}

/**
 * Runs an INSERT that takes places. With limits, the count of each of `names` is part of its condition, and `uses` are
 * remembered in the same transaction. Without, it is the INSERT (and `after`) alone, in as many round trips.
 * The refusal is null when the row was written, and also when it was not for a reason of the INSERT's own.
 */
export async function insertWithinLimits(
  db: D1Like,
  env: UsageLimitSettings,
  p: {
    taker: Taker;
    names: LimitName[];
    /** Where one is true, that limit does not hold: nothing new is made. */
    unless?: Partial<Record<LimitName, Condition>>;
    /** An INSERT ... SELECT that ends inside its WHERE. `tail` is what follows it. */
    insert: Condition & { tail?: string };
    /** What to remember, each once its `made` (about the row just written) is true. In this order, each sees what those before it wrote. A later maker of the same thing takes it over. */
    uses: Array<{ kind: UseKind; ref: string; made: Condition }>;
    after?: D1Statement[];
    nowMs?: number;
  },
): Promise<{ changes: number; refusal: LimitRefusal | null }> {
  const after = p.after ?? [];
  const insert = (guard: Condition) => db.prepare(`${p.insert.sql}${guard.sql} ${p.insert.tail ?? ""}`).bind(...p.insert.binds, ...guard.binds);
  const limits = studioLimits(env);
  if (!limits) {
    const plain = insert({ sql: "", binds: [] });
    const written = after.length === 0 ? await plain.run() : (await db.batch([plain, ...after]))[0];
    return { changes: written?.meta.changes ?? 0, refusal: null };
  }

  const nowMs = p.nowMs ?? Date.now();
  const times = timesAt(nowMs);
  const checks = p.names.flatMap((name) => {
    const { scope, counted } = LIMITS[name] as Limit;
    const who = scope === "studio" ? "studio" : scope === "person" ? p.taker.person : p.taker.org;
    if (who === undefined || limits.numbers[name] === Infinity) return [];
    const free: Condition = p.unless?.[name] ?? { sql: "0", binds: [] };
    return [{ name, who, free, max: limits.numbers[name], count: `(SELECT COUNT(*) FROM (${counted(times)}) WHERE who = ?)` }];
  });
  const counts = db
    .prepare(`SELECT 1 AS n${checks.map((c, i) => `, ${c.count} AS used${i}, ${c.free.sql} AS free${i}`).join("")}`)
    .bind(...checks.flatMap((c) => [c.who, ...c.free.binds]));
  const guarded = insert({
    sql: checks.map((c) => ` AND (${c.free.sql} OR ${c.count} < ?)`).join(""),
    binds: checks.flatMap((c) => [...c.free.binds, c.who, c.max]),
  });
  const remember = p.uses.map(({ kind, ref, made }) =>
    db
      .prepare(
        `INSERT INTO studio_limit_uses (kind, ref, person, org, at) SELECT ?, ?, ?, ?, ? WHERE ${made.sql}
         ON CONFLICT(kind, ref) DO UPDATE SET person = excluded.person, org = excluded.org, at = excluded.at`,
      )
      .bind(kind, ref, p.taker.person ?? "", p.taker.org, times.now, ...made.binds),
  );
  const [before, written] = await db.batch([counts, guarded, ...remember, ...after, forgetOldDays(db, nowMs)]);
  const changes = written?.meta.changes ?? 0;
  if (changes > 0) return { changes, refusal: null };
  const row = (before?.results[0] ?? {}) as Record<string, number>;
  const hit = checks.findIndex((c, i) => !row[`free${i}`] && Number(row[`used${i}`]) >= c.max);
  return { changes, refusal: hit < 0 ? null : refusalFor(checks[hit]!.name, checks[hit]!.max, Number(row[`used${hit}`])) };
}

/** When the claim of this deploy took its sandbox for a new one: the time of that claim. */
const CLAIMED_AT = "(SELECT n.at FROM studio_limit_uses n WHERE n.kind = 'new_sandbox' AND n.ref = ?2)";

/** A deploy that never started is not counted for the day, and the sandbox it would have made does not run (an empty time is long ago). */
export const forgetSandboxDeploy = (db: D1Like, claim: { deployId: string; sandbox: string }): D1Statement[] => [
  db.prepare(`UPDATE studio_limit_uses SET at = '' WHERE kind = 'sandbox' AND ref = ?1 AND at = ${CLAIMED_AT}`).bind(claim.sandbox, claim.deployId),
  db.prepare("DELETE FROM studio_limit_uses WHERE kind IN ('sandbox_deploy', 'new_sandbox') AND ref = ?").bind(claim.deployId),
];

/**
 * The week of a sandbox starts when it is made, also when it is made again in another namespace. One from before the limits
 * is remembered by the time of its row, for nobody.
 */
export const sandboxMade = (db: D1Like, claim: { deployId: string; sandbox: string }): D1Statement[] => [
  db
    .prepare(`UPDATE studio_limit_uses SET at = ${CLAIMED_AT} WHERE kind = 'sandbox' AND ref = ?1 AND ${CLAIMED_AT} IS NOT NULL`)
    .bind(claim.sandbox, claim.deployId),
  db
    .prepare(
      `INSERT INTO studio_limit_uses (kind, ref, person, org, at)
       SELECT 'sandbox', ?, '', org_id, created_at FROM studio_sandboxes WHERE project_id = ? AND sandbox_id = ? ON CONFLICT(kind, ref) DO NOTHING`,
    )
    .bind(claim.sandbox, ...claim.sandbox.split("/")),
];

/** The counts of a day that is over have no use any more. */
const forgetOldDays = (db: D1Like, nowMs: number): D1Statement =>
  db
    .prepare("DELETE FROM studio_limit_uses WHERE kind IN ('sandbox_deploy', 'new_sandbox', 'invitation') AND at < ?")
    .bind(new Date(nowMs - 2 * DAY_MS).toISOString());

/** Makes an organization with its owner. `cleanup` removes the person's empty personal one, only once the new one is there. */
export async function writeOrganization(
  env: UsageLimitSettings & { STUDIO_DB: D1Like },
  org: { id: string; slug: string; name: string; ownerId: string; nowIso: string },
  cleanup: (extra: string, extraBinds: unknown[]) => D1Statement[],
): Promise<LimitRefusal | null> {
  const db = env.STUDIO_DB;
  const made = { sql: "EXISTS (SELECT 1 FROM studio_orgs WHERE id = ?)", binds: [org.id] };
  const { refusal } = await insertWithinLimits(db, env, {
    taker: { person: org.ownerId, org: org.id },
    names: ["organizationsPerPerson"],
    insert: { sql: "INSERT INTO studio_orgs (id, slug, name, created_at) SELECT ?, ?, ?, ? WHERE 1", binds: [org.id, org.slug, org.name, org.nowIso] },
    uses: [{ kind: "organization", ref: org.id, made }],
    after: [
      db
        .prepare(`INSERT INTO studio_org_members (org_id, user_id, role, created_at) SELECT ?, ?, 'owner', ? WHERE ${made.sql}`)
        .bind(org.id, org.ownerId, org.nowIso, ...made.binds),
      ...cleanup(`AND ${made.sql}`, made.binds),
    ],
  });
  return refusal;
}

/** The projects row of a name nobody holds. `changes` is 1 when this call made it. */
export function writeProject(
  db: D1Like,
  env: UsageLimitSettings,
  p: {
    project: string;
    orgId: string;
    person: string | undefined;
    semanticHash: string;
    nowIso: string;
    /** Not while a delete of that name is unfinished. */ unlessPurging?: true;
  },
): Promise<{ changes: number; refusal: LimitRefusal | null }> {
  const uniqueId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  return insertWithinLimits(db, env, {
    taker: { person: p.person, org: p.orgId },
    names: ["projectsPerPerson", "projectsPerOrganization"],
    insert: {
      sql: `INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at, unique_id) SELECT ?1, ?2, 0, ?3, ?4, ?5
            WHERE ${p.unlessPurging ? "NOT EXISTS (SELECT 1 FROM studio_project_purges WHERE project_id = ?1)" : "1"}`,
      binds: [p.project, p.orgId, p.semanticHash, p.nowIso, uniqueId],
      tail: "ON CONFLICT(project_id) DO NOTHING",
    },
    uses: [
      {
        kind: "project",
        ref: p.project,
        made: { sql: "EXISTS (SELECT 1 FROM projects WHERE project_id = ? AND unique_id = ?)", binds: [p.project, uniqueId] },
      },
    ],
  });
}

/** For the operators: each limit, its number, and who uses most of it. Rows about things that are gone are deleted first. */
export async function usageOverview(db: D1Like, env: UsageLimitSettings) {
  const limits = studioLimits(env);
  if (!limits) return null;
  const nowMs = Date.now();
  const times = timesAt(nowMs);
  const [, , ...used] = await db.batch([
    forgetOldDays(db, nowMs),
    db
      .prepare(
        `DELETE FROM studio_limit_uses WHERE (kind = 'organization' AND ref NOT IN (SELECT id FROM studio_orgs))
         OR (kind = 'project' AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.project_id = ref AND p.org_id = org))
         OR (kind = 'sandbox' AND at < ? AND ref NOT IN (SELECT project_id || '/' || sandbox_id FROM studio_sandboxes WHERE status = 'active' AND expires_at > ?))`,
      )
      .bind(times.deploysSince, times.now),
    ...NAMES.map((name) => db.prepare(`SELECT who, COUNT(*) AS used FROM (${LIMITS[name].counted(times)}) GROUP BY who ORDER BY used DESC, who LIMIT 20`)),
  ]);
  return {
    problems: limits.problems,
    limits: NAMES.map((name, i) => ({
      name,
      per: LIMITS[name].scope,
      max: limits.numbers[name] === Infinity ? null : limits.numbers[name],
      most: (used[i]?.results ?? []) as Array<{ who: string; used: number }>,
    })),
  };
}
