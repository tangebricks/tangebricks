import type { TrialDO } from "./trial-do.ts";
import type { TrialGateDO } from "./gate-do.ts";

interface Namespace<T> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): Rpc<T>;
}
/** The methods of a Durable Object as its stub gives them: each answers a promise. */
type Rpc<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

export interface TrialEnv {
  TRIALS: Namespace<Pick<TrialDO, "start" | "view" | "codes" | "forget">>;
  GATE: Namespace<Pick<TrialGateDO, "reserve">>;
  TEMPLATES: { fetch(request: Request): Promise<Response> };
  TRIALS_ENABLED?: string;
  TRIALS_PER_HOUR?: string;
  TRIALS_PER_ADDRESS_PER_HOUR?: string;
  ALLOWED_ORIGINS?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  TRIAL_SEAL_KEY?: string;
}

/** What the visitor must accept before an account is made; also sent to Cloudflare as what they accepted. */
export const CLOUDFLARE_TERMS = {
  termsOfService: "https://www.cloudflare.com/terms/",
  privacyPolicy: "https://www.cloudflare.com/privacypolicy/",
} as const;

/**
 * The version of our own terms for trials (apps/trial-web/src/legal.ts), recorded with each acceptance. The page sends the
 * version it showed, and a start with any other is refused: what is recorded is what the visitor could read.
 */
export const TRIAL_TERMS_VERSION = "2027-01-01";

export const TURNSTILE_ACTION = "start-trial";

export const allowedOrigins = (env: TrialEnv): string[] =>
  (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => /^https?:\/\/[^/*]+$/.test(origin));

/** A limit from the settings: a whole number from 1 to 1000. Anything else is null, and the caller refuses. */
export const limitOf = (value: string | undefined): number | null => (/^[1-9]\d{0,2}$|^1000$/.test(value ?? "") ? Number(value) : null);

/** Whether new trials may start: the switch is on and everything a safe trial needs is set. */
export function trialsOn(env: TrialEnv): boolean {
  return (
    env.TRIALS_ENABLED === "true" &&
    (env.TRIAL_SEAL_KEY ?? "").length >= 32 &&
    Boolean(env.TURNSTILE_SECRET_KEY) &&
    allowedOrigins(env).length > 0 &&
    limitOf(env.TRIALS_PER_HOUR) !== null &&
    limitOf(env.TRIALS_PER_ADDRESS_PER_HOUR) !== null
  );
}

/** One log line. The fields are fixed words and numbers, so no secret, address or answer can be passed in by accident. */
export function log(
  event: "refused" | "started" | "step_failed" | "ready" | "ended" | "internal_error",
  fields: { trial?: string; reason?: string; step?: string; status?: number; codes?: number[] } = {},
): void {
  console.log(JSON.stringify({ event, ...fields }));
}
