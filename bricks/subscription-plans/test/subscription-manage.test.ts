// Story 14.12: canceling and resuming at the provider, closing an open page, the portal, and what the app does when the
// provider's answer or its event is lost. The provider is a stand-in (support/provider.ts).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanService, endProviderSubscription, linkProviderSubscription, subscriptionDeletionGuard } from "../src/index.ts";
import type { PlanRouteOptions } from "../src/index.ts";
import { TERMS, appWith, at, count, db, deliver, link, paid, planOf, reset } from "./support/billing.ts";
import { Provider } from "./support/provider.ts";

let provider: Provider;
const events = appWith();
const OPTIONS = { graceDays: 3, credits: {} };
interface Answer {
  error?: { code: string; message: string };
  success?: boolean;
  url?: string;
  status?: string;
  subscription?: { plan_id: string; status: string; cancel_at_period_end: boolean; grace_ends_at?: string };
  other_subscription_goes_on?: boolean;
  other_subscriptions?: string[];
  subscriptions?: string[];
  unconfirmed_subscriptions?: string[];
}
async function post(path: string, body: object = {}, how: { ws?: string; role?: string; options?: Partial<PlanRouteOptions> } = {}) {
  const headers = { "x-ws": how.ws ?? "ws_a", "x-role": how.role ?? "owner", "content-type": "application/json" };
  const on: Partial<PlanRouteOptions> = {
    gateway: provider.gateway,
    recurringSubscriptions: true,
    paymentEnvironment: "sandbox",
    publicOrigin: "https://app.example",
  };
  const res = await appWith({ ...on, ...how.options }).request(`https://app.example/api${path}`, { method: "POST", body: JSON.stringify(body), headers }, env);
  const json = (await res.json()) as Answer;
  return { status: res.status, code: json.error?.code, json, text: JSON.stringify(json) };
}
const cancel = (body: object = {}, how = {}) => post("/subscriptions/cancel", body, how);
const now = { immediately: true };
const resume = (body: object = {}, how = {}) => post("/subscriptions/resume", body, how);
const close = () => post("/subscriptions/start/close");
const portal = (body: object = {}, how = {}) => post("/subscriptions/portal", body, how);
const start = (planId = "pro") => post("/subscriptions/start", { planId });
const linkOf = (sub: string) =>
  db.prepare("SELECT * FROM sub_provider_links WHERE provider_subscription_id = ?").bind(sub).first<{ ends_at: string | null; canceled_at: string | null }>();
const later = (days: number) => new PlanService(db, "free", {}, () => Date.parse(at(days))).getSubscription("ws_a");
const refusal = () => subscriptionDeletionGuard.refusal(db, "ws_a");
/** The provider says that something about the subscription changed. */
async function changed(subscriptionId = "sub_a", how = {}) {
  provider.verified = { kind: "changed", subscriptionId };
  return post("/plans/webhook", {}, how);
}
/** A subscription that runs, paid for thirty days. */
async function subscribed(id = "a", ws = "ws_a", happened = 0) {
  await link(ws, id);
  await paid(events, 0, 30, { sub: id, happened });
  provider.add(`sub_${id}`, `cus_${id}`);
}

beforeEach(async () => {
  await reset();
  provider = new Provider();
  await new PlanService(db).createPlan("life", "Life", 50_000, "one_time");
  for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a cancel at the period's end", () => {
  it("stops the renewals at the provider, and what was paid for stays until its end", async () => {
    await subscribed();
    const done = await cancel();
    expect(done).toMatchObject({ status: 200, json: { success: true, subscription: { plan_id: "pro", status: "active", cancel_at_period_end: true } } });
    expect(provider.subs.get("sub_a")).toMatchObject({ ended: null, endsAt: at(30) });
    expect((await later(29)).plan_id).toBe("pro");
    expect((await later(30.01)).plan_id).toBe("free"); // no grace period: no renewal is expected
  });

  it("is a success although the answer to the call was lost, because the provider is asked", async () => {
    await subscribed();
    provider.faults.set("endAtPeriodEnd", "lost");
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true } });
  });

  it.each([
    ["the call never arrived", ["endAtPeriodEnd"]],
    ["the question was not answered", ["fetch"]],
    ["nothing was answered", ["endAtPeriodEnd", "fetch"]],
  ])("is not certain when %s, and a repeat settles it", async (_name, names) => {
    await subscribed();
    for (const name of names) provider.faults.set(name, "down");
    const res = await cancel();
    expect(res).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED", json: { unconfirmed_subscriptions: ["sub_a"] } });
    expect(res.text).not.toContain("provider text");
    expect(await planOf()).toBe("pro/active");
    provider.faults.clear();
    expect(await cancel({ subscriptionId: "sub_a" })).toMatchObject({ status: 200, json: { success: true } });
    expect(provider.subs.get("sub_a")!.endsAt).toBe(at(30));
  });

  it("is no success when the provider is set to end it only after another renewal", async () => {
    await subscribed();
    provider.subs.get("sub_a")!.endsAt = at(200);
    provider.faults.set("endAtPeriodEnd", "refused");
    expect(await cancel()).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
  });

  it("then a resume, then a second cancel in the same day: each is carried out, under a key of its own", async () => {
    await subscribed();
    await cancel();
    expect(await resume()).toMatchObject({ status: 200, json: { success: true, subscription: { cancel_at_period_end: false } } });
    expect(provider.subs.get("sub_a")!.endsAt).toBeNull();
    expect((await later(31)).plan_id).toBe("pro"); // the grace period is back
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true } });
    expect(provider.subs.get("sub_a")!.endsAt).toBe(at(30));
    expect(new Set(provider.attempts).size).toBe(3);
  });

  it("ends it at once where no paid period runs, because the open invoice would still be collected", async () => {
    await link();
    await paid(events, -31, -1, { happened: -31 });
    await deliver(events, "payment_failed", -1, 29, { happened: -1 });
    provider.add("sub_a", "cus_a");
    expect(await planOf()).toBe("pro/past_due");
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true, subscription: { plan_id: "free" } } });
    expect(provider.subs.get("sub_a")!.ended).not.toBeNull();
    // The free plan is not what a repeat means.
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true, subscription: { plan_id: "free", status: "active" } } });
  });
});

describe("a cancel at once", () => {
  it("ends it at the provider and gives the plan up, as for a plan that was paid once", async () => {
    await subscribed();
    expect(await cancel(now)).toMatchObject({ status: 200, json: { success: true, subscription: { plan_id: "pro", status: "canceled" } } });
    expect(provider.subs.get("sub_a")!.ended).not.toBeNull();
    expect(await new PlanService(db).hasFeature("ws_a", "deep_ai")).toBe(false);
    expect(await refusal()).toBeNull();
  });

  it("is a success when it had ended there already, and not before the provider says so", async () => {
    await subscribed();
    provider.faults.set("fetch", "down");
    expect(await cancel(now)).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
    expect(await planOf()).toBe("pro/active");
    provider.faults.clear();
    expect(await cancel(now)).toMatchObject({ status: 200, json: { success: true, subscription: { status: "canceled" } } });
  });

  it("covers a payment that was made before it and arrives after it", async () => {
    await link();
    provider.add("sub_a", "cus_a");
    expect(await cancel(now)).toMatchObject({ status: 200, json: { success: true } });
    await paid(events, -1, 29, { happened: -1 });
    expect(await new PlanService(db).hasFeature("ws_a", "deep_ai")).toBe(false);
  });

  it("two at once, and one beside a resume, never leave an answer that is not so", async () => {
    await subscribed();
    const both = await Promise.all([cancel(now), cancel(now)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    await subscribed("b", "ws_b");
    provider.during.set("fetch", () => resume({}, { ws: "ws_b" }));
    const answer = await cancel({}, { ws: "ws_b" });
    expect(provider.subs.get("sub_b")!.endsAt).toBeNull();
    expect((await linkOf("sub_b"))!.ends_at).toBeNull();
    expect(answer).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
  });
});

describe("which subscription is meant", () => {
  it("one that is not in force can be named, and the plan paid once stays", async () => {
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    await subscribed("a", "ws_a", 0.01);
    expect(await planOf()).toBe("life/active");
    expect(await cancel({ subscriptionId: "sub_a" })).toMatchObject({
      status: 200,
      json: { success: true, subscription: { plan_id: "life", cancel_at_period_end: false } },
    });
    expect(provider.subs.get("sub_a")!.endsAt).toBe(at(30));
  });

  it("another workspace's, or one nobody has, is 404, and nothing is asked", async () => {
    await subscribed();
    await subscribed("b", "ws_b");
    for (const go of [cancel, resume])
      for (const subscriptionId of ["sub_b", "sub_x"]) expect(await go({ subscriptionId })).toMatchObject({ status: 404, code: "NO_SUBSCRIPTION" });
    expect(await cancel({ subscriptionId: 7 })).toMatchObject({ status: 400 });
    expect(provider.calls).toEqual([]);
    expect(await planOf()).toBe("pro/active");
  });

  it("says that another one goes on, and a switch to a free plan ends all of them", async () => {
    await subscribed();
    await subscribed("b");
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true, other_subscription_goes_on: true } });
    provider.faults.set("endNow", "down");
    expect(await post("/subscriptions/change", { planId: "free" })).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
    expect(await planOf()).toMatch(/^pro/);
    provider.faults.clear();
    expect(await post("/subscriptions/change", { planId: "free" })).toMatchObject({ status: 200, json: { subscription: { plan_id: "free" } } });
    expect([...provider.subs.values()].every((s) => s.ended)).toBe(true);
  });

  it("without the permission nothing is asked", async () => {
    await subscribed();
    for (const go of [cancel, resume, portal]) expect(await go({}, { role: "member" })).toMatchObject({ status: 403 });
    expect(provider.calls).toEqual([]);
  });

  it("one the provider does not have, or no gateway to ask, is for the app's owner", async () => {
    await subscribed();
    for (const name of ["fetch", "endAtPeriodEnd"]) provider.faults.set(name, "unknown");
    expect(await cancel()).toMatchObject({ status: 409, code: "CANCEL_AT_PROVIDER" });
    expect(await cancel({}, { options: { gateway: { ...provider.gateway, subscriptions: undefined } } })).toMatchObject({
      status: 409,
      code: "CANCEL_AT_PROVIDER",
    });
    expect(await planOf()).toBe("pro/active");
  });
});

describe("found by the review", () => {
  it("a cancel at once beside another paid plan has to say which, so a repeat never ends the other", async () => {
    await subscribed();
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    expect(await planOf()).toBe("pro/active");
    expect(await cancel(now)).toMatchObject({ status: 409, code: "CANCEL_TARGET_NEEDED", json: { subscriptions: ["sub_a"] } });
    expect(provider.calls).toEqual([]);
    expect(await cancel({ ...now, paidOncePlanId: "pro" })).toMatchObject({ status: 409, code: "PLAN_NOT_IN_FORCE" });
    for (let i = 0; i < 2; i += 1)
      expect(await cancel({ ...now, subscriptionId: "sub_a" })).toMatchObject({ status: 200, json: { subscription: { plan_id: "life", status: "active" } } });
    expect(await cancel({ ...now, paidOncePlanId: "life" })).toMatchObject({ status: 200, json: { subscription: { status: "canceled" } } });
    expect((await cancel({ paidOncePlanId: 7 })).status).toBe(400);
  });

  it("one that goes on unpaid beside the plan in force can be found and canceled", async () => {
    await subscribed();
    await link("ws_a", "b");
    provider.add("sub_b", "cus_b");
    expect(await cancel(now)).toMatchObject({ status: 409, json: { subscriptions: expect.arrayContaining(["sub_a", "sub_b"]) } });
    const done = await cancel({ ...now, subscriptionId: "sub_a" });
    expect(done).toMatchObject({ status: 200, json: { other_subscriptions: ["sub_b"] } });
    expect(await cancel({ subscriptionId: "sub_b" })).toMatchObject({ status: 200 });
    expect(provider.subs.get("sub_b")!.ended).not.toBeNull();
  });

  it("a named plan paid once ends, and a repeat does not end the subscription beside it", async () => {
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    await subscribed("a", "ws_a", 0.01);
    expect(await cancel({ ...now, paidOncePlanId: "life" })).toMatchObject({ status: 200 });
    expect(await cancel({ ...now, paidOncePlanId: "life" })).toMatchObject({ status: 409, code: "PLAN_NOT_IN_FORCE" });
    expect(provider.subs.get("sub_a")!.ended).toBeNull();
  });

  it.each([
    ["at once", now],
    ["at its end", {}],
  ])("a plan paid once that runs underneath a subscription can be named, and is canceled %s; the subscription goes on", async (_when, how) => {
    await subscribed();
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    expect(await planOf()).toBe("pro/active");
    const other = await cancel({ ...how, paidOncePlanId: "basic" });
    expect(other).toMatchObject({ status: 409, code: "PLAN_NOT_IN_FORCE" });
    const done = await cancel({ ...how, paidOncePlanId: "life" });
    expect(done).toMatchObject({
      status: 200,
      json: { success: true, subscription: { plan_id: "pro", status: "active", cancel_at_period_end: false }, other_subscriptions: ["sub_a"] },
    });
    expect(provider.calls).toEqual([]);
    expect((await linkOf("sub_a"))!.ends_at).toBeNull();
    // What is left of it takes over when the subscription ends, or nothing does.
    await deliver(events, "canceled", 0, 0, { happened: 1 });
    expect(await later(30.01)).toMatchObject(how === now ? { plan_id: "free" } : { plan_id: "life", cancel_at_period_end: true });
    if (how === now) expect(await cancel({ ...how, paidOncePlanId: "life" })).toMatchObject({ status: 409, code: "PLAN_NOT_IN_FORCE" });
  });

  it("a resume without an id never restarts another subscription than the one in force", async () => {
    await subscribed();
    await subscribed("b", "ws_a", 0.01);
    await cancel({ subscriptionId: "sub_b" });
    await deliver(events, "canceled", 0, 0);
    expect(await resume()).toMatchObject({ status: 409, code: "SUBSCRIPTION_ENDED" });
    expect(provider.subs.get("sub_b")!.endsAt).not.toBeNull();
    expect(await resume({ subscriptionId: "sub_b" })).toMatchObject({ status: 200 });
  });

  it("a refused checkout names only ways that exist with the setting off", async () => {
    await link();
    const options = { recurringSubscriptions: false };
    const res = await post("/subscriptions/checkout", { planId: "life" }, { options });
    expect(res).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
    expect(res.text).not.toContain("/subscriptions/portal");
    expect((await post("/subscriptions/checkout", { planId: "life" })).text).toContain("/subscriptions/portal");
  });

  it("a switch that ended one subscription and could not end another says so", async () => {
    await subscribed();
    await subscribed("b");
    provider.subs.delete("sub_a");
    const res = await post("/subscriptions/change", { planId: "free" });
    expect(res).toMatchObject({ status: 409, code: "CANCEL_AT_PROVIDER", json: { unconfirmed_subscriptions: ["sub_a", "sub_b"] } });
    expect(res.text).not.toContain("nothing was changed");
  });
});

describe("a change that was made at the provider", () => {
  it("is shown here, whatever order the events come in, how often, and also after the answer it overtook", async () => {
    await subscribed();
    provider.subs.get("sub_a")!.endsAt = at(30);
    expect(await changed()).toMatchObject({ status: 200, json: { status: "applied" } });
    await changed();
    expect((await later(0)).cancel_at_period_end).toBe(true);
    // Taken back there while the older question is on its way: the older answer is not kept.
    provider.during.set("fetch", async () => {
      provider.subs.get("sub_a")!.endsAt = null;
      await changed();
    });
    await changed();
    expect((await later(0)).cancel_at_period_end).toBe(false);
  });

  it("is sent again when the provider cannot be asked, and is given up for one it does not have", async () => {
    await subscribed();
    provider.faults.set("fetch", "down");
    expect((await changed()).status).toBe(500);
    provider.faults.set("fetch", "unknown");
    expect(await changed()).toMatchObject({ status: 200, json: { status: "ignored" } });
  });

  it("that was never heard of: a payment for a period after the planned end takes it back", async () => {
    await subscribed();
    await cancel();
    await paid(events, 30, 60, { happened: 30 });
    expect((await linkOf("sub_a"))!.ends_at).toBeNull();
    expect((await later(61)).plan_id).toBe("pro");
  });

  it("asks nothing for a subscription that is unknown, or linked by the app's own code with the setting off", async () => {
    await subscribed();
    expect(await changed("sub_x")).toMatchObject({ json: { status: "ignored" } });
    expect(await changed("sub_a", { options: { recurringSubscriptions: false } })).toMatchObject({ json: { status: "ignored" } });
    expect(provider.calls).toEqual([]);
  });
});

describe("a resume", () => {
  it("is too late once it has ended, not certain without an answer, and nothing without a subscription", async () => {
    expect(await resume()).toMatchObject({ status: 404, code: "NO_SUBSCRIPTION" });
    await subscribed();
    await cancel();
    provider.faults.set("resume", "down");
    expect(await resume()).toMatchObject({ status: 502, code: "RESUME_NOT_CONFIRMED" });
    expect((await later(0)).cancel_at_period_end).toBe(true);
    provider.faults.clear();
    provider.subs.get("sub_a")!.ended = at(0);
    expect(await resume()).toMatchObject({ status: 409, code: "SUBSCRIPTION_ENDED" });
  });

  it("does not exist while the setting is off", async () => {
    await subscribed();
    for (const go of [resume, portal]) expect(await go({}, { options: { recurringSubscriptions: false } })).toMatchObject({ status: 404 });
    expect(await resume({}, { options: { paymentEnvironment: "production" } })).toMatchObject({ status: 503, code: "NOT_CONFIGURED" });
  });
});

describe("closing the open page", () => {
  it("makes room for another plan at once", async () => {
    await start("basic");
    expect(await start("pro")).toMatchObject({ status: 409, code: "START_PENDING" });
    expect(await close()).toMatchObject({ status: 200 });
    expect(provider.page().state.status).toBe("expired");
    expect(await start("pro")).toMatchObject({ status: 201 });
    expect(await close()).toMatchObject({ status: 200 });
    expect(await close()).toMatchObject({ status: 200 }); // none is open
  });

  it("links a page that was completed at that moment", async () => {
    await start();
    provider.complete();
    expect(await close()).toMatchObject({ status: 409, code: "ALREADY_SUBSCRIBED" });
    expect(await linkOf("sub_new")).not.toBeNull();
    expect(await start()).toMatchObject({ status: 409, code: "ALREADY_SUBSCRIBED" });
  });

  it("keeps the start open while it is not known that the page is closed", async () => {
    await start("basic");
    for (const name of ["expire", "fetchStart"]) {
      provider.faults.set(name, "down");
      expect(await close()).toMatchObject({ status: 502 });
      expect(await start("pro")).toMatchObject({ status: 409, code: "START_PENDING" });
      provider.faults.clear();
    }
    expect(await close()).toMatchObject({ status: 200 });
  });

  it("while the page is being made: nobody gets its address, and a new start is made", async () => {
    provider.during.set("start", close);
    const res = await start();
    expect(res).toMatchObject({ status: 201, json: { url: "https://pay.example/cs_2" } });
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(1);
  });
});

describe("the customer portal", () => {
  it("is only for the workspace's own customer, comes back to the app only, and is not cached or logged", async () => {
    await subscribed();
    await subscribed("b", "ws_b");
    const res = await portal({ returnPath: "/billing", customerId: "cus_b", workspaceId: "ws_b" });
    expect(res).toMatchObject({ status: 201, json: { url: `https://portal.example/cus_a?back=${encodeURIComponent("https://app.example/billing")}` } });
    for (const returnPath of ["//evil.example", "https://evil.example", "/\\evil.example"]) expect((await portal({ returnPath })).status).toBe(400);
    expect(await portal({}, { ws: "ws_c" })).toMatchObject({ status: 404, code: "NO_SUBSCRIPTION" });
    expect(provider.calls).toEqual(["portal"]);
  });

  it("never opens a customer that was made for another workspace", async () => {
    await db.prepare("INSERT INTO sub_provider_customers (workspace_id, customer_id, created_at) VALUES ('ws_b', 'cus_ws_b', ?)").bind(at(0)).run();
    await linkProviderSubscription(db, "ws_a", { ...TERMS, subscriptionId: "sub_z", customerId: "cus_ws_b" }, OPTIONS);
    expect(await portal()).toMatchObject({ status: 404 });
  });

  it("is not handed out while it lets the customer change the plan, or is not set up", async () => {
    await subscribed();
    provider.planChanges = true;
    const res = await portal();
    expect(res).toMatchObject({ status: 503, code: "PORTAL_NOT_READY" });
    expect(res.text).not.toContain("portal.example");
    provider.planChanges = false;
    provider.faults.set("portal", "refused");
    expect(await portal()).toMatchObject({ status: 503, code: "PORTAL_NOT_READY" });
    provider.faults.set("portal", "down");
    expect(await portal()).toMatchObject({ status: 502 });
  });

  it("is the way back after a failed renewal: the plan returns with the payment", async () => {
    await link();
    await paid(events, -34, -4, { happened: -34 });
    await deliver(events, "payment_failed", -4, 26, { happened: -4 });
    provider.add("sub_a", "cus_a");
    expect(await planOf()).toBe("free/active");
    expect(await portal()).toMatchObject({ status: 201 });
    await paid(events, -4, 26);
    expect(await planOf()).toBe("pro/active");
  });
});

describe("the findings of the last check of the first part", () => {
  it("a refused call does not leave a second page payable: the page of a closed start goes to nobody", async () => {
    // Two calls for one start: the other one is refused, and closes the start, before this one has stored its page's id.
    provider.during.set("start", async () => {
      await db.prepare("UPDATE sub_subscription_starts SET status = 'closed', closed_reason = 'refused' WHERE status = 'open'").run();
    });
    const res = await start();
    const open = await db.prepare("SELECT provider_session_id AS id FROM sub_subscription_starts WHERE status = 'open'").all<{ id: string }>();
    expect(res.status).toBe(201);
    expect(open.results.map((r) => `https://pay.example/${r.id}`)).toEqual([res.json.url]);
    expect(await count("sub_subscription_starts", "status = 'closed' AND provider_session_id IS NOT NULL")).toBe(0);
  });

  it.each(["not_known", "not_asked"])("a start closed as %s keeps its workspace from being deleted until the owner settled it", async (reason) => {
    await start();
    await db.prepare("UPDATE sub_subscription_starts SET status = 'closed', closed_reason = ?, expires_at = ?").bind(reason, at(-1)).run();
    expect(await refusal()).toMatchObject({ code: "SUBSCRIPTION_STARTING" });
    await db.prepare("UPDATE sub_subscription_starts SET closed_reason = 'owner'").run();
    expect(await refusal()).toBeNull();
  });

  it("a payment made after the end the owner recorded shows that it goes on", async () => {
    const record = vi.fn(async () => ({}) as never);
    await subscribed();
    const markedAt = { ...OPTIONS, nowMs: Date.parse(at(1)) };
    expect(await endProviderSubscription(db, "ws_a", "sub_a", markedAt)).toBe(true);
    expect(await refusal()).toBeNull();
    // One made before it says nothing.
    await paid(events, -30, 0, { happened: -30 });
    expect((await linkOf("sub_a"))!.canceled_at).not.toBeNull();
    const app = appWith({ auditRecorder: { record } });
    await paid(app, 30, 60, { happened: 30 });
    expect((await linkOf("sub_a"))!.canceled_at).toBeNull();
    expect(await refusal()).toMatchObject({ code: "SUBSCRIPTION_ACTIVE" });
    expect(JSON.stringify(record.mock.calls)).toContain("subscription.provider_end_contradicted");
    expect((await later(61)).plan_id).toBe("pro"); // with its grace period
    // It can be recorded again, and the provider's own end stands whatever was paid.
    expect(await endProviderSubscription(db, "ws_a", "sub_a", { ...OPTIONS, nowMs: Date.parse(at(31)) })).toBe(true);
    await deliver(events, "canceled", 0, 0, { happened: 40 });
    await paid(events, 60, 90, { happened: 60 });
    expect((await linkOf("sub_a"))!.canceled_at).toBe(at(40));
  });
});

describe("deleting the workspace", () => {
  it("is refused with a way that works in the app", async () => {
    await start();
    expect((await refusal())!.message).toContain("/subscriptions/start/close");
    provider.complete();
    await close();
    expect((await refusal())!.message).toContain("immediately: true");
    expect(await cancel(now)).toMatchObject({ status: 200 });
    expect(await refusal()).toBeNull();
  });
});
