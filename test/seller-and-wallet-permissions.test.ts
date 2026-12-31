// Story 14.47: who may read sellers' numbers (marketplace-splits) and the credit history (credit-wallet), and who may
// spend, top up, transfer and set prices, with the real workspace middleware and grants that rbac-policy holds.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { API_KEY_AUTHENTICATION, AUTHENTICATED_BY_VAR, PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { createFakeGateway, createWallet, createWalletRoutes } from "../bricks/credit-wallet/src/index.ts";
import { MarketplaceSplitsService, createMarketplaceSplitsRoutes } from "../bricks/marketplace-splits/src/index.ts";
import { workspaceMiddleware } from "../bricks/multi-workspace/src/index.ts";
import { RbacService, permissionResolverMiddleware } from "../bricks/rbac-policy/src/index.ts";

const db = env.DB as unknown as D1Like;
const sql = import.meta.glob("../bricks/{multi-workspace,rbac-policy,credit-wallet,marketplace-splits}/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const WS = "ws_market";
type ExportTenant = (db: D1Like, subject: { workspaceId: string; userId?: string }) => Promise<Record<string, any>>;
// The export an app gets from the assembler, of an app with multi-workspace.
const generated = import.meta.glob("../out/two-brick/src/privacy.generated.ts", { eager: true }) as Record<string, { exportTenant: ExportTenant }>;

/** `x-key-role`: the request comes with an API key of that role. `x-no-ctx`: a host that sets `workspace` only. */
function appWith(options: { rbac?: boolean } = {}) {
  const app = new Hono<any>();
  app.use("*", async (c, next) => {
    const uid = c.req.header("x-test-user") ?? "";
    c.set("user", { uid, email: `${uid}@market.test` });
    const keyRole = c.req.header("x-key-role");
    const bare = c.req.header("x-no-ctx");
    if (keyRole) {
      c.set(AUTHENTICATED_BY_VAR, API_KEY_AUTHENTICATION);
      c.set("ctx", Object.freeze({ userId: uid, workspaceId: WS, role: keyRole }));
      c.set("workspace", { id: WS, role: keyRole, suspended: false });
    }
    if (bare) c.set("workspace", { id: WS, role: bare, suspended: false });
    await next();
  });
  if (options.rbac) app.use("*", permissionResolverMiddleware as never);
  const guard = async (c: any, next: any) => (c.req.header("x-no-ctx") || c.req.header("x-key-role") ? next() : (workspaceMiddleware as any)(c, next));
  for (const path of ["/wallet", "/wallet/*", "/payments/create-order", "/marketplace/*"]) app.use(path, guard);
  app.route("/", createWalletRoutes({ gateway: createFakeGateway(), currency: "INR", defaultActionCosts: "email.send:1" }) as never);
  app.route("/", createMarketplaceSplitsRoutes() as never);
  return async (method: string, path: string, user: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `http://localhost${path}`,
      { method, headers: { "x-test-user": user, "x-workspace-id": WS, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) },
      { DB: db },
    );
    return { status: res.status, json: (await res.json()) as any };
  };
}
const denied = (permission: string) => ({ error: { code: "FORBIDDEN_PERMISSION" }, permission });

async function grant(user: string, brick: string, resource: string, action: string) {
  const rbac = new RbacService(db);
  const role = (await rbac.createRole(WS, `${user} ${resource} ${action}`, [{ resource: `${brick}/${resource}`, action }])) as any;
  expect(await rbac.assignRole(WS, user, role.role.id)).toBe(true);
}

beforeEach(async () => {
  expect.hasAssertions();
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name GLOB 'mw_*' OR name GLOB 'rbac_*' OR name GLOB 'credit_*' OR name GLOB 'split_*')")
    .all<{ name: string }>();
  for (const { name } of results) await db.prepare(`DROP TABLE IF EXISTS ${name}`).run();
  for (const file of Object.keys(sql).sort()) await applyMigration(db, sql[file]!);
  await applyMigration(db, PX_RATE_LIMITS_DDL);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Market', 'owner')").bind(WS).run();
  for (const [user, role] of [
    ["owner", "owner"],
    ["ada", "admin"],
    ["mel", "member"],
    ["max", "member"],
    ["system", "member"],
    ["transfer", "member"],
    ["import", "member"],
  ])
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS, user, role).run();
});

describe("marketplace-splits reads", () => {
  const READS = [
    ["contracts", "read", "/marketplace/contracts/"],
    ["balances", "read", "/marketplace/balances/"],
    ["payouts", "read", "/marketplace/payouts?vendorId="],
  ] as const;
  const sell = async (call: ReturnType<typeof appWith>) => {
    expect((await call("POST", "/marketplace/contracts", "ada", { vendorId: "shop-1", payoutDestination: "acct_1" })).status).toBe(201);
  };

  it.each(READS)("%s: owners and admins read; a member gets one and the same refusal for a vendor that exists or not", async (resource, action, path) => {
    const call = appWith();
    await sell(call);
    for (const user of ["owner", "ada"]) expect((await call("GET", `${path}shop-1`, user)).status).toBe(200);
    const refused = await call("GET", `${path}shop-1`, "mel");
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject(denied(`marketplace-splits/${resource}.${action}`));
    expect(await call("GET", `${path}no-such-shop`, "mel")).toEqual(refused);
  });

  it("a blank vendor id lists no payouts, not everybody's", async () => {
    const splits = new MarketplaceSplitsService(db);
    await db.prepare("INSERT INTO split_payouts (id, workspace_id, vendor_id, amount_cents, method) VALUES ('p1', ?, 'shop-1', 5, 'manual')").bind(WS).run();
    expect(await splits.listPayouts(WS, " ")).toEqual([]);
    expect(await splits.listPayouts(WS)).toHaveLength(1);
  });

  it("the list of all payouts and a wrong currency are refused the same way", async () => {
    const call = appWith();
    await sell(call);
    expect((await call("GET", "/marketplace/payouts", "mel")).status).toBe(403);
    expect((await call("GET", "/marketplace/balances/shop-1?currency=x", "mel")).status).toBe(403);
  });

  it("a member whose custom role holds a permission reads that and nothing else; an API key follows its own role", async () => {
    const call = appWith({ rbac: true });
    await sell(call);
    await grant("mel", "marketplace-splits", "balances", "read");
    const statuses = async (headers?: Record<string, string>) => {
      const out: number[] = [];
      for (const [, , path] of READS) out.push((await call("GET", `${path}shop-1`, "mel", undefined, headers)).status);
      return out;
    };
    expect(await statuses()).toEqual([403, 200, 403]);
    expect(await statuses({ "x-key-role": "member" })).toEqual([403, 403, 403]);
    expect(await statuses({ "x-key-role": "admin" })).toEqual([200, 200, 200]);
  });
});

describe("credit-wallet", () => {
  const fund = async () => {
    const wallet = createWallet(db, undefined);
    await wallet.openWallet(WS);
    await wallet.refund({ workspaceId: WS, userId: "system", amountMilli: 100_000, reason: "Start" });
  };
  const spend = async (call: ReturnType<typeof appWith>, user: string, reason: string) =>
    expect((await call("POST", "/wallet/deduct", user, { amount: 1, reason })).status).toBe(200);
  const seen = (r: { json: any }) => [r.json.scope, ...r.json.ledgers.map((l: any) => `${l.userId}:${l.description}`)];

  it("owners and admins read the whole history; a member reads their own entries, whatever the query says", async () => {
    const call = appWith();
    await fund();
    await spend(call, "mel", "a");
    await spend(call, "max", "b");
    for (const user of ["owner", "ada"]) expect(seen(await call("GET", "/wallet/history", user))).toEqual(["workspace", "max:b", "mel:a", "system:Start"]);
    for (const query of ["", "?userId=max", "?user_id=max&scope=workspace&cursor=1&limit=500"])
      expect(seen(await call("GET", `/wallet/history${query}`, "mel"))).toEqual(["own", "mel:a"]);
    expect((await call("GET", "/wallet", "mel")).json.currentBalance).toBe(98);
  });

  it("a member with more than 50 newer entries of other people still gets their own", async () => {
    const call = appWith();
    await fund();
    await spend(call, "mel", "old");
    for (let i = 0; i < 55; i++) await spend(call, "max", `n${i}`);
    expect(seen(await call("GET", "/wallet/history", "mel"))).toEqual(["own", "mel:old"]);
    const plan = await db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM credit_ledger WHERE workspace_id = ? AND user_id = ? ORDER BY rowid DESC LIMIT 50")
      .bind(WS, "mel")
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toContain("credit_ledger_user_idx");
    expect(plan.results.map((r) => r.detail).join(" ")).not.toContain("TEMP B-TREE");
  });

  it("the entries no person made belong to nobody, also not to a person with that id", async () => {
    const call = appWith();
    await fund();
    for (const user of ["system", "transfer", "import"]) {
      const refused = await call("GET", "/wallet/history", user);
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject(denied("credit-wallet/ledger.read"));
    }
  });

  it("ledger.read given to a member shows the whole history; an API key follows its own role", async () => {
    const call = appWith({ rbac: true });
    await fund();
    await spend(call, "max", "b");
    await grant("mel", "credit-wallet", "ledger", "read");
    expect((await call("GET", "/wallet/history", "mel")).json.scope).toBe("workspace");
    expect(seen(await call("GET", "/wallet/history", "mel", undefined, { "x-key-role": "member" }))).toEqual(["own"]);
    expect((await call("GET", "/wallet/history", "mel", undefined, { "x-key-role": "admin" })).json.scope).toBe("workspace");
  });

  it("a member spends, charges and tops up as before, and neither transfers nor sets prices", async () => {
    const call = appWith();
    await fund();
    await spend(call, "mel", "a");
    expect((await call("POST", "/wallet/charge", "mel", { action: "email.send", idempotencyKey: "k1" })).status).toBe(200);
    expect((await call("POST", "/payments/create-order", "mel", { amount: 5 })).status).toBe(200);
    expect((await call("GET", "/wallet/costs", "mel")).status).toBe(200);
    const move = { toWorkspaceId: "ws_other", amount: 1, idempotencyKey: "t1" };
    expect((await call("POST", "/wallet/transfer", "mel", move)).json).toMatchObject(denied("credit-wallet/credits.transfer"));
    expect((await call("PUT", "/wallet/costs/email.send", "mel", { cost: 0 })).json).toMatchObject(denied("credit-wallet/costs.manage"));
    expect((await call("DELETE", "/wallet/costs/email.send", "mel")).json).toMatchObject(denied("credit-wallet/costs.manage"));
    expect((await call("POST", "/wallet/transfer", "ada", move)).status).toBe(404);
    expect((await call("PUT", "/wallet/costs/email.send", "ada", { cost: 2 })).status).toBe(200);
  });

  it("an API key never transfers, and a grant for transfers does not count for it", async () => {
    const call = appWith({ rbac: true });
    await fund();
    await grant("mel", "credit-wallet", "credits", "transfer");
    const move = { toWorkspaceId: "ws_other", amount: 1, idempotencyKey: "t1" };
    expect((await call("POST", "/wallet/transfer", "mel", move)).status).toBe(404);
    for (const role of ["member", "admin", "owner"])
      expect((await call("POST", "/wallet/transfer", "mel", move, { "x-key-role": role })).json.code).toBe("API_KEY_FORBIDDEN");
  });

  it("a host that sets the workspace without ctx keeps spending, topping up and reading; transfers and prices still need ctx", async () => {
    const call = appWith();
    await fund();
    const member = { "x-no-ctx": "member" };
    expect((await call("POST", "/wallet/deduct", "mel", { amount: 1 }, member)).status).toBe(200);
    expect((await call("POST", "/payments/create-order", "mel", { amount: 5 }, member)).status).toBe(200);
    expect(seen(await call("GET", "/wallet/history", "mel", undefined, member))).toEqual(["own", "mel:usage"]);
    const owner = { "x-no-ctx": "owner" };
    expect((await call("GET", "/wallet/history", "owner", undefined, owner)).json.scope).toBe("workspace");
    expect((await call("PUT", "/wallet/costs/email.send", "owner", { cost: 0 }, owner)).status).toBe(403);
  });
});

it("an export of the whole workspace lists its open invites without their tokens, and says so", async () => {
  await db
    .prepare(
      "INSERT INTO mw_invites (token, workspace_id, role, created_by, email, expires_at) VALUES ('inv-token-1', ?, 'admin', 'owner', 'new@market.test', '2099-01-01')",
    )
    .bind(WS)
    .run();
  const { exportTenant } = Object.values(generated)[0]!;
  const all = await exportTenant(db, { workspaceId: WS });
  expect(all.mw_invites).toHaveLength(1);
  expect(all.mw_invites[0]).toMatchObject({ role: "admin", email: "new@market.test" });
  expect(JSON.stringify(all)).not.toContain("inv-token-1");
  expect(all.$omitted_columns).toEqual([{ table: "mw_invites", column: "token", reason: expect.any(String) }]);
  expect(JSON.stringify(await exportTenant(db, { workspaceId: WS, userId: "owner" }))).not.toContain("inv-token-1");
});
