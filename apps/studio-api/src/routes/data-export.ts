// Story 16.8: the files with what Studio keeps about a person, and of an organization (data-export.ts).
// docs/export-your-data.md describes them.
import { Hono } from "hono";
import type { Context } from "hono";
import { effectiveRateLimit, hitRateLimit, isPlatformOperator, rateLimitStorageKey } from "@tangebricks/sdk";
import type { D1Like, RateLimitRule } from "@tangebricks/sdk";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { recordStudioAuditLog, refuseMcpTokenOnOrgRoute, resolveStudioCaller } from "../auth.ts";
import type { StudioCaller, StudioOrgRole } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { ExportAccessEnded, exportStream, listNames } from "../data-export.ts";
import type { ExportOf, ExportRequest, OwnOrganization } from "../data-export.ts";
import { orgSuspendedSql } from "../suspension-sql.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;
type Person = Extract<StudioCaller, { kind: "session" }>;

/** What a person does with their account and no organization: rows of studio_audit_logs under this name, which is no organization's id. */
const PEOPLE_LOG = "studio-people";
const EXPORT_RATE_LIMIT = { bucket: "export", limit: 30, windowSeconds: 3600, key: "user" } satisfies RateLimitRule;
/** One list or one project of a file that did not hold everything. The projects after one (`after`) are as much as a whole file. */
const EXPORT_PART_RATE_LIMIT = { bucket: "export-part", limit: 300, windowSeconds: 3600, key: "user" } satisfies RateLimitRule;
/** The two routes below. index.ts looks through other JSON answers, and would hold a whole file in memory for it. */
export const EXPORT_PATH = /^\/api\/(me|orgs\/[^/]+)\/export$/;
/**
 * A file holds everything at once, so somebody who got hold of a session must not get it: the sign-in must be this fresh. It
 * is the same for everybody, also without a password, and a password has no place in the address of a download.
 */
const FRESH_SIGN_IN_MS = 10 * 60_000;

const refuse = (c: Ctx, status: 400 | 403 | 404 | 429, code: string, message: string) => c.json({ error: { code, message } }, status);

/** Null when the person signed in just now and has downloads left in this hour. */
async function refusedDownload(c: Ctx, person: Person, ask: ExportRequest): Promise<Response | null> {
  const db = c.env.STUDIO_DB;
  const row = await db
    .prepare(`SELECT "createdAt" AS at FROM "session" WHERE "id" = ? AND "userId" = ?`)
    .bind(person.sessionId, person.userId)
    .first<{ at: string }>();
  const age = Date.now() - Date.parse(String(row?.at));
  if (!(age >= 0 && age < FRESH_SIGN_IN_MS))
    return refuse(c, 403, "EXPORT_SIGN_IN_AGAIN", "Sign out and in again, then download the file within ten minutes. This keeps your data from somebody else.");
  const rule = ask.list !== undefined || ask.project !== undefined ? EXPORT_PART_RATE_LIMIT : EXPORT_RATE_LIMIT;
  const { limit, windowSeconds } = effectiveRateLimit(rule, c.env.PX_RATE_LIMITS);
  const tries = await hitRateLimit(db, await rateLimitStorageKey(rule.bucket, person.userId), limit, windowSeconds);
  if (tries.allowed) return null;
  c.header("retry-after", String(tries.retryAfter));
  return refuse(c, 429, "RATE_LIMITED", "You downloaded many files. Wait an hour, then try again.");
}

/** The part that is asked for, or null when there is no such part. */
function partOf(c: Ctx, scope: "person" | "organization"): ExportRequest | null {
  const { list, before, project, after } = c.req.query();
  if (before !== undefined && (list === undefined || before.length > 64)) return null;
  if (after !== undefined && (list !== undefined || project !== undefined)) return null;
  if (scope === "person" && (project !== undefined || after !== undefined)) return null;
  for (const name of [project, after]) if (name !== undefined && !PROJECT_SLUG_PATTERN.test(name)) return null;
  if (list !== undefined && !listNames(project === undefined ? scope : "project").includes(list)) return null;
  const byTime = list === "activity" || list === "whatYouDid";
  if (before !== undefined && !(byTime ? /^[0-9TZ:. +-]{4,40}~\d{1,15}$/ : /^\d{1,15}$/).test(before)) return null;
  return {
    ...(list === undefined ? {} : { list }),
    ...(before === undefined ? {} : { before }),
    ...(project === undefined ? {} : { project }),
    ...(after === undefined ? {} : { after }),
  };
}
const NO_SUCH_PART = [
  "EXPORT_PART_UNKNOWN",
  "There is no such part of a file. Use an address that a file gave you, or leave out what comes after the question mark.",
] as const;

async function download(c: Ctx, person: Person, of: ExportOf, ask: ExportRequest): Promise<Response> {
  const db = c.env.STUDIO_DB;
  // In the log before the first byte: a download that is cut off is in it too, and without the entry there is no file.
  const by = { actorType: person.author.type, actorId: person.author.id, status: "started", details: { ...ask }, request: c.req.raw } as const;
  if (of.kind === "person") await recordStudioAuditLog(db, { ...by, orgId: PEOPLE_LOG, action: "person.export", targetRef: person.userId });
  const organizations = of.kind === "organization" ? [of.orgId] : ask.list ? [] : of.alone.filter((org) => !org.closed).map((org) => org.id);
  for (const orgId of organizations) await recordStudioAuditLog(db, { ...by, orgId, action: "org.export", projectId: ask.project ?? null });
  const caller = { id: person.userId, email: person.email, sessionId: person.sessionId, operator: isPlatformOperator(c.env, person.userId) };
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await exportStream(c.env, caller, of, ask);
  } catch (error) {
    if (error instanceof ExportAccessEnded) return refuse(c, 403, "FORBIDDEN_ORG", "You can't see this any more.");
    throw error;
  }
  const name = `tangebricks-${of.kind === "person" ? "account" : "organization"}-${new Date().toISOString().slice(0, 10)}.json`;
  return new Response(stream, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

/** Organizations only this person is in. */
async function aloneIn(db: D1Like, personId: string): Promise<OwnOrganization[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.name, m.role, ${orgSuspendedSql("o.id")} AS suspended FROM studio_org_members m JOIN studio_orgs o ON o.id = m.org_id
       WHERE m.user_id = ?1 AND NOT EXISTS (SELECT 1 FROM studio_org_members x WHERE x.org_id = m.org_id AND x.user_id <> ?1)
       ORDER BY o.created_at, o.id`,
    )
    .bind(personId)
    .all<{ id: string; name: string; role: StudioOrgRole; suspended: number }>();
  return (results ?? []).map(({ id, name, role, suspended }) => ({
    id,
    name,
    closed: Number(suspended) === 1 ? "It is suspended. Ask the people who run this Studio." : role === "owner" ? null : "You are not its owner.",
  }));
}

export function createDataExportRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/me/export", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return refuse(c, 403, "FORBIDDEN_TOKEN_CALLER", "Only a signed-in person can download what Studio keeps about them");
    const ask = partOf(c, "person");
    if (!ask) return refuse(c, 400, ...NO_SUCH_PART);
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const refused = await refusedDownload(c, resolved.caller, ask);
    if (refused) return refused;
    return download(c, resolved.caller, { kind: "person", alone: await aloneIn(c.env.STUDIO_DB, resolved.caller.userId) }, ask);
  });

  router.get("/api/orgs/:orgId/export", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const { caller } = resolved;
    const tokenRefusal = refuseMcpTokenOnOrgRoute(caller);
    if (tokenRefusal) return c.json({ error: tokenRefusal }, 403);
    if (caller.kind !== "session") return refuse(c, 403, "FORBIDDEN_TOKEN_CALLER", "Only a signed-in owner can download an organization");
    const db = c.env.STUDIO_DB;
    const orgId = c.req.param("orgId");
    await ensureStudioD1Schema(db);
    const member = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, caller.userId)
      .first<{ role: StudioOrgRole }>();
    if (!member) return refuse(c, 403, "FORBIDDEN_ORG", "Caller is not a member of this organization");
    if (member.role !== "owner") {
      const { type: actorType, id: actorId } = caller.author;
      await recordStudioAuditLog(db, {
        orgId,
        actorType,
        actorId,
        action: "org.export",
        status: "forbidden",
        details: { callerRole: member.role },
        request: c.req.raw,
      });
      return refuse(c, 403, "FORBIDDEN_ROLE", "Only an organization owner can download the organization");
    }
    const ask = partOf(c, "organization");
    if (!ask) return refuse(c, 400, ...NO_SUCH_PART);
    if (ask.project !== undefined) {
      const there = await db.prepare("SELECT 1 AS n FROM projects WHERE project_id = ? AND org_id = ?").bind(ask.project, orgId).first();
      if (!there) return refuse(c, 404, "PROJECT_NOT_FOUND", "This organization has no project with that name");
    }
    const refused = await refusedDownload(c, caller, ask);
    if (refused) return refused;
    return download(c, caller, { kind: "organization", orgId }, ask);
  });

  return router;
}
