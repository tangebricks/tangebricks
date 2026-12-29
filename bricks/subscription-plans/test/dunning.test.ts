// Story 14.11: the emails about an unpaid renewal: one per step, person and unpaid period, whatever goes wrong.
import { beforeEach, describe, expect, it } from "vitest";
import type { PermissionResolver, TransactionalEmail, TransactionalEmailResult } from "@tangebricks/sdk";
import { PlanService, dueStep, runDunningSweep } from "../src/index.ts";
import type { DunningOptions } from "../src/index.ts";
import { appWith, at, count, db, deliver, failed, link, paid, planOf, reset } from "./support/billing.ts";

const app = appWith();
const box: TransactionalEmail[] = [];
const ok: TransactionalEmailResult = { status: "sent", externalId: "m", delivered: true };
let answer: () => TransactionalEmailResult | Promise<TransactionalEmailResult>;
const mailer = {
  send: async (_env: unknown, email: TransactionalEmail) => {
    box.push(email);
    return answer();
  },
};
/** The schedule at `days` from now. */
const sweep = (days = 0, options: DunningOptions = {}) =>
  runDunningSweep({ controller: { scheduledTime: Date.parse(at(days)) + 60_000 }, env: { DB: db }, options: { mailer, ...options } });
const kinds = () => box.map((mail) => `${mail.kind} ${mail.to}`);

async function member(id: string, role: string, ws = "ws_a"): Promise<void> {
  await db
    .prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
    .bind(id, id, `${id}@example.test`, at(0), at(0))
    .run();
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(ws, id, role).run();
}

beforeEach(async () => {
  await reset();
  box.length = 0;
  answer = () => ok;
  for (const ws of ["ws_a", "ws_b"]) await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, 'olga')").bind(ws, ws).run();
  await member("olga", "owner");
  await member("mia", "member");
  await member("bob", "owner", "ws_b");
  await link();
  await paid(app, -30, 0);
});

describe("dunning emails", () => {
  it("sends each step once, only to people who manage billing, and ends the plan on time", async () => {
    await failed(app, 0, 30);
    for (const day of [0, 0, 0.5, 1.5, 1.6, 2, 2.5]) await sweep(day);
    expect(kinds()).toEqual(["payment-failed", "reminder", "final-notice"].map((step) => `billing-${step} olga@example.test`));
    await sweep(3);
    await sweep(3.1);
    await sweep(9);
    expect(kinds().slice(3)).toEqual(["billing-plan-ended olga@example.test"]);
    expect(await count("sub_subscriptions", "workspace_id = 'ws_a' AND plan_id = 'free'")).toBe(1);
    expect(await count("sub_provider_links", "dunning_next_at IS NOT NULL")).toBe(0);
    expect(box[0]!.text).toContain("Pro");
  });

  it("sends nothing while the setting is off, and ends no plan", async () => {
    await failed(app, 0, 30);
    for (const day of [0, 2, 4]) await sweep(day, { dunningEmails: false });
    expect(box).toEqual([]);
    expect(await count("sub_subscriptions", "workspace_id = 'ws_a' AND status = 'past_due'")).toBe(1);
    await sweep(0, { dunningEmails: true });
    expect(box).toHaveLength(1);
  });

  it("works out the step from the grace period alone, at its exact edges", () => {
    const step = (grace: number, days: number, ms = 0) => dueStep(at(0), at(grace), Date.parse(at(days)) + ms).step;
    expect([step(4, 2, -1), step(4, 2), step(4, 3, -1), step(4, 3)]).toEqual(["payment_failed", "reminder", "reminder", "final_notice"]);
    expect(step(2, 1.9)).toBe("reminder");
    expect(dueStep(at(0), at(0), Date.parse(at(-1)))).toEqual({ step: "payment_failed", nextAt: Date.parse(at(0)) });
  });

  it("sends only the latest step after the schedule was down", async () => {
    await failed(app, 0, 30);
    await sweep(2.5);
    expect(kinds()).toEqual(["billing-final-notice olga@example.test"]);
  });

  it("sends nothing for a plan that was paid, canceled, or refused although it was paid for", async () => {
    await failed(app, 0, 30);
    await paid(app, 0, 30);
    await sweep(1);
    await failed(app, 30, 60);
    await deliver(app, "canceled", 0, 0);
    await paid(app, 30, 60, { event: { amountMinor: 100 } });
    await sweep(30.5);
    expect(box).toEqual([]);
  });

  it("does not ask for money again when a payment arrived with another amount", async () => {
    await failed(app, 0, 30);
    await paid(app, 0, 30, { event: { amountMinor: 3900 } });
    await sweep(0);
    await sweep(3.1);
    expect(box).toEqual([]);
    expect(await count("sub_subscriptions", "plan_id = 'free'")).toBe(1);
  });

  it("sends once when sweeps run at the same time", async () => {
    await failed(app, 0, 30);
    await Promise.all([sweep(), sweep(), sweep(), sweep()]);
    expect(box).toHaveLength(1);
  });

  it("does not send again after a crash between the send and its record, a throw, or an unknown outcome", async () => {
    await failed(app, 0, 30);
    answer = () => ({ status: "failed", error: "SEND_TIMEOUT_UNKNOWN_OUTCOME", delivered: false });
    expect(await sweep()).toMatchObject({ unknown: 1 });
    await sweep(0.5);
    expect(box).toHaveLength(1);
    answer = () => Promise.reject(new Error("cut off"));
    await sweep(1.5);
    await sweep(1.6);
    expect(box).toHaveLength(2);
    // The worker died after the send: the claim is all that is left, and the link is still due.
    answer = () => ok;
    await sweep(2);
    await db.prepare("UPDATE sub_dunning_emails SET status = 'claimed' WHERE step = 'final_notice'").run();
    await db.prepare("UPDATE sub_provider_links SET dunning_next_at = ?").bind(at(2)).run();
    await sweep(2.2);
    expect(box).toHaveLength(3);
  });

  it("tries a clearly refused send again, five times at most", async () => {
    await failed(app, 0, 30);
    answer = () => ({ status: "failed", error: "PROVIDER_REJECTED", delivered: false });
    await sweep(0);
    await sweep(0.001); // too soon
    expect(box).toHaveLength(1);
    for (let i = 1; i < 9; i += 1) await sweep(i * 0.05);
    expect(box).toHaveLength(5);
  });

  it("keeps the state going without a sender, a member table or a recipient", async () => {
    await failed(app, 0, 30);
    await runDunningSweep({ controller: { scheduledTime: Date.parse(at(1)) }, env: { DB: db } });
    await db.prepare("UPDATE mw_workspaces SET suspended = 1").run();
    await sweep(1.6);
    await db.prepare("DROP TABLE mw_members").run();
    await sweep(2);
    await sweep(3.1);
    expect(box).toEqual([]);
    expect(await count("sub_subscriptions", "plan_id = 'free'")).toBe(1);
  });

  it("asks the role brick, when there is one, who may manage billing", async () => {
    const asked: string[] = [];
    const resolver: PermissionResolver = (query) => {
      asked.push(`${query.ctx.workspaceId} ${query.qualified}`);
      return query.ctx.userId === "mia";
    };
    await failed(app, 0, 30);
    await sweep(0, { permissions: () => resolver });
    expect(kinds()).toEqual(["billing-payment-failed mia@example.test"]);
    expect(new Set(asked)).toEqual(new Set(["ws_a subscription-plans/subscriptions.change"]));
  });

  it("does not send a plan-ended email long after the fact, or to someone who bought a plan since", async () => {
    await failed(app, 0, 30);
    await sweep(0);
    await runDunningSweep({ controller: { scheduledTime: Date.parse(at(3)) + 1 }, env: { DB: db } });
    box.length = 0;
    await db.prepare("UPDATE sub_provider_links SET dunning_next_at = ?").bind(at(3)).run();
    await sweep(7);
    expect(box).toEqual([]);
    await db.prepare("UPDATE sub_provider_links SET dunning_next_at = ?").bind(at(7)).run();
    await new PlanService(db).subscribe("ws_a", "basic");
    await sweep(7);
    expect(box).toEqual([]);
    expect(await planOf()).toBe("basic/active");
  });
});
