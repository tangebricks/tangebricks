// Story 16.7: joining a Studio that is run for others (the emailed code, the waiting list), confirming the address of an
// account, and what its operators may do: invite, see and clear the list, stop new accounts, stop new sandboxes and deploys.
// docs/sign-up-controls.md describes the settings and these routes.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { effectiveRateLimit, hitRateLimit, rateLimit, rateLimitStorageKey } from "@tangebricks/sdk";
import type { D1Like, RateLimitRule } from "@tangebricks/sdk";
import { queryStudioAuditLogs, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { OPERATOR_LOG, asOperator, recorded } from "../operator-log.ts";
import { finishOpenDeletions, openDeletions } from "../organization-deletion.ts";
import * as controls from "../sign-up-controls.ts";
import { studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { TERMS_REFUSALS, WITHOUT_TERMS, mustAcceptTerms, termsSettings } from "../terms.ts";
import { usageOverview } from "../usage-limits.ts";
import { createAccountDeletionRoutes } from "./account-deletion.ts";
import { createKeyRoutes } from "./root-keys.ts";
import { createRestoreRoutes } from "./restore.ts";
import { createDataExportRoutes } from "./data-export.ts";
import { createPasswordRoutes } from "./password.ts";
import { createTermsRoutes } from "./terms.ts";
import { createSuspensionRoutes } from "./suspensions.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;

/** Each sends an email or writes an address, so they fail closed. PX_RATE_LIMITS changes the numbers. */
const SIGN_UP_RATE_LIMITS = {
  ip: { bucket: "sign-up-start-ip", limit: 10, windowSeconds: 3600, key: "ip", failClosed: true },
  address: { bucket: "sign-up-start-address", limit: 5, windowSeconds: 3600, key: "field:email", failClosed: true },
  all: { bucket: "sign-up-start-all", limit: 1000, windowSeconds: 86400, key: "global", failClosed: true },
  confirm: { bucket: "confirm-email-ip", limit: 10, windowSeconds: 3600, key: "ip", failClosed: true },
} satisfies Record<string, RateLimitRule>;
const PER_ACCOUNT = { bucket: "confirm-email-account", limit: 5, windowSeconds: 3600, key: "user" } satisfies RateLimitRule;
const studioDb = { db: (env: Record<string, unknown>) => env.STUDIO_DB as D1Like | undefined };

/** What makes a new sandbox or deploys an app, for people and (through the same routes) for agents. */
const DEPLOY_PATH = /^\/api\/projects\/[^/]+\/(sandbox\/(deploy|promote-to-byoc)|environments\/[^/]+\/(deploy|promote|rollback))\/?$/;
/**
 * What a person with an unconfirmed address may still send: signing in and out, confirming it, and deleting the account. Also the operator routes
 * below, which check for an operator themselves: a Studio whose email fails must not keep its operator from the switches.
 */
const WITHOUT_CONFIRMED_EMAIL =
  /^\/api\/(auth\/|me\/email\/|me\/terms\/?$|sign-up\/|password\/|admin\/sign-up(\/|$)|admin\/switches\/|admin\/suspensions(\/|$)|admin\/keys(\/|$)|admin\/deletions\/|admin\/restore\/|me\/delete\/?$)/;
/** Signing in to an app saves a credential, and it does so on GET too. */
const CHANGES_ON_GET = /^\/api\/(projects\/[^/]+\/)?connections\/oauth\//;

const EmailSchema = z.object({ email: z.string().trim().toLowerCase().email().max(255) });
const CodeSchema = z.object({ code: z.string().max(20) });
const SwitchSchema = z.object({ stopped: z.boolean() });

const invalid = (c: Ctx, message: string) => c.json({ error: { code: "INVALID_SIGN_UP_REQUEST", message } }, 400);
const badEmail = (c: Ctx) => invalid(c, "Give a valid email address.");
const body = (c: Ctx): Promise<unknown> => c.req.json().catch(() => null);

/** After the answer where the platform can, so neither the answer nor how long it took tells one address from another. */
export async function afterAnswer(c: Ctx, work: Promise<unknown>): Promise<void> {
  const safe = work.catch((error: unknown) => console.error("sign-up step failed:", error instanceof Error ? error.name : "unknown error"));
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    await safe; // no execution context: a test, or a Node harness
  }
}

/** One request for a code. Who gets what is only ever said by email. */
async function answerByEmail(env: StudioApiEnv, email: string, origin: string): Promise<void> {
  const db = env.STUDIO_DB;
  await controls.deleteExpired(db);
  if (await db.prepare('SELECT 1 AS n FROM "user" WHERE lower("email") = ?').bind(email).first()) {
    const text = `Someone asked for an account in Tangebricks Studio with this address. You already have one: sign in at ${origin}/sign-in\n\nIf it was not you, there is nothing to do.`;
    await controls.makeCode(env, email);
    await controls.sendEmail(env, email, "You already have a Tangebricks Studio account", text);
  } else if (!controls.inviteOnly(env) || (await controls.isInvited(db, email))) {
    await controls.sendCode(env, email);
  } else {
    await controls.makeCode(env, email);
    await controls.joinWaitingList(db, email);
  }
}

export function createSignUpRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  const withSchema = async (c: Ctx, next: () => Promise<void>) => {
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    await next();
  };

  // In front of every route that changes something. All checks are off (no query) for a Studio without the settings, except
  // the one read of the deploy switch when something is deployed.
  router.use("*", async (c, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !CHANGES_ON_GET.test(c.req.path)) return next();
    const needsConfirmed = controls.verifiedEmailRequired(c.env) && !WITHOUT_CONFIRMED_EMAIL.test(c.req.path);
    const needsAccepted = termsSettings(c.env).state === "on" && !WITHOUT_TERMS.test(`${c.req.method} ${c.req.path}`);
    if (needsConfirmed || needsAccepted) {
      const resolved = await resolveStudioCaller(c.env, c.req.raw);
      if (needsConfirmed && resolved.ok && !(await controls.hasVerifiedEmail(c.env.STUDIO_DB, resolved.caller.userId))) {
        return c.json({ error: controls.REFUSALS.unverified }, 403);
      }
      // Story 16.9: people only. The agents and apps of somebody who has not accepted a new version go on.
      if (needsAccepted && resolved.ok && resolved.caller.kind === "session" && (await mustAcceptTerms(c.env, resolved.caller.userId))) {
        return c.json({ error: TERMS_REFUSALS.notAccepted }, 403);
      }
    }
    if (DEPLOY_PATH.test(c.req.path)) {
      await ensureStudioD1Schema(c.env.STUDIO_DB);
      if (await controls.isStopped(c.env.STUDIO_DB, "deploys")) return c.json({ error: controls.REFUSALS.deploysStopped }, 503);
    }
    return next();
  });

  router.post(
    "/api/sign-up/start",
    withSchema,
    async (c, next) =>
      controls.verifiedEmailRequired(c.env) ? next() : c.json({ error: { code: "NOT_FOUND", message: "This Studio needs no code to sign up." } }, 404),
    rateLimit(SIGN_UP_RATE_LIMITS.ip, studioDb),
    rateLimit(SIGN_UP_RATE_LIMITS.address, studioDb),
    async (c, next) => {
      if (!controls.canSendEmail(c.env)) return c.json({ error: controls.REFUSALS.noEmail }, 503);
      if (await controls.isStopped(c.env.STUDIO_DB, "sign_ups")) return c.json({ error: controls.REFUSALS.signUpsStopped }, 503);
      const origin = new URL(c.req.url).origin;
      if (controls.botCheckOn(c.env) && !(await controls.passedBotCheck(c.env, c.req.raw.headers, origin))) {
        return c.json({ error: controls.REFUSALS.botCheck }, 403);
      }
      return next();
    },
    // After the bot check, so only people use up what everyone shares.
    rateLimit(SIGN_UP_RATE_LIMITS.all, studioDb),
    async (c) => {
      const parsed = EmailSchema.safeParse(await body(c));
      if (!parsed.success) return badEmail(c);
      await afterAnswer(c, answerByEmail(c.env, parsed.data.email, new URL(c.req.url).origin));
      return c.json({ ok: true }, 202);
    },
  );

  // --- An account that was made before addresses had to be confirmed ---

  router.post("/api/me/email/start", withSchema, rateLimit(SIGN_UP_RATE_LIMITS.confirm, studioDb), async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can confirm an address" } }, 403);
    const { userId, email } = resolved.caller;
    const db = c.env.STUDIO_DB;
    if (!controls.verifiedEmailRequired(c.env) || (await controls.hasVerifiedEmail(db, userId))) return c.json({ ok: true, needed: false });
    if (!controls.canSendEmail(c.env)) return c.json({ error: controls.REFUSALS.noEmail }, 503);
    const { limit, windowSeconds } = effectiveRateLimit(PER_ACCOUNT, c.env.PX_RATE_LIMITS);
    const asked = await hitRateLimit(db, await rateLimitStorageKey(PER_ACCOUNT.bucket, userId), limit, windowSeconds);
    if (!asked.allowed) return c.json({ error: { code: "RATE_LIMITED", message: "You asked for many codes. Wait an hour, then ask again." } }, 429);
    await controls.sendCode(c.env, controls.normalizeEmail(email), controls.accountKey(userId, email));
    return c.json({ ok: true }, 202);
  });

  router.post("/api/me/email/confirm", withSchema, async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can confirm an address" } }, 403);
    const parsed = CodeSchema.safeParse(await body(c));
    const { userId, email } = resolved.caller;
    if (!parsed.success || !(await controls.useCode(c.env, controls.accountKey(userId, email), parsed.data.code))) {
      return c.json({ error: controls.REFUSALS.code }, 403);
    }
    await c.env.STUDIO_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ? AND "email" = ?').bind(userId, email).run();
    return c.json({ ok: true });
  });

  // --- Operators (PX_PLATFORM_OPERATORS) ---

  router.get("/api/admin/sign-up", (c) =>
    asOperator(c, async () => {
      const db = c.env.STUDIO_DB;
      await controls.deleteExpired(db);
      const [list, switches] = await db.batch([
        db.prepare("SELECT email, state, created_at AS createdAt, expires_at AS expiresAt FROM studio_sign_up_list ORDER BY created_at LIMIT 1000"),
        db.prepare("SELECT name, stopped_at AS stoppedAt, stopped_by AS stoppedBy FROM studio_switches"),
      ]);
      const log = await queryStudioAuditLogs(db, { orgId: OPERATOR_LOG, limit: 100 });
      const people = (list?.results ?? []) as Array<{ email: string; state: string }>;
      return c.json({
        settings: {
          inviteOnly: controls.inviteOnly(c.env),
          verifiedEmail: controls.verifiedEmailRequired(c.env),
          botCheck: controls.botCheckOn(c.env),
          canSendEmail: controls.canSendEmail(c.env),
          terms: termsSettings(c.env).state,
        },
        stopped: switches?.results ?? [],
        waiting: people.filter((p) => p.state === "waiting"),
        invited: people.filter((p) => p.state === "invited"),
        usage: await usageOverview(db, c.env),
        openDeletions: await openDeletions(db),
        log: log.map(({ ts, actorId, action }) => ({ at: ts, by: actorId, action })),
      });
    }),
  );

  router.post("/api/admin/sign-up/invite", (c) =>
    asOperator(c, async (caller) => {
      const parsed = EmailSchema.safeParse(await body(c));
      if (!parsed.success) return badEmail(c);
      const { email } = parsed.data;
      const expiresAt = controls.inDays(controls.INVITED_DAYS);
      const invite = c.env.STUDIO_DB.prepare(
        `INSERT INTO studio_sign_up_list (email, state, created_at, expires_at) VALUES (?1, 'invited', ?2, ?3)
         ON CONFLICT(email) DO UPDATE SET state = 'invited', expires_at = ?3`,
      ).bind(email, new Date().toISOString(), expiresAt);
      await recorded(c, caller, "operator.invite", [invite]);
      const text = `You are invited to Tangebricks Studio. Create your account with this address at ${new URL(c.req.url).origin}/sign-in\n\nThe invitation is open for ${controls.INVITED_DAYS} days.`;
      const emailed = await controls.sendEmail(c.env, email, "You are invited to Tangebricks Studio", text);
      return c.json({ email, expiresAt, emailed }, 201);
    }),
  );

  router.post("/api/admin/sign-up/remove", (c) =>
    asOperator(c, async (caller) => {
      const parsed = EmailSchema.safeParse(await body(c));
      if (!parsed.success) return badEmail(c);
      const remove = c.env.STUDIO_DB.prepare("DELETE FROM studio_sign_up_list WHERE email = ?").bind(parsed.data.email);
      return c.json({ removed: (await recorded(c, caller, "operator.remove_from_list", [remove])) > 0 });
    }),
  );

  router.put("/api/admin/switches/:name", (c) =>
    asOperator(c, async (caller) => {
      const name = c.req.param("name");
      if (name !== "sign_ups" && name !== "deploys") return c.json({ error: { code: "NOT_FOUND", message: "There is no such switch" } }, 404);
      const parsed = SwitchSchema.safeParse(await body(c));
      if (!parsed.success) return invalid(c, 'Send {"stopped": true} or {"stopped": false}.');
      const db = c.env.STUDIO_DB;
      const change = parsed.data.stopped
        ? db
            .prepare("INSERT OR IGNORE INTO studio_switches (name, stopped_at, stopped_by) VALUES (?, ?, ?)")
            .bind(name, new Date().toISOString(), caller.userId)
        : db.prepare("DELETE FROM studio_switches WHERE name = ?").bind(name);
      await recorded(c, caller, `operator.${parsed.data.stopped ? "stop" : "start"}_${name}`, [change]);
      return c.json({ name, stopped: parsed.data.stopped });
    }),
  );

  router.route("/", createSuspensionRoutes());
  router.route("/", createRestoreRoutes());
  router.route("/", createAccountDeletionRoutes());
  router.route("/", createKeyRoutes());
  router.route("/", createDataExportRoutes());
  router.route("/", createTermsRoutes());
  router.route("/", createPasswordRoutes());

  // Story 16.8: goes on with deletions that could not be finished at once, whoever began them.
  router.post("/api/admin/deletions/finish", (c) =>
    asOperator(c, async (caller) => {
      const { left, cloudflareNotConfirmed } = await finishOpenDeletions(c.env, { sandboxPlatformFor: (project) => studioSandboxPlatformFor(c.env, project) });
      await recorded(c, caller, "operator.finish_deletions", [], { details: { left, cloudflareNotConfirmed } });
      return c.json({ finished: left === 0, left, cloudflareNotConfirmed }, left === 0 ? 200 : 202);
    }),
  );
  return router;
}
