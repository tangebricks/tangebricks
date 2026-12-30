// Issue #218: who a write is recorded as, and the `author` a body may carry, moved from index.ts.
import { z } from "zod";
import type { StudioCaller } from "./auth.ts";
import type { AuthorAttribution } from "./blueprint-do.ts";

export const AuthorSchema = z.strictObject({
  type: z.enum(["human", "agent"]),
  id: z.string().min(1).max(128),
  client: z.string().min(1).max(128).optional(),
  onBehalfOf: z.string().min(1).max(128).optional(),
});

/**
 * The author of a write is always the verified caller: the session user, or the MCP token (on behalf of its user).
 * A body `author` or an `x-mcp-client-*` header can never set it (story 0.15).
 */
export function resolveEffectiveAuthor(caller: StudioCaller): AuthorAttribution {
  return caller.author;
}
