// Issue #218: which saved Cloudflare token a project without a deploy target may use, moved from index.ts.
import { isUsableDeployToken } from "../security/token-vault.ts";
import type { DeployTokenStatus } from "../security/token-vault.ts";

/**
 * Story 2.14: whether an org token may become a project's deploy target when the project has none. An analytics-only
 * token (scopes carry "analytics:read" and nothing else outside "analytics:"), saved from the Connected screen, never
 * does; a token with empty or other scopes stays eligible, as before.
 */
export function isDeployFallbackToken(token: {
  status: DeployTokenStatus;
  scopes: string[];
  pending?: true;
  lastVerifiedAt: string | null;
  lastCheck: unknown;
}): boolean {
  // A check time without a check result is from a version that also gave one to tokens it had not checked.
  if (!isUsableDeployToken(token) || !token.lastVerifiedAt || !token.lastCheck) return false;
  const analyticsOnly = token.scopes.includes("analytics:read") && token.scopes.every((scope) => scope.startsWith("analytics:"));
  return !analyticsOnly;
}
