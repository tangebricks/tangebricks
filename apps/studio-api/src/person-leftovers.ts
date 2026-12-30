// Story 16.8: what of a deleted person can't be done in one D1 batch, because it is outside the database: closing their live
// connections to organizations that go on, and ending connections to Cloudflare that they began and did not finish. Each has a
// row until it is done, so a deletion that was cut off is finished by whoever comes next (finishOpenDeletions).
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { endSignInAtCloudflare, toTheEnd } from "./security/cloudflare-sign-in.ts";
import { closeProjectSockets } from "./socket-access.ts";
import { orgStoppedSql } from "./suspension-sql.ts";
import { refreshSandboxes } from "./suspensions.ts";

/** A connection to Cloudflare that its person did not finish. What is finished belongs to the organization and stays. */
const UNFINISHED = "pending_at IS NOT NULL AND created_by IN (SELECT id FROM studio_deletions WHERE kind = 'person')";

/** The number of these rows, as one SQL expression. */
export const OPEN_PERSON_PARTS = `(SELECT COUNT(*) FROM studio_person_closings) + (SELECT COUNT(*) FROM deploy_tokens WHERE ${UNFINISHED})`;

/** The organization goes on without the person: nobody listens in its projects as them, or with a token of theirs. */
async function closeConnections(env: StudioApiEnv, { person, org_id, token_ids }: { person: string; org_id: string; token_ids: string }): Promise<void> {
  const db = env.STUDIO_DB;
  const { results } = await db.prepare("SELECT project_id FROM projects WHERE org_id = ?").bind(org_id).all<{ project_id: string }>();
  const { failedProjects } = await closeProjectSockets(
    env,
    (results ?? []).map((row) => row.project_id),
    { userId: person, tokenIds: JSON.parse(token_ids) as string[] },
  );
  // Story 16.7: only suspended people may be left in it.
  const row = await db
    .prepare(`SELECT ${orgStoppedSql("?1")} AS stopped`)
    .bind(org_id)
    .first<{ stopped: number }>();
  const untold = Number(row?.stopped) === 1 ? (await refreshSandboxes(env, [org_id])).failed : 0;
  if (failedProjects + untold > 0) throw new Error(`${failedProjects} projects and ${untold} sandboxes did not answer`);
  await db.prepare("DELETE FROM studio_person_closings WHERE person = ? AND org_id = ?").bind(person, org_id).run();
}

/** Asks Cloudflare once and deletes the row whatever it answers. What it did not confirm is counted at the person's tombstone. */
async function endUnfinished(env: StudioApiEnv, { token_ref, org_id }: { token_ref: string; org_id: string }): Promise<void> {
  const db = env.STUDIO_DB;
  const ended = await endSignInAtCloudflare(env, token_ref, org_id, true);
  const row = `FROM deploy_tokens WHERE token_ref = ?1 AND ${UNFINISHED}`;
  await db.batch([
    ...(ended === null || ended.told
      ? []
      : [
          db
            .prepare(
              `UPDATE studio_deletions SET cloudflare_not_confirmed = cloudflare_not_confirmed + 1 WHERE kind = 'person' AND id = (SELECT created_by ${row})`,
            )
            .bind(token_ref),
        ]),
    db.prepare(`DELETE ${row}`).bind(token_ref),
  ]);
}

/** Goes on with up to `atMost` of each kind until the time is over, of `person` or of anybody. `failed`: how many could not be done now. */
export async function finishPeople(
  env: StudioApiEnv,
  atMost: number,
  until: number,
  person: string | null = null,
): Promise<{ failed: number; notConfirmed: number }> {
  const db = env.STUDIO_DB;
  // In no fixed order, so that some that fail every time do not take all the places.
  const [closings, unfinished] = await db.batch([
    db
      .prepare("SELECT person, org_id, token_ids FROM studio_person_closings WHERE (?1 IS NULL OR person = ?1) ORDER BY RANDOM() LIMIT ?2")
      .bind(person, atMost),
    db
      .prepare(`SELECT token_ref, org_id, created_by FROM deploy_tokens WHERE ${UNFINISHED} AND (?1 IS NULL OR created_by = ?1) ORDER BY RANDOM() LIMIT ?2`)
      .bind(person, Math.min(20, atMost)),
  ]);
  const signIns = (unfinished?.results ?? []) as Array<{ token_ref: string; org_id: string; created_by: string }>;
  const ended = Promise.allSettled(signIns.map((row) => toTheEnd(endUnfinished(env, row))));
  let failed = 0;
  const note = (error: unknown) => {
    failed += 1;
    console.error("a part of a deleted account was not finished:", error instanceof Error ? error.message : error);
  };
  for (const row of (closings?.results ?? []) as Array<Parameters<typeof closeConnections>[1]>) {
    if (Date.now() >= until) break;
    await closeConnections(env, row).catch(note);
  }
  for (const answer of await ended) if (answer.status === "rejected") note(answer.reason);
  const people = person === null ? [...new Set(signIns.map((row) => row.created_by))] : [person];
  const counted = await db
    .prepare("SELECT COALESCE(SUM(cloudflare_not_confirmed), 0) AS n FROM studio_deletions WHERE kind = 'person' AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(people))
    .first<{ n: number }>();
  return { failed, notConfirmed: Number(counted?.n ?? 0) };
}

/** What is left of one person. */
export async function openPartsOf(db: D1Like, person: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM studio_person_closings WHERE person = ?1) + (SELECT COUNT(*) FROM deploy_tokens WHERE ${UNFINISHED} AND created_by = ?1) AS n`,
    )
    .bind(person)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}
