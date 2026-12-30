// Story 3.1 (moved here in story 11.2 so compose, which runs in workerd, shares it with bundleWorker): whether a project
// deploys in public mode. Pure: no file system, no bundler.

/** Thrown when a project would be deployed in public mode with the header-trusting stub identity. */
export class PublicModeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicModeRefusedError";
  }
}

/**
 * Whether a project deploys in public mode: by default exactly when its identity is a real guard. Asking for public mode
 * with the stub identity is refused, as is a project that ships static assets with the stub (they would be served to anyone).
 */
export function resolvePublicMode(identity: string, requested: boolean | undefined, hasAssets: boolean): boolean {
  const real = identity !== "stub";
  if (requested === true && !real)
    throw new PublicModeRefusedError('public mode needs a real identity guard: identity "stub" trusts a request header, so it stays behind the access key');
  if (hasAssets && !real)
    throw new PublicModeRefusedError(
      'static assets are served without the access key, so they need a real identity guard: identity "stub" cannot ship a public/ folder',
    );
  return requested ?? real;
}

/**
 * Story 14.10: whether an assembled entry (src/index.ts) offers OAuth sign-in for its /mcp, so that the gate has to let its
 * two metadata documents through. Both ways to build a deploy (bundleWorker and the kit's compose) ask this.
 */
export function offersMcpOAuth(entrySource: string): boolean {
  return entrySource.includes('app.get("/.well-known/oauth-protected-resource/mcp"');
}
