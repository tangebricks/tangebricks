import { TURNSTILE_ACTION, allowedOrigins } from "./env.ts";
import type { TrialEnv } from "./env.ts";
import { readJson } from "./http.ts";

/** Asks Cloudflare Turnstile whether this token is a real, unused pass from our own page. Any doubt is a no. */
export async function passedBotCheck(env: TrialEnv, token: string, ip: string): Promise<boolean> {
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(10_000),
    });
    const answer = (await readJson(response)) as { success?: unknown; hostname?: unknown; action?: unknown } | null;
    return (
      response.ok &&
      answer?.success === true &&
      answer.action === TURNSTILE_ACTION &&
      allowedOrigins(env).some((origin) => new URL(origin).hostname === answer.hostname)
    );
  } catch {
    return false;
  }
}
