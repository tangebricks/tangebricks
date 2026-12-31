// Story 16.9: a forgotten password (password.ts). Both routes need no session, so neither says anything about an account.
// Changing it while signed in is Better Auth's own POST /api/auth/change-password, with the rules of password.ts.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { effectiveRateLimit, hitRateLimit, rateLimit, rateLimitClientIp, rateLimitIpKey, rateLimitStorageKey } from "@tangebricks/sdk";
import type { RateLimitRule } from "@tangebricks/sdk";
import { studioDb } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { answerForgotten, setForgotten } from "../password.ts";
import { PASSWORD_LENGTH, REFUSALS, botCheckOn, canSendEmail, passedBotCheck } from "../sign-up-controls.ts";
import { afterAnswer } from "./sign-up.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;

/** Each sends an email or tries a code, so they fail closed. PX_RATE_LIMITS changes the numbers. */
const LIMITS = {
  ip: { bucket: "forgot-password-ip", limit: 10, windowSeconds: 3600, key: "ip", failClosed: true },
  address: { bucket: "forgot-password-address", limit: 6, windowSeconds: 3600, key: "field:email", failClosed: true },
  addressDay: { bucket: "forgot-password-address-day", limit: 12, windowSeconds: 86400, key: "field:email", failClosed: true },
  all: { bucket: "forgot-password-all", limit: 1000, windowSeconds: 86400, key: "global", failClosed: true },
  // Per network address only: with a limit per account, a stranger could use up the owner's tries. Each request's code allows five.
  reset: { bucket: "reset-password-ip", limit: 20, windowSeconds: 3600, key: "ip", failClosed: true },
} satisfies Record<string, RateLimitRule>;
/** For one address from one network: less than the address may have, so one stranger does not use it up. */
const ONE_ASKER = { bucket: "forgot-password-asker", limit: 3, windowSeconds: 3600, key: "ip" } satisfies RateLimitRule;

const email = z.string().trim().toLowerCase().email().max(255);
const ForgotSchema = z.object({ email });
const ResetSchema = z.object({ email, request: z.string().max(100), code: z.string().max(20), newPassword: z.string().max(1000) });

const invalid = (c: Ctx, message: string) => c.json({ error: { code: "INVALID_PASSWORD_REQUEST", message } }, 400);

export function createPasswordRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  router.use("/api/password/*", async (c, next) => {
    if (!canSendEmail(c.env))
      return c.json(
        { error: { code: "PASSWORD_EMAIL_NOT_SET", message: "This Studio cannot send email, so it cannot set a new password. Ask its operator." } },
        503,
      );
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    return next();
  });

  router.post(
    "/api/password/forgot",
    rateLimit(LIMITS.ip, studioDb),
    async (c, next) => {
      if (botCheckOn(c.env) && !(await passedBotCheck(c.env, c.req.raw.headers, new URL(c.req.url).origin))) return c.json({ error: REFUSALS.botCheck }, 403);
      return next();
    },
    // After the bot check and with a real address, so that nobody uses up what an address, or everyone, may ask for with nothing.
    async (c, next) => {
      const parsed = ForgotSchema.safeParse(
        await c.req.raw
          .clone()
          .json()
          .catch(() => null),
      );
      if (!parsed.success) return invalid(c, "Give a valid email address.");
      const { limit, windowSeconds } = effectiveRateLimit(ONE_ASKER, c.env.PX_RATE_LIMITS);
      // With Studio's own secret, as studioDb does for the others.
      const asker = JSON.stringify(["rate-limit", c.env.BETTER_AUTH_SECRET ?? "", rateLimitIpKey(rateLimitClientIp(c.req.raw.headers)), parsed.data.email]);
      const asked = await hitRateLimit(c.env.STUDIO_DB, await rateLimitStorageKey(ONE_ASKER.bucket, asker), limit, windowSeconds);
      return asked.allowed ? next() : c.json({ error: { code: "RATE_LIMITED", message: "You asked for many codes. Wait an hour, then ask again." } }, 429);
    },
    rateLimit(LIMITS.address, studioDb),
    rateLimit(LIMITS.addressDay, studioDb),
    rateLimit(LIMITS.all, studioDb),
    async (c) => {
      const parsed = ForgotSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return invalid(c, "Give a valid email address.");
      // Goes back with the code: a stranger who asks for the same address has another one.
      const request = crypto.randomUUID();
      await afterAnswer(c, answerForgotten(c.env, parsed.data.email, request));
      return c.json({ ok: true, request }, 202);
    },
  );

  router.post("/api/password/reset", rateLimit(LIMITS.reset, studioDb), async (c) => {
    const parsed = ResetSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return invalid(c, 'Send {"email": "...", "request": "...", "code": "...", "newPassword": "..."}.');
    // Before the code: what would fail anyway may not use it up.
    const { length } = parsed.data.newPassword;
    if (length < PASSWORD_LENGTH.min || length > PASSWORD_LENGTH.max) return c.json({ error: REFUSALS.password }, 400);
    const finish = await setForgotten(c.env, { ...parsed.data, requestId: parsed.data.request, request: c.req.raw });
    if (!finish) return c.json({ error: REFUSALS.code }, 403);
    await afterAnswer(c, finish());
    return c.json({ ok: true });
  });
  return router;
}
