-- subscription-plans 0007 (story 14.38): an order keeps what was offered when its checkout started. Adds only.
-- billing_interval: what the amount buys once: a month, a year, or a plan paid once. The verified payment applies this one,
-- not the one the plan has by then. NULL: the order is from before this migration, or it is a period of a linked
-- subscription (its provider says how long that is). An open order with NULL gets the plan's interval in the same write that
-- changes it on the plan (src/plan-offer.ts), and without such a write the plan's own is used.
-- credits: the whole plan credits offered (0: none). NULL: not stored, so the planCredits setting of the moment counts.
ALTER TABLE sub_plan_orders ADD COLUMN billing_interval TEXT CHECK (billing_interval IN ('month', 'year', 'one_time'));
ALTER TABLE sub_plan_orders ADD COLUMN credits INTEGER CHECK (credits >= 0);
-- Only the open orders with no stored interval, so it stays small.
CREATE INDEX IF NOT EXISTS sub_plan_orders_unstored_interval_idx ON sub_plan_orders(plan_id) WHERE status = 'pending' AND billing_interval IS NULL;
