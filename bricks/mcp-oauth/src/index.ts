import { Hono } from "hono";
import { registerConnectionRoutes } from "./connections.ts";
import { registerConsentRoutes } from "./consent.ts";
import type { McpOAuthEnv, McpOAuthRouteOptions } from "./http.ts";
import { registerTokenRoutes } from "./token-routes.ts";

export { MCP_OAUTH_AUTH_RATE_LIMIT, connectedAppsEnder, mcpOAuth, mcpOAuthIdentity } from "./middleware.ts";
export { ACCESS_TTL_MS, CODE_TTL_MS, GRANT_TTL_MS, MAX_GRANTS_PER_USER, REFRESH_TTL_MS } from "./grants.ts";
export type { Connection } from "./grants.ts";
export type { McpOAuthEnv, McpOAuthRouteOptions } from "./http.ts";

export function createMcpOAuthRoutes(options: McpOAuthRouteOptions): Hono<McpOAuthEnv> {
  const router = new Hono<McpOAuthEnv>();
  registerConsentRoutes(router, { audit: options.audit, signInPath: options.signInPath ?? "/" });
  registerTokenRoutes(router);
  registerConnectionRoutes(router, options);
  return router;
}
