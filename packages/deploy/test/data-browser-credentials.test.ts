// Story 14.15: the data browser leaves out the credentials the bricks' own tables hold. Every brick's tables are read, so a
// new brick's credential column fails here until it is hidden or listed below as harmless.
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { discoverBrowsableTables, isSecretColumnName } from "../src/worker/data-browser.ts";

const db = (env as unknown as { DB: D1Like }).DB;

const LOOKS_LIKE_A_CREDENTIAL =
  /(^|_)(token|secret|password|hash|verifier|nonce|cipher\w*|sealed|credentials?|stamp|private|otp|pin|headers)(_|$)|^(code|state)$/i;
/** Columns whose name looks like one and whose value is none: times, counts, addresses and kinds. */
const HARMLESS = [
  "ai_generation_logs.completion_tokens",
  "ai_generation_logs.prompt_tokens",
  "oauth_tokens.access_token_expires_at",
  "oauth_tokens.refresh_token_expires_at",
  "oauth_tokens.token_type",
  "sso_connections.token_endpoint",
  "docp_chunks.token_count",
  "wh_endpoints.previous_secret_expires_at",
  // Which check a provider's signature gets, by name.
  "wh_subscriptions.verifier",
];

test("no table of a brick shows a column that holds a credential", async () => {
  const shown: string[] = [];
  let tables = 0;
  for (const { manifest, files } of Object.values(catalog.bricks)) {
    for (const path of manifest.migrations) await applyMigration(db, files[path]!);
  }
  for (const table of await discoverBrowsableTables(db)) {
    tables += 1;
    for (const column of table.columns) if (LOOKS_LIKE_A_CREDENTIAL.test(column.name)) shown.push(`${table.tableName}.${column.name}`);
  }
  expect(tables).toBeGreaterThan(60);
  expect(shown.filter((name) => !HARMLESS.includes(name))).toEqual([]);
});

// A deployed app is not told which columns a brick marks as secret (nothing sets PX_SECRET_COLUMNS), so a mark is only as
// good as the names its data browser hides by itself.
test("a deployed app hides every column a brick marks as secret without being told", () => {
  const marked = Object.values(catalog.bricks).flatMap(({ manifest }) => [
    ...Object.entries((manifest as { config?: Record<string, { secret?: boolean }> }).config ?? {}).flatMap(([name, setting]) =>
      setting?.secret ? [name] : [],
    ),
    ...(manifest.nodes ?? []).flatMap((node) => (node as { secretFields?: string[] }).secretFields ?? []),
  ]);
  expect(marked.filter((name) => !isSecretColumnName(name))).toEqual([]);
});
