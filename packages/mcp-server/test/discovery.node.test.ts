import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BRICK_CATEGORIES, BRICK_MATURITIES } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyMigration } from "@tangebricks/sdk";
import { createSqliteD1 } from "../../../bricks/credit-wallet/client/test/support/sqlite-d1.ts";
import { countTokens } from "../../../test/support/tokens.ts";
import migration from "../migrations/0001_mcp_server.sql?raw";
import { createMcpApp } from "../src/index.ts";
import { testToken, testTokenVerifier } from "./support/test-verifier.ts";

const TOKEN = testToken("discovery");
const db = createSqliteD1();
const app = createMcpApp({ catalog, verifyToken: testTokenVerifier });

async function callMcpTool(name: string, args: Record<string, unknown> = {}, targetApp = app) {
  const res = await targetApp.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    { DB: db },
  );
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: Array<{ type: string; text: string }> };
    error?: { code: number; message: string };
  };
  const text = body.result?.content[0]?.text ?? "";
  return {
    isError: body.result?.isError === true,
    text,
    json: () => JSON.parse(text),
    rawRpcText: JSON.stringify(body),
  };
}

beforeAll(async () => {
  await applyMigration(db, migration);
});

afterAll(() => {
  db.close();
});

/** Unsafe or stub bricks quarantined in story 0.11: experimental with a QUARANTINED: reason. */
const QUARANTINED = ["agent-sandbox", "custom-domains", "document-pdf", "marketplace-splits", "oauth-server", "realtime-presence", "workflow-dag"];

describe("compact, paged discovery and get_brick (AC 1, AC 2, AC 3)", () => {
  test("every page of list_bricks across all non-experimental bricks is <= 400 tokens (gpt-tokenizer) and shows real maturity tiers (no unrated)", async () => {
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;

    do {
      const reply = await callMcpTool("list_bricks", cursor ? { cursor } : {});
      expect(reply.isError).toBe(false);
      const pageTokens = countTokens(reply.text);
      expect(pageTokens, `page ${pageCount} token count (${pageTokens}) must be <= 400`).toBeLessThanOrEqual(400);

      const page = reply.json() as {
        items: Array<{ id: string; summary: string; category: string; maturity: string }>;
        nextCursor: string | null;
      };
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(10);
      for (const item of page.items) {
        expect(item.id.length).toBeGreaterThan(0);
        expect(item.summary.length).toBeGreaterThan(0);
        expect(BRICK_CATEGORIES).toContain(item.category);
        expect(["production", "beta"]).toContain(item.maturity);
        expect(item.maturity).toBe(catalog.bricks[item.id]!.manifest.ui?.maturity);
        collectedIds.push(item.id);
      }
      cursor = page.nextCursor ?? undefined;
      pageCount += 1;
    } while (cursor);

    const expectedDefaultIds = Object.keys(catalog.bricks)
      .filter((id) => catalog.bricks[id]!.manifest.ui?.maturity !== "experimental")
      .sort();
    expect(pageCount).toBe(4);
    expect(collectedIds).toEqual(expectedDefaultIds);
  });

  test("every page of list_bricks across all categories, capabilities, maturities, queries, and limits is <= 400 tokens", async () => {
    for (const category of BRICK_CATEGORIES) {
      let cursor: string | undefined;
      do {
        const reply = await callMcpTool("list_bricks", { category, ...(cursor ? { cursor } : {}) });
        expect(reply.isError).toBe(false);
        expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
        const page = reply.json() as { items: Array<{ category: string }>; nextCursor: string | null };
        expect(page.items.every((i) => i.category === category)).toBe(true);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }

    const capabilities = [
      ...new Set(
        Object.values(catalog.bricks)
          .filter((b) => b.manifest.ui?.maturity !== "experimental")
          .flatMap((b) => b.manifest.provides),
      ),
    ];
    for (const capability of capabilities) {
      const reply = await callMcpTool("list_bricks", { capability });
      expect(reply.isError).toBe(false);
      expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
      const page = reply.json() as { items: Array<{ id: string }> };
      expect(page.items.length).toBeGreaterThanOrEqual(1);
    }

    for (const maturity of [...BRICK_MATURITIES, "unrated"] as const) {
      const reply = await callMcpTool("list_bricks", { maturity });
      expect(reply.isError).toBe(false);
      expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
    }

    for (const query of ["workspace", "wallet", "auth", "webhook", "a", "e", "o"]) {
      let cursor: string | undefined;
      do {
        const reply = await callMcpTool("list_bricks", { query, ...(cursor ? { cursor } : {}) });
        expect(reply.isError).toBe(false);
        expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
        cursor = (reply.json() as { nextCursor: string | null }).nextCursor ?? undefined;
      } while (cursor);
    }

    for (const limit of [1, 3, 5, 10]) {
      const reply = await callMcpTool("list_bricks", { limit });
      expect(reply.isError).toBe(false);
      expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
      expect((reply.json() as { items: unknown[] }).items).toHaveLength(limit);
    }
  });

  test("experimental bricks are hidden by default and returned only when maturity='experimental' is requested, and no bricks are unrated", async () => {
    const defaultIds: string[] = [];
    let cursor: string | undefined;
    do {
      const reply = await callMcpTool("list_bricks", cursor ? { cursor } : {});
      const page = reply.json() as { items: Array<{ id: string }>; nextCursor: string | null };
      defaultIds.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(defaultIds).not.toContain("scripting-sandbox");
    for (const id of QUARANTINED) expect(defaultIds, `${id} is quarantined`).not.toContain(id);
    expect(defaultIds).toHaveLength(34); // 42 bricks minus scripting-sandbox and the 7 quarantined (story 0.11)

    // LIST_EXPERIMENTAL: asked for explicitly, the quarantined bricks are listed (paged, max 10 per page), and each one's
    // QUARANTINED reason is in get_brick (list pages stay compact to keep the 400-token page budget).
    const expItems: Array<{ id: string; maturity: string }> = [];
    let expCursor: string | undefined;
    do {
      const page = (await callMcpTool("list_bricks", { maturity: "experimental", ...(expCursor ? { cursor: expCursor } : {}) })).json() as {
        items: Array<{ id: string; maturity: string }>;
        nextCursor: string | null;
      };
      expItems.push(...page.items);
      expCursor = page.nextCursor ?? undefined;
    } while (expCursor);
    expect(expItems.map((i) => i.id)).toEqual([...QUARANTINED, "scripting-sandbox"].sort());
    expect(expItems.every((i) => i.maturity === "experimental")).toBe(true);
    for (const id of QUARANTINED) {
      const brick = (await callMcpTool("get_brick", { id })).json() as { maturity: string; maturityReason?: string };
      expect(brick.maturity, id).toBe("experimental");
      expect(brick.maturityReason, id).toMatch(/^QUARANTINED: /);
    }

    const unratedReply = await callMcpTool("list_bricks", { maturity: "unrated" });
    const unratedPage = unratedReply.json() as { items: Array<{ id: string }> };
    expect(unratedPage.items).toEqual([]);
  });

  test("story 0.11 LIST_DEFAULT: search_bricks by query hides quarantined bricks unless maturity='experimental' is asked for", async () => {
    for (const [query, id] of [
      ["splits", "marketplace-splits"],
      ["presence", "realtime-presence"],
      ["oauth", "oauth-server"],
      ["domain", "custom-domains"],
    ] as const) {
      const hidden = (await callMcpTool("search_bricks", { query, limit: 10 })).json() as { items: Array<{ id: string }> };
      expect(
        hidden.items.map((i) => i.id),
        query,
      ).not.toContain(id);
      const shown = (await callMcpTool("search_bricks", { query, maturity: "experimental", limit: 10 })).json() as { items: Array<{ id: string }> };
      expect(
        shown.items.map((i) => i.id),
        query,
      ).toContain(id);
    }
  });

  test("cursor is rejected if malformed or if the catalog changed", async () => {
    const firstPage = (await callMcpTool("list_bricks", { limit: 5 })).json() as { nextCursor: string };
    expect(firstPage.nextCursor).toBeTruthy();

    const changedCatalog: Catalog = structuredClone(catalog);
    changedCatalog.bricks["agent-sandbox"]!.manifest.version = "9.9.9";
    const changedApp = createMcpApp({ catalog: changedCatalog, verifyToken: testTokenVerifier });

    const staleReply = await callMcpTool("list_bricks", { cursor: firstPage.nextCursor }, changedApp);
    expect(staleReply.isError).toBe(true);
    expect(staleReply.text).toMatch(/invalid cursor: catalog changed/);

    const malformedReply = await callMcpTool("list_bricks", { cursor: "not-a-valid-cursor!!!" });
    expect(malformedReply.isError).toBe(true);
    expect(malformedReply.text).toMatch(/invalid cursor/);
  });

  test("get_brick returns provides, needs, settings, servesEntities, routes and conflicts, and errors on unknown id", async () => {
    const wallet = (await callMcpTool("get_brick", { id: "credit-wallet" })).json();
    expect(wallet).toEqual({
      id: "credit-wallet",
      summary: "Atomic double-entry credit ledger, balance invariant engine, and idempotency keys.",
      category: "billing",
      maturity: "beta",
      maturityReason:
        "Cashfree and Stripe are wired by configuration (paymentProvider plus secrets); none is set by default, so payment routes answer 503 until one is.",
      provides: ["credit-wallet"],
      needs: ["workspace-context"],
      settings: {
        creditsPerUnit: "whole number 1 to 1000000, default 1",
        minOrderAmount: "whole number 1 to 1000000000, default 1",
        paymentCurrency: 'text, e.g. INR, default ""',
        // Story 3.6: the configured payment provider (none by default) and its environment.
        paymentProvider: 'text, e.g. cashfree, default ""',
        paymentEnvironment: 'text, e.g. sandbox, default ""',
        publicOrigin: 'text, e.g. https://app.example.com, default ""',
        defaultActionCosts: 'text, e.g. email.send:0.2,message.send:0.5, default ""',
      },
      servesEntities: false,
      routes: ["wallet", "payments"],
      conflicts: [],
    });

    const docParsing = (await callMcpTool("get_brick", { id: "document-parsing" })).json();
    expect(docParsing.conflicts).toEqual([
      {
        brick: "document-pdf",
        reason: "Both export route factory createDocumentRoutes in the documents domain",
      },
    ]);

    const missing = await callMcpTool("get_brick", { id: "does-not-exist" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/unknown brick "does-not-exist"/);
  });

  test("the retired admin-console: get_brick is refused naming platform-admin, and no list shows it (story 14.5)", async () => {
    const reply = await callMcpTool("get_brick", { id: "admin-console" });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('"admin-console" was retired and is no longer in the catalog: use "platform-admin" instead');
    const listed = (await callMcpTool("list_bricks", { maturity: "experimental", limit: 100 })).json() as { items: Array<{ id: string }> };
    expect(listed.items.map((i) => i.id)).not.toContain("admin-console");
  });
});

describe("story 1.21: complete brick list, totals and keyword search", () => {
  const defaultIds = Object.keys(catalog.bricks)
    .filter((id) => catalog.bricks[id]!.manifest.ui?.maturity !== "experimental")
    .sort();
  const experimentalCount = Object.keys(catalog.bricks).length - defaultIds.length;
  type Page = { items: Array<{ id: string; summary: string; category: string; maturity: string }>; total: number; nextCursor: string | null; note?: string };

  test("DEFAULT_LIST: list_bricks {} says how many bricks exist, how to see the rest, and that experimental bricks are hidden", async () => {
    const reply = await callMcpTool("list_bricks", {});
    expect(countTokens(reply.text)).toBeLessThanOrEqual(400);
    const page = reply.json() as Page;
    expect(page.total).toBe(defaultIds.length);
    expect(page.items).toHaveLength(10);
    expect(page.nextCursor).toBeTruthy();
    expect(page.note).toBe(
      `Showing 1-10 of ${defaultIds.length}: pass nextCursor for more, or limit:100 for all. ${experimentalCount} more experimental bricks: pass maturity:'experimental'.`,
    );
  });

  test("COMPLETE_LIST: limit:100 returns every non-experimental brick in one answer, no further page, and names the hidden experimental bricks", async () => {
    const page = (await callMcpTool("list_bricks", { limit: 100 })).json() as Page;
    expect(page.items.map((i) => i.id)).toEqual(defaultIds);
    expect(page.total).toBe(defaultIds.length);
    expect(page.nextCursor).toBeNull();
    expect(page.note).toBe(`${experimentalCount} more experimental bricks: pass maturity:'experimental'.`);
    for (const item of page.items) expect(Object.keys(item)).toEqual(["id", "summary", "category", "maturity"]);

    const experimental = (await callMcpTool("list_bricks", { maturity: "experimental", limit: 100 })).json() as Page;
    expect(experimental.total).toBe(experimentalCount);
    expect(experimental.nextCursor).toBeNull();
    expect(experimental.note).toBeUndefined();
  });

  test("EXPLICIT_PAGING: limit:5 returns 5 items, a cursor and a note on how to continue; the cursor pages exactly as before", async () => {
    const first = (await callMcpTool("list_bricks", { limit: 5 })).json() as Page;
    expect(first.items).toHaveLength(5);
    expect(first.nextCursor).toBeTruthy();
    expect(first.note).toMatch(new RegExp(`^Showing 1-5 of ${defaultIds.length}: pass nextCursor for more`));
    const second = (await callMcpTool("list_bricks", { limit: 5, cursor: first.nextCursor })).json() as Page;
    expect(second.items.map((i) => i.id)).toEqual(defaultIds.slice(5, 10));
    expect(second.note).toMatch(new RegExp(`^Showing 6-10 of ${defaultIds.length}`));
    expect((await callMcpTool("list_bricks", { limit: 101 })).isError).toBe(true);
  });

  test("KEYWORD_SEARCH: plain words find the brick through ui.keywords, as whole words or prefixes", async () => {
    const ids = async (query: string) => ((await callMcpTool("search_bricks", { query, limit: 100 })).json() as Page).items.map((i) => i.id);
    expect(await ids("teams")).toEqual(["multi-workspace"]);
    expect(await ids("multitenant")).toEqual(["multi-workspace"]);
    expect(await ids("team")).toContain("multi-workspace");
    expect(await ids("database")).toEqual(["dynamic-entities"]);
    expect(await ids("payments")).toEqual(expect.arrayContaining(["checkout-gateway", "credit-wallet"]));
    expect(await ids("login")).toContain("core-auth");
    expect(await ids("pricing")).toContain("subscription-plans");
    expect(await ids("billing")).toContain("credit-wallet");
    // Each word of a multi-word query must match on its own.
    expect(await ids("stripe payments")).toEqual(["checkout-gateway"]);
    // A keyword is matched from its start, not in its middle.
    expect(await ids("tenant")).toContain("multi-workspace");
    expect(await ids("ricing")).not.toContain("subscription-plans");
  });

  test("SEARCH_API_ACCESS and SEARCH_AUDIT: API-access and audit-history wording finds public-api-keys and audit-trail (story 4.8)", async () => {
    const ids = async (query: string) => ((await callMcpTool("search_bricks", { query, limit: 100 })).json() as Page).items.map((i) => i.id);
    for (const query of ["api access", "integrations", "tokens", "mcp", "agents"]) expect(await ids(query), query).toContain("public-api-keys");
    for (const query of ["audit history", "activity log", "compliance", "history"]) expect(await ids(query), query).toContain("audit-trail");
  });

  test("the server instructions and the search_bricks description name the API-access pairing and real sign-in (story 4.8)", async () => {
    const { SERVER_INSTRUCTIONS } = await import("../src/mcp.ts");
    expect(SERVER_INSTRUCTIONS).toMatch(/public-api-keys and audit-trail/);
    expect(SERVER_INSTRUCTIONS).toMatch(/\/mcp needs both/);
    expect(SERVER_INSTRUCTIONS).toMatch(/apply_ops with a set_identity op \(identity: core-auth\)/);
    const { ALL_TOOLS } = await import("../src/tools.ts");
    expect(ALL_TOOLS.find((t) => t.name === "search_bricks")!.description).toMatch(/public-api-keys plus audit-trail/);
  });

  test("CAPABILITY_FILTER: capability:'workspace-context' returns its providers, with total", async () => {
    const page = (await callMcpTool("search_bricks", { capability: "workspace-context" })).json() as Page;
    expect(page.items.map((i) => i.id)).toEqual(["multi-workspace"]);
    expect(page.total).toBe(1);
    expect(page.nextCursor).toBeNull();
  });

  test("tool descriptions say how to get the complete list and name every filter", async () => {
    const { ALL_TOOLS } = await import("../src/tools.ts");
    for (const name of ["list_bricks", "search_bricks"]) {
      const description = ALL_TOOLS.find((t) => t.name === name)!.description;
      expect(description, name).toMatch(/complete list/);
      for (const filter of ["query", "capability", "category", "maturity"]) expect(description, name).toContain(filter);
    }
  });
});
