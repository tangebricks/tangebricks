import type { D1Like } from "@tangebricks/sdk";
import { keepOfferedInterval } from "./plan-offer.ts";

/**
 * Story 3.7: plans declared by configuration. The `planCatalog` setting (`"free:0:month,pro:100:month"`: a plan id, its
 * price in the payment currency's minor unit, and its billing interval) makes those plan rows exist with exactly that
 * price and interval, so a template can ship a paid plan without an operator call. Configuration owns them: a declared
 * plan's price and interval are written on the first request each isolate serves, and `POST /plans` refuses to change a
 * declared plan (409 PLAN_CONFIGURED). A plan's name and features are kept as an operator or an earlier row set them.
 */

export type BillingInterval = "month" | "year" | "one_time";

export interface CatalogPlan {
  id: string;
  name: string;
  priceCents: number;
  billingInterval: BillingInterval;
}

const ENTRY = "[a-z0-9][a-z0-9_.-]{0,63}:[0-9]{1,9}:(?:month|year|one_time)";
/** The `planCatalog` setting's format (the manifest declares the same pattern): up to 20 entries. */
export const PLAN_CATALOG_PATTERN = new RegExp(`^(|${ENTRY}(,${ENTRY}){0,19})$`);

/** Parses the `planCatalog` setting. The first entry for a plan id wins. Throws RangeError on a malformed value. */
export function parsePlanCatalog(spec: string | undefined): CatalogPlan[] {
  if (spec === undefined || spec === "") return [];
  if (!PLAN_CATALOG_PATTERN.test(spec))
    throw new RangeError(`planCatalog: "${spec.slice(0, 80)}" is not plan:price:interval[,...] (for example free:0:month,pro:100:month)`);
  const plans = new Map<string, CatalogPlan>();
  for (const entry of spec.split(",")) {
    const [id, price, interval] = entry.split(":") as [string, string, BillingInterval];
    if (!plans.has(id)) plans.set(id, { id, name: id.charAt(0).toUpperCase() + id.slice(1), priceCents: Number(price), billingInterval: interval });
  }
  return [...plans.values()];
}

/** Writes every declared plan with its configured price and interval (name and features are kept). */
export async function writePlanCatalog(db: D1Like, plans: readonly CatalogPlan[]): Promise<void> {
  if (plans.length === 0) return;
  await db.batch(
    plans.flatMap((plan) => [
      keepOfferedInterval(db, plan.id, plan.billingInterval),
      db
        .prepare(
          "INSERT INTO sub_plans (id, name, price_cents, billing_interval, features_json) VALUES (?, ?, ?, ?, '{}') " +
            "ON CONFLICT (id) DO UPDATE SET price_cents = excluded.price_cents, billing_interval = excluded.billing_interval",
        )
        .bind(plan.id, plan.name, plan.priceCents, plan.billingInterval),
    ]),
  );
}

/**
 * The catalog writer of one routes instance: one write per database object per isolate, before the first request is
 * served; a failed write is tried again on the next request.
 */
export function planCatalogEnsurer(plans: readonly CatalogPlan[]): (db: D1Like) => Promise<void> {
  const ensured = new WeakMap<object, Promise<void> | undefined>();
  return (db) => {
    if (plans.length === 0) return Promise.resolve();
    const existing = ensured.get(db);
    if (existing) return existing;
    const write = writePlanCatalog(db, plans);
    ensured.set(db, write);
    write.catch(() => ensured.set(db, undefined));
    return write;
  };
}
