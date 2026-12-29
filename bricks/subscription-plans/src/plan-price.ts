/**
 * Story 14.12: how prices of plans with different intervals are compared: by what they cost over the same time. A year is
 * twelve months, and a plan paid once counts as the ten years it buys. The price for ten years keeps it a whole number.
 */
const PERIODS_IN_TEN_YEARS: Readonly<Record<string, number>> = { month: 120, year: 10, one_time: 1 };

/** What the plan costs over ten years, in the minor unit. For comparing only, never charged. Above 0 exactly when the price is. */
export const comparablePrice = (plan: { price_cents: number; billing_interval: string }): number =>
  plan.price_cents * (PERIODS_IN_TEN_YEARS[plan.billing_interval] ?? 1);

/** The same in SQL, for a joined `sub_plans` row. NULL when there is no such row. */
export const comparablePriceSql = (alias: "p" | "t"): string =>
  `${alias}.price_cents * CASE ${alias}.billing_interval ${Object.entries(PERIODS_IN_TEN_YEARS)
    .map(([interval, periods]) => `WHEN '${interval}' THEN ${periods}`)
    .join(" ")} ELSE 1 END`;
