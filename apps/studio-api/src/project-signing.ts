// Issue #218: the secrets Studio derives for one project from its root PX_TELEMETRY_SECRET, and the answer when it has none.
import { deriveProjectSecret } from "@tangebricks/telemetry";
import type { ProjectSecretPurpose } from "@tangebricks/telemetry";

/** The HMAC key shared with deployed workers' /__px routes. No source fallback: a missing key fails the request. */
export function requireTelemetrySecret(env: { PX_TELEMETRY_SECRET?: string }): string {
  const secret = env.PX_TELEMETRY_SECRET;
  if (!secret || secret.trim().length === 0) {
    throw new Error("Missing required secret PX_TELEMETRY_SECRET");
  }
  return secret;
}

/**
 * Project `project`'s derived secret for `purpose` (story 1.17), from Studio's root PX_TELEMETRY_SECRET; null when Studio
 * has no root secret (never BETTER_AUTH_SECRET or another fallback). Studio signs and verifies everything for a project
 * with that project's derived secret only: the root secret itself never goes on the wire or into a worker's env.
 */
export async function studioProjectSecret(env: { PX_TELEMETRY_SECRET?: string }, project: string, purpose: ProjectSecretPurpose): Promise<string | null> {
  const root = env.PX_TELEMETRY_SECRET;
  if (typeof root !== "string" || root.trim().length === 0) return null;
  return deriveProjectSecret(root, project, purpose);
}

/** As studioProjectSecret, but a missing root secret fails the request (the in-process run paths). */
export async function requireProjectSecret(env: { PX_TELEMETRY_SECRET?: string }, project: string, purpose: ProjectSecretPurpose): Promise<string> {
  return deriveProjectSecret(requireTelemetrySecret(env), project, purpose);
}

/**
 * The env bindings an in-process Studio run gets for its project (story 1.17), as a deployed worker of that project would:
 * the derived control-plane secret (under the PX_TELEMETRY_SECRET name), the derived webhook secret and the project id.
 * Never the root secret.
 */
export async function projectWorkerSecretBindings(env: { PX_TELEMETRY_SECRET?: string }, project: string): Promise<Record<string, string>> {
  return {
    PX_PROJECT_ID: project,
    PX_TELEMETRY_SECRET: await requireProjectSecret(env, project, "control-plane"),
    PX_TELEMETRY_WEBHOOK_SECRET: await requireProjectSecret(env, project, "telemetry-webhook"),
  };
}

export const signingSecretNotConfigured = () =>
  Response.json(
    {
      error: {
        code: "NOT_CONFIGURED",
        message: "Studio has no PX_TELEMETRY_SECRET, so it cannot sign the request; nothing was read or written.",
      },
    },
    { status: 503 },
  );
