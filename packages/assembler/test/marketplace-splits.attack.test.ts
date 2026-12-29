// Issue #154: marketplace-splits in a real assembled app (test/support/blueprints.ts MARKETPLACE_SPLITS_BLUEPRINT), in
// workerd. The brick is quarantined, so the max-compatible app of cross-tenant.fuzz.test.ts leaves it out; this suite runs
// that suite's attack classes on each of its routes. Alice owns workspace A, Bob owns B, Carol is a plain member of A.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, joinAsMember, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/marketplace-splits/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/marketplace-splits/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
const TABLES = ["split_contracts", "split_transactions", "split_payouts", "split_balances", "split_ledger"];
/** In every value B owns, so a leak of B's data shows in the text of a reply. */
const B_VENDOR = "bobs-vendor";

interface Row {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}
/** Every route of the brick, aimed at `vendorId`. */
const routes = (vendorId: string): Row[] => [
  { method: "POST", path: "/api/marketplace/contracts", body: { vendorId, escrowDays: 0 } },
  { method: "GET", path: `/api/marketplace/contracts/${vendorId}` },
  { method: "POST", path: "/api/marketplace/splits", body: { vendorId, orderId: "attack", grossAmountCents: 100, idempotencyKey: "attack" } },
  { method: "GET", path: `/api/marketplace/balances/${vendorId}` },
  { method: "POST", path: "/api/marketplace/payouts", body: { vendorId, amountCents: 1, idempotencyKey: "attack" } },
  { method: "GET", path: `/api/marketplace/payouts?vendorId=${vendorId}` },
];
const named = (rows: Row[]) => rows.map((r) => [`${r.method} ${r.path}`, r] as const);

let wsA = "";
let wsB = "";

const rowsOf = async (ws: string) =>
  JSON.stringify(await Promise.all(TABLES.map(async (t) => (await db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY 1`).bind(ws).all()).results)));

async function workspaceOf(user: string): Promise<string> {
  const created = await call(app!, "POST", "/api/workspaces", { user, body: { name: `${user}'s` } });
  expect(created.status).toBe(201);
  return (JSON.parse(created.text) as { workspace: { id: string } }).workspace.id;
}

/** `user` sets up a vendor in `ws` with 1000 released and 400 of it paid out. */
async function seed(user: string, ws: string, vendorId: string): Promise<void> {
  for (const [path, body] of [
    ["contracts", { vendorId, platformFeePercent: 0, escrowDays: 0 }],
    ["splits", { vendorId, orderId: `${vendorId}-order`, grossAmountCents: 1000, idempotencyKey: "seed" }],
    ["payouts", { vendorId, amountCents: 400, idempotencyKey: "seed" }],
  ] as const) {
    expect((await call(app!, "POST", `/api/marketplace/${path}`, { user, ws, body })).status, path).toBe(201);
  }
}

beforeEach(async () => {
  await resetAndMigrate(db, sql);
  wsA = await workspaceOf("alice");
  wsB = await workspaceOf("bob");
  await joinAsMember(app!, wsA, "alice", "carol");
  await seed("alice", wsA, "alices-vendor");
  await seed("bob", wsB, B_VENDOR);
});

describe("marketplace-splits under attack in an assembled app (issue #154)", () => {
  test("the table below covers every route the app mounts for the brick", () => {
    const mounted = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes
      .filter((r) => r.path.startsWith("/api/marketplace/") && !r.path.endsWith("*") && r.method !== "ALL")
      .map((r) => `${r.method} ${r.path.replace(":vendorId", "v")}`);
    expect([...new Set(mounted)].sort()).toEqual(
      routes("v")
        .map((r) => `${r.method} ${r.path.split("?")[0]}`)
        .sort(),
    );
  });

  test.each(named(routes(B_VENDOR)))("UNAUTH: %s refuses a caller who is not signed in", async (_name, r) => {
    const before = await rowsOf(wsB);
    const reply = await call(app!, r.method, r.path, { ws: wsB, body: r.body });
    expect(reply.status).toBe(401);
    expect(await rowsOf(wsB)).toBe(before);
  });

  test.each(named(routes(B_VENDOR)))("HEADER_B: %s refuses Alice naming workspace B", async (_name, r) => {
    const before = await rowsOf(wsB);
    for (const header of [wsB, `${wsA},${wsB}`, `${wsB},${wsA}`]) {
      const reply = await call(app!, r.method, r.path, { user: "alice", ws: header, body: r.body });
      expect(reply.status, header).toBeGreaterThanOrEqual(400);
      expect(reply.status, header).toBeLessThan(500);
      expect(reply.text).not.toContain(`${B_VENDOR}-order`);
    }
    expect(await rowsOf(wsB)).toBe(before);
  });

  test.each(named(routes("alices-vendor")))("QUERY_B and BODY_B: %s never reads or changes workspace B", async (_name, r) => {
    const before = await rowsOf(wsB);
    const smuggled = { workspaceId: wsB, workspace_id: wsB };
    const path = `${r.path}${r.path.includes("?") ? "&" : "?"}workspaceId=${wsB}&workspace_id=${wsB}`;
    const reply = await call(app!, r.method, path, { user: "alice", ws: wsA, ...(r.body ? { body: { ...r.body, ...smuggled } } : {}) });
    expect(reply.status).toBeLessThan(300);
    expect(reply.text).not.toContain(wsB);
    expect(reply.text).not.toContain(B_VENDOR);
    expect(await rowsOf(wsB)).toBe(before);
  });

  test("ID_GUESS: B's vendor id is 404 in workspace A, and lists nothing", async () => {
    const before = await rowsOf(wsB);
    for (const r of routes(B_VENDOR).filter((x) => /contracts\/|balances\//.test(x.path) || (x.method === "POST" && x.path.endsWith("payouts")))) {
      const reply = await call(app!, r.method, r.path, { user: "alice", ws: wsA, body: r.body });
      expect(reply.status, `${r.method} ${r.path}`).toBe(404);
    }
    const list = await call(app!, "GET", `/api/marketplace/payouts?vendorId=${B_VENDOR}`, { user: "alice", ws: wsA });
    expect(JSON.parse(list.text)).toEqual({ payouts: [] });
    expect(await rowsOf(wsB)).toBe(before);
  });

  test("ID_GUESS: B's idempotency keys and order id mean nothing in workspace A", async () => {
    for (const [path, body] of [
      ["splits", { vendorId: B_VENDOR, orderId: "bobs-order", grossAmountCents: 50, idempotencyKey: "bobs-key" }],
      ["payouts", { vendorId: B_VENDOR, amountCents: 50, idempotencyKey: "bobs-key" }],
    ] as const) {
      expect((await call(app!, "POST", `/api/marketplace/${path}`, { user: "bob", ws: wsB, body })).status).toBe(201);
    }
    const before = await rowsOf(wsB);
    // Other values under B's keys: 409 here would tell Alice that the key is in use somewhere.
    for (const [path, body] of [
      ["splits", { vendorId: "alices-vendor", orderId: "bobs-order", grossAmountCents: 70, idempotencyKey: "bobs-key" }],
      ["payouts", { vendorId: "alices-vendor", amountCents: 7, idempotencyKey: "bobs-key" }],
    ] as const) {
      const reply = await call(app!, "POST", `/api/marketplace/${path}`, { user: "alice", ws: wsA, body });
      expect(reply.status, path).toBe(201);
      expect(reply.text).not.toContain(B_VENDOR);
    }
    expect(await rowsOf(wsB)).toBe(before);
  });

  test.each(named(routes("alices-vendor").filter((r) => r.method === "POST")))("ROLE_ESCALATION: %s refuses a plain member", async (_name, r) => {
    const before = await rowsOf(wsA);
    const reply = await call(app!, r.method, r.path, { user: "carol", ws: wsA, body: r.body });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.text)).toMatchObject({ error: { code: "FORBIDDEN_PERMISSION" }, permission: expect.stringMatching(/^marketplace-splits\//) });
    expect(await rowsOf(wsA)).toBe(before);
  });
});
