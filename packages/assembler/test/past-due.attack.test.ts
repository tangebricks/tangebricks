// Story 14.11 (issue #173): a plan a provider subscription pays for, attacked in a real assembled app
// (test/support/blueprints.ts PAST_DUE_BLUEPRINT) in workerd. Alice owns workspace A, Carol is a plain member; Mallory owns
// workspace B. Events are Stripe-shaped and signed here with a made-up secret: no provider is called.
//   - an unsigned, forged or stale event changes nothing, whoever sends it;
//   - an event of B's subscription, or one that names A's customer, never changes A's plan;
//   - only platform operators see the payments that were not applied;
//   - from the schedule the assembler wires: each email once, to those who may manage billing, and the plan ends unpaid.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { hmacSha256, toHex } from "../../gateway-adapters/src/webhook-signature.ts";
import { call, joinAsMember, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

type AssembledApp = App & { scheduled(controller: { scheduledTime?: number; cron?: string }, env: unknown, ctx?: unknown): Promise<void> };
const entryLoaders = import.meta.glob("../../../out/past-due-plans/src/index.ts") as Record<string, () => Promise<{ default: AssembledApp }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/past-due-plans/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;

const SECRET = "whsec_attack_fixture";
const bindings = { ...env, PX_PAYMENT_SECRET_KEY: "sk_test_fixture", PX_PLANS_WEBHOOK_SECRET: SECRET, PX_PLATFORM_OPERATORS: "root" };
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
let ws: { a: string; b: string };

let n = 0;
async function event(
  type: string,
  sub: string,
  from: number,
  to: number,
  how: { secret?: string; at?: number; customer?: string; amount?: number; reason?: string } = {},
) {
  const body = JSON.stringify({
    id: `evt_${++n}`,
    type,
    created: NOW,
    livemode: false,
    data: {
      object: {
        customer: `cus_${how.customer ?? sub}`,
        parent: { subscription_details: { subscription: `sub_${sub}` } },
        billing_reason: how.reason ?? "subscription_cycle",
        status: type === "invoice.paid" ? "paid" : "open",
        amount_paid: type === "invoice.paid" ? (how.amount ?? 4900) : 0,
        currency: "inr",
        lines: { data: [{ type: "subscription", period: { start: NOW + from * DAY, end: NOW + to * DAY } }] },
      },
    },
  });
  const t = how.at ?? NOW;
  const signature = toHex(await hmacSha256(how.secret || SECRET, `${t}.${body}`));
  const headers: Record<string, string> = how.secret === "" ? {} : { "stripe-signature": `t=${t},v1=${signature}` };
  return (await app!.fetch(new Request("https://example.test/api/plans/webhook", { method: "POST", headers, body }), bindings)).status;
}
const current = async (user: string, id: string) =>
  JSON.parse((await call(app!, "GET", "/api/subscriptions/current", { user, ws: id, env: bindings })).text) as {
    subscription: { plan_id: string; status: string };
    unapplied_payment?: object;
  };
const plan = async (user: string, id: string) => {
  const { subscription } = await current(user, id);
  return `${subscription.plan_id}/${subscription.status}`;
};
const tick = (days: number) => app!.scheduled({ scheduledTime: (NOW + days * DAY + 60) * 1000, cron: "* * * * *" }, bindings);
const mails = async () =>
  (await db.prepare("SELECT recipient FROM msg_transactional_outbox ORDER BY created_at, recipient").all<{ recipient: string }>()).results.map(
    (m) => m.recipient,
  );

beforeEach(async () => {
  expect(app, "out/past-due-plans/src/index.ts was not assembled").toBeDefined();
  for (const level of ["warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await resetAndMigrate(db, sql);
  const make = async (user: string) =>
    (JSON.parse((await call(app!, "POST", "/api/workspaces", { user, body: { name: user } })).text) as { workspace: { id: string } }).workspace.id;
  ws = { a: await make("alice"), b: await make("mallory") };
  await joinAsMember(app!, ws.a, "alice", "carol");
  for (const id of ["alice", "carol", "mallory"])
    await db
      .prepare('INSERT OR REPLACE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
      .bind(id, id, `${id}@example.test`, new Date().toISOString(), new Date().toISOString())
      .run();
  // The app writes the configured plans once per isolate, and the reset above dropped them.
  await db
    .prepare("INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('free', 'Free', 0, 'month'), ('pro', 'Pro', 4900, 'month')")
    .run();
  for (const [id, sub] of [
    [ws.a, "a"],
    [ws.b, "b"],
  ] as const)
    await db
      .prepare(
        "INSERT INTO sub_provider_links (provider_subscription_id, workspace_id, customer_id, plan_id, amount_minor, currency, created_at) VALUES (?, ?, ?, 'pro', 4900, 'INR', ?)",
      )
      .bind(`sub_${sub}`, id, `cus_${sub}`, new Date().toISOString())
      .run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a plan a provider subscription pays for, in an assembled app", () => {
  test("a missing, forged or stale signature is 401 and changes nothing", async () => {
    for (const how of [{ secret: "" }, { secret: "whsec_mine" }, { at: NOW - 3600 }]) expect(await event("invoice.paid", "b", -1, 29, how)).toBe(401);
    expect(await plan("mallory", ws.b)).toBe("free/active");
    expect((await db.prepare("SELECT COUNT(*) AS n FROM sub_provider_events").first<{ n: number }>())?.n).toBe(0);
  });

  test("an event only ever changes the plan of the workspace its subscription is linked to", async () => {
    expect(await event("invoice.paid", "a", -1, 29)).toBe(200);
    expect(await event("invoice.payment_failed", "b", 29, 59, { customer: "a" })).toBe(200);
    expect(await event("invoice.paid", "b", -1, 29, { customer: "a" })).toBe(200);
    expect(await plan("alice", ws.a)).toBe("pro/active");
    expect(await plan("mallory", ws.b)).toBe("free/active");
    expect((await call(app!, "GET", "/api/subscriptions/current", { user: "mallory", ws: ws.a, env: bindings })).status).toBe(403);
  });

  test("a payment that was not applied is shown to its workspace and to operators, and to nobody else", async () => {
    await event("invoice.paid", "a", -1, 29, { amount: 100 });
    expect(await plan("alice", ws.a)).toBe("free/active");
    expect((await current("alice", ws.a)).unapplied_payment).toMatchObject({ reason: "amount" });
    expect((await current("mallory", ws.b)).unapplied_payment).toBeUndefined();
    const list = (user?: string, id?: string) => call(app!, "GET", "/api/plans/unapplied-payments", { user, ws: id, env: bindings });
    expect((await list()).status).toBe(401);
    expect((await list("alice", ws.a)).status).toBe(403);
    expect((await list("mallory", ws.b)).status).toBe(403);
    expect((await list("root")).text).toContain(ws.a);
    // An invoice for a change of the subscription (proration) is a payment too: refused, and seen.
    await event("invoice.paid", "b", -1, 29, { reason: "subscription_update" });
    expect(await plan("mallory", ws.b)).toBe("free/active");
    expect((await current("mallory", ws.b)).unapplied_payment).toMatchObject({ reason: "period" });
  });

  test("the schedule writes once per step to those who may manage billing, then ends the unpaid plan", async () => {
    await event("invoice.paid", "a", -30, 0);
    await event("invoice.payment_failed", "a", 0, 30);
    await tick(0);
    await tick(0.1);
    expect(await mails()).toEqual(["alice@example.test"]);
    // Carol gets a custom role that may change the subscription: from the next step on she is written to as well.
    const role = await call(app!, "POST", "/api/roles", {
      user: "alice",
      ws: ws.a,
      body: { name: "Billing", permissions: [{ resource: "subscription-plans/subscriptions", action: "change" }] },
    });
    expect(role.status, role.text).toBe(201);
    const roleId = (JSON.parse(role.text) as { role: { id: string } }).role.id;
    const assigned = await call(app!, "POST", "/api/roles/assign", { user: "alice", ws: ws.a, body: { userId: "carol", roleId } });
    expect(assigned.status, assigned.text).toBeLessThan(300);
    await Promise.all([tick(1.6), tick(1.6)]);
    expect((await mails()).sort()).toEqual(["alice@example.test", "alice@example.test", "carol@example.test"]);
    await tick(3.1);
    expect((await mails()).filter((to) => to.startsWith("mallory"))).toEqual([]);
    expect(await mails()).toHaveLength(5);
    expect(await plan("alice", ws.a)).toBe("free/active");
  });

  test("a change and a cancel of the plan are each limited per workspace, by the manifest's own buckets", async () => {
    // Without a linked subscription, so nothing asks the provider.
    await db.prepare("DELETE FROM sub_provider_links").run();
    const minute = () => Math.floor(Date.now() / 60_000);
    for (const [path, bucket, body] of [
      ["/api/subscriptions/change", "plans-change", { planId: "free" }],
      ["/api/subscriptions/cancel", "plans-cancel", {}],
    ] as const) {
      const limited = { ...bindings, PX_RATE_LIMITS: JSON.stringify({ [bucket]: { limit: 2, windowSeconds: 60 } }) };
      const send = async (user: string, id: string) => (await call(app!, "POST", path, { user, ws: id, body, env: limited })).status;
      // Windows follow the clock, so a round that crosses a minute is done again.
      let seen: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        await db.prepare("DELETE FROM px_rate_limits").run();
        const window = minute();
        seen = [await send("alice", ws.a), await send("alice", ws.a), await send("alice", ws.a), await send("mallory", ws.b)];
        if (minute() === window) break;
      }
      expect(seen, path).toEqual([200, 200, 429, 200]);
    }
  });
});
