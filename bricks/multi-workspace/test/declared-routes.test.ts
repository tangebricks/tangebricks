import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { SECOND_FACTOR_VAR, applyMigration } from "@tangebricks/sdk";
import type { D1Like, SecondFactorState } from "@tangebricks/sdk";
import { declaredRoutes } from "../../../test/support/declared-routes.ts";
import manifest from "../brick.manifest.json";
import migration1 from "../migrations/0001_multi_workspace.sql?raw";
import migration2 from "../migrations/0002_invite_email_expiry.sql?raw";
import migration3 from "../migrations/0003_two_factor_rule.sql?raw";
import { createWorkspaceRoutes, type WorkspaceEnv } from "../src/index.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as D1Like;

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["mw_invites", "mw_members", "mw_workspaces"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration1, migration2, migration3]) await applyMigration(db, sql);
});

const routes = createWorkspaceRoutes();
const app = new Hono<WorkspaceEnv>();
app.use("*", async (c, next) => {
  const uid = c.req.header("x-test-user")!;
  c.set("user", { uid, email: `${uid}@test.io` });
  const second: SecondFactorState = { userId: uid, enabled: async () => true, provenRecently: async () => true } as never;
  c.set(SECOND_FACTOR_VAR as never, second as never);
  await next();
});
app.route("/", routes);

it("every route takes and answers what the manifest declares", async () => {
  const declared = declaredRoutes(manifest, {
    unseen: { "GET /workspaces/:id/invites 200 answer.invites[].createdBy: null": "only an app's own table behind a view has an invite without a maker" },
  });
  declared.sameAs(routes);
  /** `name` is the declared route; `values` fills its parameters. */
  const call = async (user: string, name: string, values: Record<string, string> = {}, body?: unknown) => {
    const [method, path] = name.split(" ") as [string, string];
    const init = {
      method,
      headers: { "x-test-user": user, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const res = await app.request(`http://localhost${path.replace(/:(\w+)/g, (_, key: string) => values[key]!)}`, init, { DB: db });
    return declared.check(name, res, body);
  };

  const { workspace } = await call("ann", "POST /workspaces", {}, { name: "Acme" });
  const id: string = workspace.id;
  await call("ann", "GET /workspaces");
  await call("ann", "GET /workspaces/:id", { id });
  await call("ann", "PATCH /workspaces/:id", { id }, { name: "Acme 2" });

  const open = await call("ann", "POST /workspaces/:id/invites", { id });
  await call("ann", "POST /workspaces/:id/invites", { id }, {});
  await call("ann", "POST /workspaces/:id/invites", { id }, { role: "admin", email: "bob@test.io", expiresInSeconds: 3600 });
  await call("ann", "POST /workspaces/:id/invites", { id }, { email: "bob@test.io" });
  await call("ann", "GET /workspaces/:id/invites", { id });
  const { invites: mine } = await call("bob", "GET /workspaces/invites/mine");
  expect(mine).toHaveLength(2);
  const asAdmin = mine.find((invite: { role: string }) => invite.role === "admin");
  await call("bob", "POST /workspaces/invites/:token/accept", { token: asAdmin.token });
  await call("ann", "DELETE /workspaces/:id/invites/:token", { id, token: open.token });

  // An admin sees that an owner's invite is open, without its token, and revokes it by its id.
  await call("ann", "POST /workspaces/:id/invites", { id }, { role: "owner" });
  const seen = await call("bob", "GET /workspaces/:id/invites", { id });
  const above = seen.invites.find((invite: { role: string }) => invite.role === "owner");
  expect(above.token).toBeNull();
  await call("bob", "DELETE /workspaces/:id/invites/:token", { id, token: above.id });

  await call("ann", "GET /workspaces/:id/members", { id });
  await call("ann", "PATCH /workspaces/:id/members/:userId", { id, userId: "bob" }, { role: "member" });
  await call("ann", "PUT /workspaces/:id/two-factor", { id }, { rule: "everyone" });
  await call("ann", "PUT /workspaces/:id/two-factor", { id }, { rule: "off", stopApiKeys: true });
  await call("ann", "GET /workspaces/:id/two-factor", { id });
  await call("ann", "DELETE /workspaces/:id/members/:userId", { id, userId: "bob" });
  await call("ann", "DELETE /workspaces/:id", { id });
  declared.finish();
});
