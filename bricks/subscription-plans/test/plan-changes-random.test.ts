// Story 14.11: one subscription whose terms change at the provider, with failures, retries and a cancel in the app, in random
// orders. Kept apart from plan-state.test.ts, whose random orders have several subscriptions and no change of terms.
import { beforeEach, expect, it } from "vitest";
import type { SubscriptionEvent } from "@tangebricks/sdk";
import { PlanService, applySubscriptionEvent, changeLinkedTerms, linkProviderSubscription } from "../src/index.ts";
import { at, db, reset } from "./support/billing.ts";

// A small generator with a fixed seed (mulberry32), so a failure can be repeated.
let seed = 14_110_002;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const chance = (p: number) => random() < p;

interface Fact {
  type: SubscriptionEvent["type"];
  from: number;
  to: number;
  happened: number;
  /** The terms it is on (a failure without one is on the last): 0 a yearly plan, 1 a dearer monthly one, 2 a cheaper monthly one. */
  epoch?: number;
}
const TERMS = [
  { planId: "year", amountMinor: 3000 },
  { planId: "pro", amountMinor: 4900 },
  { planId: "basic", amountMinor: 900 },
];
const YEAR: Fact = { type: "paid", from: -30, to: 335, happened: -28, epoch: 0 };
const ALL: Fact[] = [
  YEAR,
  { type: "paid", from: -395, to: -30, happened: -395, epoch: 0 },
  { type: "payment_failed", from: -30, to: 335, happened: -30, epoch: 0 },
  { type: "payment_failed", from: -30, to: 335, happened: -29, epoch: 0 },
  { type: "payment_failed", from: -30, to: 335, happened: -27, epoch: 0 }, // the provider's times may be out of step
  { type: "payment_failed", from: -30, to: 335, happened: 20, epoch: 0 }, // tried once more after the terms changed
  { type: "paid", from: -1, to: 29, happened: -1, epoch: 1 },
  { type: "payment_failed", from: 29, to: 59, happened: 29, epoch: 1 },
  { type: "payment_failed", from: 29, to: 59, happened: 30, epoch: 1 },
  { type: "paid", from: 29, to: 59, happened: 31, epoch: 1 },
  { type: "payment_failed", from: 40, to: 70, happened: 40, epoch: 2 },
  { type: "paid", from: 40, to: 70, happened: 41, epoch: 2 },
  { type: "payment_failed", from: 70, to: 100, happened: 70 },
  { type: "canceled", from: 0, to: 0, happened: 35 },
];
type Cancel = { day: number; atOnce: boolean } | null;
type Move = { event: Fact } | { terms: number } | { cancel: NonNullable<Cancel> };

/**
 * One order in which the facts may arrive. A payment can only be applied while its own terms are the linked ones, so it
 * arrives between the two changes; a failure or the provider's cancel arrives anywhere, and anything arrives twice. A
 * cancel in the app has a place of its own: payments made before it arrive on either side of it (but the one it cancels has
 * arrived), payments made after it arrive after it.
 */
function arrange(facts: Fact[], cancel: Cancel, changes: number): Move[] {
  const line: Move[] = [];
  for (let epoch = 0; epoch <= changes; epoch += 1) {
    if (epoch > 0) line.push({ terms: epoch });
    if (cancel && epoch === (cancel.day < 0 ? 0 : 1)) line.push({ cancel });
  }
  const insert = (event: Fact, low: number, high: number) => line.splice(low + Math.floor(random() * (high - low + 1)), 0, { event });
  const where = (test: (move: Move) => boolean) => line.findIndex(test);
  for (const fact of facts.filter((f) => f.type === "paid").sort(() => random() - 0.5)) {
    const change = where((m) => "terms" in m && m.terms === fact.epoch);
    const next = where((m) => "terms" in m && m.terms === fact.epoch! + 1);
    const at = where((m) => "cancel" in m);
    let low = change + 1;
    let high = next < 0 ? line.length : next;
    if (at >= 0 && fact === YEAR) high = Math.min(high, at);
    if (at >= 0 && fact.happened > cancel!.day) low = Math.max(low, at + 1);
    insert(fact, low, high);
  }
  for (const fact of facts.filter((f) => f.type !== "paid")) insert(fact, 0, line.length);
  for (const fact of facts.filter(() => chance(0.3))) insert(fact, where((m) => "event" in m && m.event === fact) + 1, line.length);
  return line;
}

const DAYS = [12, 28.9, 29.1, 31.9, 32.1, 58.9, 59.1, 61.9, 62.1, 69.9, 70.1, 72.9, 73.1, 334.9, 335.1, 337.9, 338.1];

beforeEach(async () => {
  await reset();
  await new PlanService(db).createPlan("year", "Year", 3000, "year");
});

it("changed terms, cancels and cleared failures lead to one end state in any order", async () => {
  for (let round = 0; round < 60; round += 1) {
    const changes = Math.floor(random() * 3);
    // One round in four has an unpaid year and only the first payment on the new terms, which has to settle it alone.
    const sparse = round % 4 === 3;
    const cancel: Cancel = !sparse && chance(0.5) ? { day: changes > 0 && chance(0.5) ? 10 : -5, atOnce: chance(0.5) } : null;
    const facts = ALL.filter((f) => {
      if ((f.epoch ?? 0) > changes || (sparse && f.type === "paid" && (f === YEAR || f.happened > 20))) return false;
      return round < 6 || chance(0.65) || (f === YEAR && cancel !== null);
    });
    const outcomes = new Set<string>();
    for (let run = 0; run < 6; run += 1) {
      const id = `t${round}_${run}`;
      const ids = { subscriptionId: `sub_${id}`, customerId: `cus_${id}` };
      const line = arrange(facts, cancel, changes);
      const order = `round ${round}, run ${run}: ${JSON.stringify(line)}`;
      let day = -6; // the clock: the cancel happens on its day, everything else before or after it
      const options = () => ({ graceDays: 3, credits: {}, nowMs: Date.parse(at(day)) });
      await linkProviderSubscription(db, id, { ...ids, ...TERMS[0]!, currency: "INR" }, options());
      for (const move of line) {
        if ("terms" in move) {
          await changeLinkedTerms(db, id, ids.subscriptionId, { ...TERMS[move.terms]!, currency: "INR" }, { credits: {} });
        } else if ("cancel" in move) {
          day = move.cancel.day;
          const done = await new PlanService(db, "free", {}, () => Date.parse(at(day))).cancelSubscription(id, move.cancel.atOnce);
          expect(done, order).toBe(true);
        } else {
          const { event } = move;
          await applySubscriptionEvent(
            db,
            {
              eventId: `${id}_${ALL.indexOf(event)}`,
              type: event.type,
              occurredAt: at(event.happened),
              ...ids,
              ...(event.type === "canceled" ? {} : { period: { start: at(event.from), end: at(event.to) } }),
              ...(event.type === "paid" ? { amountMinor: TERMS[event.epoch!]!.amountMinor, currency: "INR" } : {}),
            },
            options(),
          );
        }
      }

      // What the facts say, worked out here on its own: the last terms that were paid for, and the last end paid on them.
      const payments = facts.filter((f) => f.type === "paid");
      const epoch = Math.max(-1, ...payments.map((f) => f.epoch!));
      const until = Math.max(...payments.filter((f) => f.epoch === epoch).map((f) => f.to));
      const stopped = cancel !== null && !payments.some((f) => f.happened > cancel.day);
      const ended = facts.some((f) => f.type === "canceled");
      // A failure counts until its period is paid, or a later payment reaches it, or a payment on later terms replaces it.
      const open = facts.filter(
        (f) =>
          f.type === "payment_failed" &&
          f.to > until &&
          !payments.some((p) => p.epoch! > (f.epoch ?? changes) || (p.from === f.from && p.to === f.to) || (p.happened > f.happened && p.to >= f.to)),
      );
      const seen: string[] = [];
      for (const on of DAYS) {
        const sub = await new PlanService(db, "free", {}, () => Date.parse(at(on))).getSubscription(id);
        const access = sub.plan_id !== "free" && sub.status !== "canceled";
        const entitled = epoch >= 0 && !(stopped && cancel!.atOnce) && on < until + (stopped || ended ? 0 : 3);
        expect(access, `${order}: access on day ${on}`).toBe(entitled);
        if (access) {
          expect(sub.plan_id, order).toBe(TERMS[epoch]!.planId);
          expect(sub.status, `${order}: day ${on}`).toBe(open.length > 0 && !stopped && !ended ? "past_due" : "active");
          expect(sub.cancel_at_period_end, order).toBe(stopped);
        }
        seen.push(`${sub.plan_id}/${sub.status}/${sub.plan_id === "free" ? "" : sub.current_period_end}/${sub.past_due_since ?? ""}`);
      }
      const stored = await db
        .prepare(
          "SELECT paid_plan_id, paid_through, access_ends_at, canceled_at, failed_period, failed_since, stopped_period, stopped_now, dunning_next_at IS NULL AS quiet FROM sub_provider_links WHERE workspace_id = ?",
        )
        .bind(id)
        .first();
      expect(stored, `${order}: open failures`).toMatchObject({
        failed_period: open.length > 0 ? at(Math.max(...open.map((f) => f.to))) : null,
        failed_since: open.length > 0 ? at(Math.min(...open.map((f) => f.happened))) : null,
      });
      outcomes.add(JSON.stringify([stored, seen]));
    }
    expect([...outcomes], `round ${round}`).toHaveLength(1);
  }
}, 120_000);
