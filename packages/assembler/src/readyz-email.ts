/**
 * Story 4.27: the `email` field of the generated `/readyz`. When an enabled, in-process brick provides
 * `transactional-email` with its `transactionalEmail` export (omnichannel-outbound), `/readyz` shows what that export's
 * `readiness(env)` says: the provider, whether mail is delivered, a warning when it only reaches the outbox, or the name
 * of the problem. It is shown, never counted: the outbox is a valid state (locally, in previews), so `ok`, `checks` and
 * the status code do not depend on it. An app without such a brick gets no `email` field.
 */
export const EMAIL_CAPABILITY = "transactional-email";
export const EMAIL_EXPORT = "transactionalEmail";

interface ProviderBrick {
  manifest: {
    provides: readonly string[];
    isolation?: string;
    worker: { package: string; capabilityExports?: Readonly<Record<string, readonly string[]>> };
  };
}

/** The package whose `transactionalEmail` the generated `/readyz` asks, if any. */
export function emailReadinessPackage(ordered: readonly ProviderBrick[]): string | undefined {
  const provider = ordered.find((b) => b.manifest.provides.some((p) => (p.includes("@") ? p.slice(0, p.indexOf("@")) : p) === EMAIL_CAPABILITY));
  if (!provider || provider.manifest.isolation === "dispatch") return undefined;
  return (provider.manifest.worker.capabilityExports?.[EMAIL_CAPABILITY] ?? []).includes(EMAIL_EXPORT) ? provider.manifest.worker.package : undefined;
}

/** The generated `/readyz` lines that compute `email` (or none), and the spread that adds it to the answer. */
export function readyzEmailLines(withEmail: boolean): { compute: string[]; field: string } {
  if (!withEmail) return { compute: [], field: "" };
  return {
    compute: [
      "  // Story 4.27: how sign-in email goes out. Shown, never counted: the outbox is a valid state, so ok and the status code ignore it.",
      "  let email: unknown;",
      "  try {",
      `    email = (${EMAIL_EXPORT} as { readiness?: (env: unknown) => unknown }).readiness?.(envObj);`,
      "  } catch {",
      '    email = { provider: "unknown", delivered: false, problem: "EMAIL_STATUS_ERROR" };',
      "  }",
    ],
    field: ", ...(email ? { email } : {})",
  };
}
