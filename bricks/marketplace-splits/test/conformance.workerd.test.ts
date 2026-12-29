import { Hono } from "hono";
import type { D1Like } from "@tangebricks/sdk";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { conformanceContext } from "../../multi-workspace/test/support/conformance-context.ts";
import { MarketplaceSplitsService, createMarketplaceSplitsRoutes } from "../src/index.ts";

// The routes read the workspace from the verified context only; conformanceContext stands in for the identity and
// workspace middleware.
const app = new Hono();
app.use("*", conformanceContext());
app.route("/", createMarketplaceSplitsRoutes());

const json = { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" };

runBrickConformance({
  brickDir: "bricks/marketplace-splits",
  app,
  seed: async (db: D1Like, { workspaceA, workspaceB }) => {
    const service = new MarketplaceSplitsService(db);
    // Different amounts in A and B, so B's own rows can be told from a leak of A's.
    for (const [ws, cents] of [
      [workspaceA, 7000],
      [workspaceB, 300],
    ] as const) {
      await service.setVendorContract({ workspaceId: ws, vendorId: "shared", platformFeePercent: 0, escrowDays: 0 });
      await service.processSplit({ workspaceId: ws, vendorId: "shared", orderId: "seed", grossAmountCents: cents, idempotencyKey: "seed" });
      await service.requestPayout({ workspaceId: ws, vendorId: "shared", amountCents: 100, idempotencyKey: "seed" });
    }
    await service.setVendorContract({ workspaceId: workspaceA, vendorId: "only_a", platformFeePercent: 0, escrowDays: 0 });
    await service.processSplit({ workspaceId: workspaceA, vendorId: "only_a", orderId: "own", grossAmountCents: 50, idempotencyKey: "own" });
    // The idempotency check runs in a workspace of its own.
    await service.setVendorContract({ workspaceId: "ws_conf_idemp", vendorId: "shared", platformFeePercent: 0, escrowDays: 0 });
    await service.processSplit({ workspaceId: "ws_conf_idemp", vendorId: "shared", orderId: "seed", grossAmountCents: 5000, idempotencyKey: "seed" });
  },
  testRequests: [
    { method: "GET", path: "/marketplace/payouts?workspaceId=ws_conf_alpha" },
    { method: "GET", path: "/marketplace/balances/shared?workspaceId=ws_conf_alpha" },
    { method: "GET", path: "/marketplace/contracts/only_a" },
    { method: "GET", path: "/marketplace/balances/only_a" },
    { method: "POST", path: "/marketplace/payouts", body: { workspaceId: "ws_conf_alpha", vendorId: "only_a", amountCents: 1, idempotencyKey: "steal" } },
    {
      method: "POST",
      path: "/marketplace/splits",
      body: { workspaceId: "ws_conf_alpha", vendorId: "shared", orderId: "x", grossAmountCents: 5, idempotencyKey: "x" },
    },
  ],
  writeRequests: [
    { method: "POST", path: "/marketplace/splits", body: { vendorId: "shared", orderId: "idem", grossAmountCents: 100 } },
    { method: "POST", path: "/marketplace/payouts", body: { vendorId: "shared", amountCents: 100 } },
  ],
  errorRequests: [
    // No identity or workspace.
    { method: "GET", path: "/marketplace/payouts" },
    { method: "POST", path: "/marketplace/payouts", body: { vendorId: "shared", amountCents: 1 } },
    // A plain member, a bad body, a missing key, an unknown vendor.
    { method: "POST", path: "/marketplace/payouts", headers: { ...json, "x-test-role": "member" }, body: { vendorId: "shared", amountCents: 1 } },
    { method: "POST", path: "/marketplace/contracts", headers: json, body: "{not json" },
    { method: "POST", path: "/marketplace/splits", headers: json, body: { vendorId: "shared", orderId: "o", grossAmountCents: -1 } },
    { method: "POST", path: "/marketplace/splits", headers: json, body: { vendorId: "shared", orderId: "o", grossAmountCents: 1 } },
    { method: "GET", path: "/marketplace/balances/nobody", headers: json },
  ],
});
