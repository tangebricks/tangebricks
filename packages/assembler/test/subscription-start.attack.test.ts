// Story 14.12 (issue #173): starting a recurring subscription, attacked in a real assembled app (PAST_DUE_BLUEPRINT) in workerd.
// Alice owns workspace A, Carol is a plain member; Mallory owns workspace B. Stripe is a stand-in for `fetch`, with answers made
// from its documentation, not recorded; the keys are made up and events are signed here.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { hmacSha256, toHex } from "../../gateway-adapters/src/webhook-signature.ts";
import { call, joinAsMember, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/past-due-plans/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/past-due-plans/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
const SECRET = "attack-signing-fixture";
const bindings = { ...env, PX_PAYMENT_SECRET_KEY: ["sk", "test", "fixture"].join("_"), PX_PLANS_WEBHOOK_SECRET: SECRET };
const NOW = Math.floor(Date.now() / 1000);
let ws: { a: string; b: string };
/** Every session made at the stand-in, by its idempotency key. */
let sessions: Map<string, { id: string; form: URLSearchParams }>;

async function stripe(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: [{ type: 1, TTL: 60, data: "93.184.216.34" }] });
  expect(url.hostname).toBe("api.stripe.com");
  const form = new URLSearchParams(String(init?.body ?? ""));
  if (url.pathname === "/v1/customers") return Response.json({ id: `cus_${form.get("metadata[workspace_id]")}` });
  const idempotencyKey = new Headers(init?.headers).get("idempotency-key");
  if (idempotencyKey && !sessions.has(idempotencyKey)) sessions.set(idempotencyKey, { id: `cs_test_${sessions.size + 1}`, form });
  const made = idempotencyKey ? sessions.get(idempotencyKey)! : [...sessions.values()].find((s) => url.pathname.endsWith(`/${s.id}`))!;
  return Response.json({
    id: made.id,
    mode: "subscription",
    livemode: false,
    status: "open",
    url: `https://checkout.stripe.com/${made.id}`,
    customer: made.form.get("customer"),
    subscription: null,
  });
}

const start = (user: string | undefined, id: string, body: object = { planId: "pro" }) =>
  call(app!, "POST", "/api/subscriptions/start", { user, ws: id, body, env: bindings });
let n = 0;
async function deliver(type: string, object: object, how: { secret?: string; live?: boolean } = {}) {
  const body = JSON.stringify({ id: `evt_s${++n}`, type, created: NOW, livemode: how.live ?? false, data: { object } });
  const signature = toHex(await hmacSha256(how.secret ?? SECRET, `${NOW}.${body}`));
  const headers = { "stripe-signature": `t=${NOW},v1=${signature}` };
  const res = await app!.fetch(new Request("https://example.test/api/plans/webhook", { method: "POST", headers, body }), bindings);
  return `${res.status} ${((await res.json()) as { status?: string }).status ?? ""}`.trim();
}
const completed = (more: object = {}) => {
  const [key, made] = [...sessions.entries()].at(-1)!;
  return {
    id: made.id,
    mode: "subscription",
    client_reference_id: key.slice("substart:".length),
    customer: made.form.get("customer"),
    subscription: "sub_1",
    ...more,
  };
};
const invoice = (customer: string, amount = 4900) => ({
  customer,
  parent: { subscription_details: { subscription: "sub_1" } },
  billing_reason: "subscription_create",
  status: "paid",
  amount_paid: amount,
  currency: "inr",
  lines: { data: [{ type: "subscription", period: { start: NOW - 60, end: NOW + 30 * 86_400 } }] },
});
const plan = async (user: string, id: string) => {
  const res = await call(app!, "GET", "/api/subscriptions/current", { user, ws: id, env: bindings });
  return (JSON.parse(res.text) as { subscription: { plan_id: string } }).subscription.plan_id;
};
const links = async () => (await db.prepare("SELECT workspace_id FROM sub_provider_links").all<{ workspace_id: string }>()).results.map((l) => l.workspace_id);

beforeEach(async () => {
  expect(app, "out/past-due-plans/src/index.ts was not assembled").toBeDefined();
  for (const level of ["warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  sessions = new Map();
  vi.stubGlobal("fetch", stripe);
  await resetAndMigrate(db, sql);
  const make = async (user: string) =>
    (JSON.parse((await call(app!, "POST", "/api/workspaces", { user, body: { name: user } })).text) as { workspace: { id: string } }).workspace.id;
  ws = { a: await make("alice"), b: await make("mallory") };
  await joinAsMember(app!, ws.a, "alice", "carol");
  await db
    .prepare("INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('free', 'Free', 0, 'month'), ('pro', 'Pro', 4900, 'month')")
    .run();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("starting a recurring subscription, in an assembled app", () => {
  test("a price, currency, customer or workspace chosen by the client is not used", async () => {
    const res = await start("mallory", ws.b, { planId: "pro", amountMinor: 1, priceCents: 1, currency: "JPY", customerId: `cus_${ws.a}`, workspaceId: ws.a });
    expect(res.status, res.text).toBe(201);
    const { form } = [...sessions.values()][0]!;
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("4900");
    expect(form.get("line_items[0][price_data][currency]")).toBe("inr");
    expect(form.get("customer")).toBe(`cus_${ws.b}`);
    expect(form.get("success_url")).toMatch(/^https:\/\/example\.test\/$/);
  });

  test("nobody without the billing permission starts one, in their own or another workspace", async () => {
    expect((await start(undefined, ws.a)).status).toBe(401);
    expect((await start("carol", ws.a)).status).toBe(403);
    expect((await start("mallory", ws.a)).status).toBe(403);
    expect(sessions.size).toBe(0);
  });

  test("two starts at once lead to one page", async () => {
    const both = await Promise.all([start("alice", ws.a), start("alice", ws.a)]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(sessions.size).toBe(1);
  });

  test("another workspace's customer or page, a guessed reference, a forged and a live-mode notice link nothing", async () => {
    await start("mallory", ws.b);
    expect(await deliver("checkout.session.completed", completed({ customer: `cus_${ws.a}` }))).toBe("200 ignored");
    expect(await deliver("checkout.session.completed", completed({ id: "cs_test_other" }))).toBe("200 ignored");
    expect(await deliver("checkout.session.completed", completed({ client_reference_id: ws.a }))).toBe("200 ignored");
    expect(await deliver("checkout.session.completed", completed(), { live: true })).toBe("200 ignored");
    expect(await deliver("checkout.session.completed", completed(), { secret: "mine" })).toBe("401");
    expect(await links()).toEqual([]);
    expect(await deliver("checkout.session.completed", completed())).toBe("200 linked");
    expect(await links()).toEqual([ws.b]);
  });

  test("only the full payment by the workspace's own customer, in test mode, gives the plan", async () => {
    await start("mallory", ws.b);
    await deliver("checkout.session.completed", completed());
    expect(await deliver("invoice.paid", invoice(`cus_${ws.b}`), { live: true })).toBe("200 ignored");
    expect(await deliver("invoice.paid", invoice(`cus_${ws.a}`))).toBe("200 verification_mismatch");
    expect(await deliver("invoice.paid", invoice(`cus_${ws.b}`, 1))).toBe("200 verification_mismatch");
    expect(await plan("mallory", ws.b)).toBe("free");
    expect(await deliver("invoice.paid", invoice(`cus_${ws.b}`))).toBe("200 applied");
    expect(await plan("mallory", ws.b)).toBe("pro");
    expect(await plan("alice", ws.a)).toBe("free");
  });

  test("a workspace that is still charged is not deleted, and a cancel in the app is no success", async () => {
    const remove = () => call(app!, "DELETE", `/api/workspaces/${ws.a}`, { user: "alice", env: bindings });
    await start("alice", ws.a);
    expect((await remove()).text).toContain("SUBSCRIPTION_STARTING");
    await deliver("checkout.session.completed", completed());
    await deliver("invoice.paid", invoice(`cus_${ws.a}`));
    const refused = await remove();
    expect([refused.status, refused.text]).toEqual([409, expect.stringContaining("SUBSCRIPTION_ACTIVE")]);
    const cancel = await call(app!, "POST", "/api/subscriptions/cancel", { user: "alice", ws: ws.a, body: { immediately: true }, env: bindings });
    expect([cancel.status, cancel.text]).toEqual([409, expect.stringContaining("CANCEL_AT_PROVIDER")]);
    expect(await plan("alice", ws.a)).toBe("pro");
    await deliver("customer.subscription.deleted", { id: "sub_1", customer: `cus_${ws.a}` });
    expect((await remove()).status).toBe(200);
    expect(
      (await db.prepare("SELECT (SELECT COUNT(*) FROM sub_subscription_starts) + (SELECT COUNT(*) FROM sub_provider_customers) AS n").first<{ n: number }>())
        ?.n,
    ).toBe(0);
  });
});
