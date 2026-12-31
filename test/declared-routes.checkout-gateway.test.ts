import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway } from "@tangebricks/sdk";
import { createFakeGateway } from "@tangebricks/credit-wallet";
import { stubWorkspaceContext } from "../bricks/multi-workspace/test/support/stub-workspace-context.ts";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/checkout-gateway/brick.manifest.json";
import migration1 from "../bricks/checkout-gateway/migrations/0001_checkout_gateway.sql?raw";
import migration2 from "../bricks/checkout-gateway/migrations/0002_verified_payments.sql?raw";
import { createCheckoutRoutes } from "../bricks/checkout-gateway/src/index.ts";
import type { CheckoutEnv } from "../bricks/checkout-gateway/src/middleware.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as D1Like;

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["pay_invoices", "pay_checkout_sessions"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration1, migration2]) await applyMigration(db, sql);
});

function appWith(gateway?: PaymentGateway) {
  const app = new Hono<CheckoutEnv>();
  app.use("*", stubWorkspaceContext);
  return app.route("/", createCheckoutRoutes(gateway ? { gateway, currency: "INR" } : {}));
}

it("every route takes and answers what the manifest declares", async () => {
  const declared = declaredRoutes(manifest, {
    unseen: { "POST /checkout/sessions 201 answer.session.completed_at: string": "a new session is not paid yet" },
  });
  declared.sameAs(createCheckoutRoutes());
  const gateway = createFakeGateway();
  const app = appWith(gateway);
  const withProvider = declared.sender(app, { DB: db });
  const withoutProvider = declared.sender(appWith(), { DB: db });
  const as = (user: string, role: string) => ({ "x-workspace-id": "ws_declared", "x-test-user": user, "x-test-role": role });
  const ann = as("ann", "owner");
  const bob = as("bob", "member");
  const items = [{ description: "Pro plan", quantity: 2, unitAmountCents: 5000 }];

  const { session } = await withProvider("POST /checkout/sessions", bob, { body: { countryCode: "IN", lineItems: items } });
  const full = { amountCents: 10_000, currency: "usd", gateway: "custom", customerEmail: "ann@test.io", customerPhone: "+15550100200" };
  const placeholder = await withoutProvider("POST /checkout/sessions", ann, { body: { ...full, metadata: { cart: [1, null] }, lineItems: items } });
  // Too long for the column, so the session does not say who started it.
  const nameless = await withoutProvider("POST /checkout/sessions", as("u".repeat(201), "member"), { body: { lineItems: items } });

  gateway.setOrder(session.id, { status: "PAID" });
  const hook = await gateway.signWebhook(session.id);
  expect((await app.request("/checkout/webhook", { method: "POST", headers: hook.headers, body: hook.body }, { DB: db })).status).toBe(200);

  // The member who started it reads it without the two fields that are for `sessions.read`.
  const own = await withProvider("GET /checkout/sessions/:id", bob, { values: { id: session.id } });
  expect(own.session).not.toHaveProperty("provider_ref");
  for (const { id } of [session, placeholder.session, nameless.session]) {
    const read = await withProvider("GET /checkout/sessions/:id", ann, { values: { id } });
    expect(read.session).toHaveProperty("line_items_json");
  }

  await withProvider("GET /checkout/invoices", ann);
  const { invoices } = await withProvider("GET /checkout/invoices", ann);
  await withProvider("GET /checkout/invoices/:id", ann, { values: { id: invoices[0].id } });
  // No route writes these two today; the table allows them, and an app that imports its old invoices has them.
  await db.prepare("UPDATE pay_invoices SET session_id = NULL, billing_details_json = ?").bind('{"name":"Ann"}').run();
  await withProvider("GET /checkout/invoices", ann);
  await withProvider("GET /checkout/invoices/:id", ann, { values: { id: invoices[0].id } });
  declared.finish();
});
