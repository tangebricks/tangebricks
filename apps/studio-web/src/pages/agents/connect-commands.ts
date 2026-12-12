import type { AgentScope } from "../../api.ts";
import type { StudioOrgRole } from "../../types.ts";

// Story 11.14: what the Connect an agent sheet shows once a token is issued, as pure functions. The commands carry the
// token itself (it is the only time it can be shown), so they live only in the sheet's state while it is open.

/** The name Studio registers with the agent's MCP client. */
const SERVER_NAME = "tangebricks";

/** Studio's MCP address: this Studio's origin plus /mcp. */
export function studioMcpUrl(base: string): string {
  return new URL("/mcp", base).href;
}

/** The Claude Code command that adds Studio with the token. */
export function claudeCodeCommand(mcpUrl: string, token: string): string {
  return `claude mcp add --transport http ${SERVER_NAME} ${mcpUrl} --header "Authorization: Bearer ${token}"`;
}

/** An MCP client configuration (.mcp.json) that adds Studio with the token. */
export function mcpClientConfig(mcpUrl: string, token: string): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

/**
 * The scopes the signed-in person may give an agent that acts for them: the token acts for its issuer, and the server
 * holds a token to its member's role at every call, so an owner or admin may give any scope (only they open the sheet).
 * Anyone else gives none.
 */
export function grantableScopes(role: StudioOrgRole | null): AgentScope[] {
  return role === "owner" || role === "admin" ? ["read", "edit", "deploy", "connect"] : [];
}
