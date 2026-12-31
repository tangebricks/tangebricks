import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { stubWorkspaceContext } from "../bricks/multi-workspace/test/support/stub-workspace-context.ts";
import membership from "../bricks/multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/public-api-keys/brick.manifest.json";
import migration1 from "../bricks/public-api-keys/migrations/0001_public_api_keys.sql?raw";
import migration2 from "../bricks/public-api-keys/migrations/0002_key_role_and_creator.sql?raw";
import migration3 from "../bricks/public-api-keys/migrations/0003_key_idempotency.sql?raw";
import migration4 from "../bricks/public-api-keys/migrations/0004_key_membership.sql?raw";
import { ApiKeyService, createApiKeyRoutes } from "../bricks/public-api-keys/src/index.ts";
import type { ApiKeyEnv } from "../bricks/public-api-keys/src/middleware.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as D1Like;
const WS = "ws_declared";

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["key_api_keys", "mw_invites", "mw_members", "mw_workspaces", "px_rate_limits"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration1, migration2, migration3, migration4, membership, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Acme', 'ann')").bind(WS).run();
  for (const [user, role] of [
    ["ann", "owner"],
    ["bob", "admin"],
  ])
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS, user, role).run();
});

it("every route takes and answers what the manifest declares", async () => {
  const newKey = "a new key has its maker, was not used and is not stopped";
  const declared = declaredRoutes(manifest, {
    unseen: {
      "POST /api-keys 201 answer.key.created_by: null": newKey,
      "POST /api-keys 201 answer.key.last_used_at: string": newKey,
      "POST /api-keys 201 answer.key.stopped_reason: string": newKey,
      "POST /api-keys 200 answer.key.created_by: null": "a repeat is answered to the key's own maker only",
      "POST /api-keys 200 answer.key.stopped_reason: string": "a repeat of a key that is stopped is refused",
    },
  });
  declared.sameAs(createApiKeyRoutes());
  const app = new Hono<ApiKeyEnv>();
  app.use("*", stubWorkspaceContext);
  app.route("/", createApiKeyRoutes());
  const call = declared.sender(app, { DB: db });
  const ann = { "x-workspace-id": WS, "x-test-user": "ann" };
  const bob = { "x-workspace-id": WS, "x-test-user": "bob", "x-test-role": "admin" };

  await call("POST /api-keys", ann, { body: { name: "Plain" } });
  const full = { name: "Full", scopes: ["read"], expiresDays: 30, role: "admin" };
  const once = { ...bob, "idempotency-key": "declared-routes-1" };
  const made = await call("POST /api-keys", once, { body: full });
  await call("POST /api-keys", once, { body: full });
  await new ApiKeyService(db).touch(WS, made.key.id);
  await call("POST /api-keys", once, { body: full });
  // A repeat of a key that does not expire.
  const second = { ...bob, "idempotency-key": "declared-routes-2" };
  await call("POST /api-keys", second, { body: { name: "Second" } });
  await call("POST /api-keys", second, { body: { name: "Second" } });

  // The maker of one key left, and one key is from before keys had a maker.
  await db.prepare("DELETE FROM mw_members WHERE user_id = 'bob'").run();
  await db.prepare("UPDATE key_api_keys SET created_by = NULL WHERE name = 'Plain'").run();
  await call("GET /api-keys", ann);
  await call("DELETE /api-keys/:id", ann, { values: { id: made.key.id } });
  await call("GET /api-keys", ann);
  declared.finish();
});
