// Story 14.10: OAuth sign-in for /mcp is in an app only when its blueprint lists the brick, and never half of it.
import { expect, test } from "vitest";
import { assemble } from "../src/index.ts";
import { catalog } from "../catalog.generated.ts";
import { MCP_OAUTH_BLUEPRINT } from "../../../test/support/blueprints.ts";

const assembled = (blueprint: unknown, from: typeof catalog = catalog) => {
  const result = assemble(blueprint, from);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.files;
};
const without = { ...MCP_OAUTH_BLUEPRINT, project: "plain-app", bricks: MCP_OAUTH_BLUEPRINT.bricks.filter((brick) => brick !== "mcp-oauth") };
const isOAuthLine = (line: string) => /oauth|well-known/i.test(line);

test("an app without the brick is the app a catalog without the brick makes, file for file", () => {
  const { "mcp-oauth": _gone, ...bricks } = catalog.bricks;
  const files = assembled(without);
  expect(files).toEqual(assembled(without, { ...catalog, bricks }));
  for (const [path, text] of Object.entries(files)) expect(text.split("\n").filter(isOAuthLine), path).toEqual([]);
});

test("with the brick, the entry differs from that app by lines that name it, and by nothing else in /mcp", () => {
  const entryOf = (files: Record<string, string>) => files["src/index.ts"]!;
  const plain = entryOf(assembled(without));
  const full = entryOf(assembled(MCP_OAUTH_BLUEPRINT));
  expect(full).toContain('app.get("/.well-known/oauth-protected-resource/mcp", (c) => mcpOAuth.metadata(c.req.raw));');
  expect(full).toContain('app.get("/.well-known/oauth-authorization-server", (c) => mcpOAuth.metadata(c.req.raw));');
  const mcpLine = (entry: string) => entry.split("\n").find((line) => line.startsWith('app.all("/mcp"'));
  expect(mcpLine(full)!.replace(" oauth: mcpOAuth,", "")).toBe(mcpLine(plain));
});

test("the brick is refused in an app that has no /mcp to sign in to", () => {
  const result = assemble({ ...MCP_OAUTH_BLUEPRINT, bricks: MCP_OAUTH_BLUEPRINT.bricks.filter((brick) => brick !== "public-api-keys") }, catalog);
  expect(result.ok).toBe(false);
});
