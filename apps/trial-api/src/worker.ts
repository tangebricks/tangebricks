// The trial backend's HTTP interface. README.md documents it for the Try page.
import { addressGroup, addressHash, hex } from "./address.ts";
import { CLOUDFLARE_TERMS, TRIAL_TERMS_VERSION, TURNSTILE_ACTION, allowedOrigins, log, trialsOn } from "./env.ts";
import type { TrialEnv } from "./env.ts";
import { TEMPLATES } from "./trial-do.ts";
import type { TemplateId } from "./trial-do.ts";

export { TrialDO } from "./trial-do.ts";
export { TrialGateDO } from "./gate-do.ts";

const MAX_BODY = 4096;

type Refusal =
  | "trials_off"
  | "bad_request"
  | "terms_not_accepted"
  | "terms_changed"
  | "origin_not_allowed"
  | "bot_check_failed"
  | "address_limit"
  | "hourly_limit"
  | "key_used"
  | "unavailable"
  | "not_found"
  | "not_ready"
  | "app_unreachable";
const REFUSALS: Record<Refusal, [status: number, message: string]> = {
  trials_off: [503, "Trials are switched off right now."],
  bad_request: [400, "The request is not one this service understands."],
  terms_not_accepted: [400, "Accept the trial terms and Cloudflare's terms and privacy policy to start a trial."],
  terms_changed: [409, "The trial terms have changed. Load the page again to read them."],
  origin_not_allowed: [403, "This page may not use this service."],
  bot_check_failed: [403, "The bot check did not pass. Please try it again."],
  address_limit: [429, "You have started as many trials as one address may in an hour. Please try again later."],
  hourly_limit: [429, "Too many trials were started in the last hour. Please try again later."],
  key_used: [409, "That trial is over. Start again with a new session key."],
  unavailable: [503, "Trials are not available right now. Please try again later."],
  not_found: [404, "There is no such trial."],
  not_ready: [409, "The trial is not ready for this."],
  app_unreachable: [502, "The app did not answer. Please try again."],
};

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
function refuse(code: Refusal): Response {
  const [status, message] = REFUSALS[code];
  return json({ error: { code, message } }, status);
}

/** The body of a start, or why it is refused. Every field is checked against fixed values; an unknown field is refused. */
async function readStart(request: Request): Promise<{ template: TemplateId; turnstileToken: string } | Refusal> {
  if (Number(request.headers.get("content-length") ?? Infinity) > MAX_BODY) return "bad_request";
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await request.text()) as Record<string, unknown>;
  } catch {
    return "bad_request";
  }
  if (
    typeof body !== "object" ||
    body === null ||
    Object.keys(body).some((k) => !["template", "turnstileToken", "acceptCloudflareTerms", "acceptTrialTerms"].includes(k))
  )
    return "bad_request";
  const template = TEMPLATES.find((id) => id === body.template);
  const { turnstileToken } = body;
  if (!template || typeof turnstileToken !== "string" || turnstileToken.length < 1 || turnstileToken.length > 2048) return "bad_request";
  if (body.acceptCloudflareTerms !== true || typeof body.acceptTrialTerms !== "string") return "terms_not_accepted";
  if (body.acceptTrialTerms !== TRIAL_TERMS_VERSION) return "terms_changed";
  return { template, turnstileToken };
}

async function handle(request: Request, env: TrialEnv): Promise<Response> {
  const route = `${request.method} ${new URL(request.url).pathname}`;
  if (route === "GET /v1/config") {
    return json({
      enabled: trialsOn(env),
      templates: TEMPLATES,
      cloudflareTerms: CLOUDFLARE_TERMS,
      turnstile: { siteKey: env.TURNSTILE_SITE_KEY ?? "", action: TURNSTILE_ACTION },
    });
  }
  if (!["POST /v1/trial", "GET /v1/trial", "GET /v1/trial/codes", "POST /v1/trial/forget"].includes(route)) return refuse("not_found");

  // The session key: 32 random bytes the page made, in base64url. The trial is found by its hash.
  const sessionKey = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!sessionKey) return refuse(route === "POST /v1/trial" ? "bad_request" : "not_found");
  const name = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sessionKey)));
  const trial = env.TRIALS.get(env.TRIALS.idFromName(name));

  if (route === "POST /v1/trial") {
    if (!trialsOn(env)) return refuse("trials_off");
    const start = await readStart(request);
    if (typeof start === "string") return refuse(start);
    const ip = request.headers.get("cf-connecting-ip");
    const group = addressGroup(ip);
    if (!ip || !group) return refuse("unavailable");
    const result = await trial.start({ ...start, sessionKey, ip, address: await addressHash(env.TRIAL_SEAL_KEY!, group) });
    if (result.ok) return json(result.view, 202);
    log("refused", { reason: result.reason });
    return refuse(result.reason);
  }
  if (route === "GET /v1/trial") {
    const view = await trial.view(sessionKey);
    return view ? json(view) : refuse("not_found");
  }
  if (route === "GET /v1/trial/codes") {
    const result = await trial.codes(sessionKey);
    return result.ok ? json({ codes: result.codes }) : refuse(result.reason);
  }
  const result = await trial.forget(sessionKey);
  return result.ok ? json(result.view) : refuse(result.reason);
}

export default {
  async fetch(request: Request, env: TrialEnv): Promise<Response> {
    const origin = request.headers.get("origin");
    const allowed = origin !== null && allowedOrigins(env).includes(origin);
    let response: Response;
    if (request.method === "OPTIONS" && allowed) {
      response = new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "authorization, content-type",
          "access-control-max-age": "600",
        },
      });
    } else if (allowed || (origin === null && request.method === "GET")) {
      // The error is not logged as it is: only that there was one.
      response = await handle(request, env).catch(() => {
        log("internal_error");
        return refuse("unavailable");
      });
    } else response = refuse("origin_not_allowed");
    response.headers.set("cache-control", "no-store");
    response.headers.set("x-content-type-options", "nosniff");
    response.headers.set("referrer-policy", "no-referrer");
    response.headers.append("vary", "Origin");
    if (allowed) response.headers.set("access-control-allow-origin", origin!);
    return response;
  },
};
