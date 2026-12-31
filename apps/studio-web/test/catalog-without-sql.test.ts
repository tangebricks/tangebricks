import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG, computeStudioValidationIssues, createEmptyBlueprintState } from "../src/types.ts";

// Story 14.15: the catalog in the browser has no migrations, so a rule about their columns can't be checked there.
describe("a brick that leaves a column out of its privacy export", () => {
  it.each(["multi-workspace", "mcp-oauth"])("%s is no issue for it", (id) => {
    const needed = ["core-auth", "multi-workspace", "public-api-keys", "audit-trail"];
    const state = {
      ...createEmptyBlueprintState("no-sql"),
      bricks: [...new Set([...needed, id])].map((brick) => ({
        id: brick,
        config: (brick === "core-auth" ? { authProfile: "paid" } : {}) as Record<string, string>,
      })),
    };
    const messages = computeStudioValidationIssues(state, DEFAULT_CATALOG, []).map((issue) => issue.message);
    expect(messages.filter((message) => message.includes("out of the export") && message.startsWith(id))).toEqual([]);
  });
});
