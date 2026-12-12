import { studioDeployClientMode } from "../deploy-client.ts";
import type { StudioDeployClientEnv } from "../deploy-client.ts";

// Story 11.20 (R16): the fake deploy client's test hooks: a token Re-check's `simulatedStatus` (the check's answer made
// up) and a drift check's `simulateOutOfBand` (a change made to the fake account behind Studio's back). They mean
// something only to the fake, which runs in tests and local development (PX_DEPLOY_CLIENT=fake, refused elsewhere). A
// Studio on the real client refuses a request that carries one, so no caller can believe a made-up answer was honoured.
// The raw body is read, before any schema: a malformed hook is refused too, never dropped by validation and ignored.

export const SIMULATION_HOOK_REFUSED = "SIMULATION_HOOK_REFUSED";

/** The `simulate*` keys of a raw request body (none for anything but a plain object). */
export function simulationHookKeys(body: unknown): string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  return Object.keys(body).filter((key) => /^simulate/i.test(key));
}

/** The refusal for a raw body carrying a test hook outside the fake deploy client, or null when it may go on. */
export function simulationHookRefusal(
  env: StudioDeployClientEnv | undefined,
  body: unknown,
): { error: { code: typeof SIMULATION_HOOK_REFUSED; message: string } } | null {
  const keys = simulationHookKeys(body);
  if (keys.length === 0 || studioDeployClientMode(env) === "fake") return null;
  return {
    error: {
      code: SIMULATION_HOOK_REFUSED,
      message: `${keys.map((k) => `"${k}"`).join(", ")}: test hooks of the fake deploy client, refused outside Studio's test and development environments.`,
    },
  };
}
