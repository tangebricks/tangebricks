// Story 14.15: the emails about an unpaid renewal in a large workspace with custom roles, within the 50 queries D1 answers in
// one run on Workers Free. Here and not in a brick's own tests: it needs subscription-plans and rbac-policy.
import { expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { TransactionalEmail } from "@tangebricks/sdk";
import rbac0001 from "../bricks/rbac-policy/migrations/0001_rbac_policy.sql?raw";
import rbac0002 from "../bricks/rbac-policy/migrations/0002_role_idempotency.sql?raw";
import rbac0003 from "../bricks/rbac-policy/migrations/0003_assignment_membership.sql?raw";
import { RbacService, permissionResolverFor } from "../bricks/rbac-policy/src/index.ts";
import { runDunningSweep } from "../bricks/subscription-plans/src/index.ts";
import { appWith, at, db, failed, link, paid, reset } from "../bricks/subscription-plans/test/support/billing.ts";

const member = async (id: string, role: string) => {
  await db
    .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
    .bind(id, id, `${id}@example.test`, at(0), at(0))
    .run();
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_a', ?, ?)").bind(id, role).run();
};

it("reach the owner and the one member whose custom role covers billing", async () => {
  await reset();
  for (const table of ["rbac_role_assignments", "rbac_permissions", "rbac_roles"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [rbac0001, rbac0002, rbac0003]) await applyMigration(db, sql);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_a', 'A', 'olga')").run();
  await member("olga", "owner");
  for (let i = 0; i < 60; i += 1) await member(`p${String(i).padStart(2, "0")}`, "member");
  const rbac = new RbacService(db);
  const made = await rbac.createRole("ws_a", "Billing", [{ resource: "subscription-plans/subscriptions", action: "change" }]);
  if (!made.ok) throw new Error(made.error);
  await rbac.assignRole("ws_a", "p59", made.role.id);
  const app = appWith();
  await link();
  await paid(app, -30, 0);
  await failed(app, 0, 30);

  let queries = 0;
  const counted = {
    prepare: (sql: string) => ((queries += 1), db.prepare(sql)),
    batch: (statements: Parameters<typeof db.batch>[0]) => db.batch(statements),
  } as unknown as typeof db;
  const sent: string[] = [];
  const mailer = {
    send: async (_env: unknown, mail: TransactionalEmail) => {
      sent.push(mail.to);
      return { status: "sent" as const, externalId: "m", delivered: true as const };
    },
  };
  const controller = { scheduledTime: Date.parse(at(0)) + 60_000 };
  await runDunningSweep({ controller, env: { DB: counted }, options: { mailer, permissions: permissionResolverFor } });
  expect(sent).toEqual(["olga@example.test", "p59@example.test"]);
  expect(queries).toBeLessThan(50);
});
