import { isProductionEnvironment, pxEnvironment } from "@tangebricks/sdk";

/**
 * Story 4.19: the local-only switch that prints each emailed sign-in code to the terminal, so a fresh app signs in under
 * `npm run dev` without reading the outbox. `npm create @tangebricks` writes it into `.dev.vars` only: never into
 * wrangler.jsonc or `.dev.vars.example`, so a deployed Worker does not have it. It is also ignored when
 * `PX_ENVIRONMENT` is production. Unset (or any value but "true" or "1"), nothing about a code is ever logged.
 *
 * The name is spelled in parts on purpose: eject lists every quoted `PX_*` name in an app's sources as a setting in
 * `.dev.vars.example` and the README, with advice to set it under `vars` in production. This one must never be.
 */
export const DEV_PRINT_SIGNIN_CODES_ENV = ["PX", "DEV", "PRINT", "SIGNIN", "CODES"].join("_");

/** Whether this env asks for sign-in codes in the terminal. */
export function devPrintsSignInCodes(env: unknown): boolean {
  const value = env && typeof env === "object" ? (env as Record<string, unknown>)[DEV_PRINT_SIGNIN_CODES_ENV] : undefined;
  if (typeof value !== "string" || !["true", "1"].includes(value.trim().toLowerCase())) return false;
  return !isProductionEnvironment(pxEnvironment(env));
}

/** Prints `Sign-in code for <email>: <code>` once, only when the local switch is on. */
export function printDevSignInCode(env: unknown, email: string, code: string): void {
  if (devPrintsSignInCodes(env)) console.info(`Sign-in code for ${email}: ${code}`);
}
