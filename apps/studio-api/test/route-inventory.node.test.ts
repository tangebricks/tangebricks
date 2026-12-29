// Issue #218: the committed list of every Studio API route, its place in the order and its guards, against today's code.
// What the list proves and what it does not is said in scripts/lib/studio-route-inventory.ts. The second half breaks the
// code on purpose and checks that the list shows it.
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { beforeAll, describe, expect, test } from "vitest";
import { ROUTE_INVENTORY_FILE, readStudioSources, studioRouteInventory } from "../../../scripts/lib/studio-route-inventory.ts";
import { createStudioApiApp } from "../src/index.ts";

const sources = readStudioSources();
let current = "";

beforeAll(async () => {
  current = await studioRouteInventory(createStudioApiApp(), sources);
});

/** The block of one route, or of one helper function, in an inventory. */
function block(inventory: string, name: string): string {
  const lines = inventory.split("\n");
  const at = lines.indexOf(name);
  expect(at, `${name} is in the inventory`).toBeGreaterThan(-1);
  const end = lines.findIndex((line, i) => i > at && !line.startsWith(" "));
  return lines.slice(at, end).join("\n");
}

/** The sources with one replacement made after `marker`, in whichever file holds it, so a moved route is still found. */
function changed(marker: string, from: string | RegExp, to: string): Map<string, string> {
  const holding = [...sources].filter(([, text]) => text.includes(marker));
  expect(
    holding.map(([file]) => file),
    `one file holds ${marker}`,
  ).toHaveLength(1);
  const [file, text] = holding[0]!;
  const at = text.indexOf(marker);
  const rest = text.slice(at).replace(from, to);
  expect(rest, `${String(from)} is found after ${marker}`).not.toBe(text.slice(at));
  return new Map([...sources, [file, text.slice(0, at) + rest]]);
}

const EXIT_ON_ROLE = /if \(!authz\.ok\) return c\.json\(\{ error: authz\.error \}, authz\.status\);/;

describe("the Studio API's route inventory", () => {
  test("the committed list is what the code does today (after a wanted change: pnpm studio:routes)", () => {
    expect(current).toBe(readFileSync(ROUTE_INVENTORY_FILE, "utf8").replaceAll("\r\n", "\n"));
  });

  test("it reads real routes: more than 150, and every write but the signed webhook refuses a foreign Origin", () => {
    const routes = current.slice(current.indexOf("## Routes"), current.indexOf("## Functions"));
    expect(routes.match(/^[A-Z]+ \//gm)!.length).toBeGreaterThan(150);
    expect(routes.match(/^ {4}csrf refused$/gm)!.length).toBeGreaterThan(80);
    const unchecked = routes.split(/\n(?=[A-Z]+ \/)/).filter((r) => r.includes("csrf NOT CHECKED"));
    expect(unchecked.map((r) => r.split("\n")[0])).toEqual(["POST /api/projects/:project/telemetry/webhook"]);
  });
});

describe("the inventory shows a guard that is dropped or changed", () => {
  const LIST = "GET /api/orgs/:orgId/connected-projects";
  const LIST_MARKER = '.get("/api/orgs/:orgId/connected-projects"';

  test("a role check whose refusal is no longer returned", async () => {
    const after = await studioRouteInventory(createStudioApiApp(), changed(LIST_MARKER, EXIT_ON_ROLE, ""));
    expect(block(current, LIST)).toContain("exits if !authz.ok with authz.status");
    expect(block(after, LIST)).not.toBe(block(current, LIST));
    expect(block(after, LIST)).toContain("no exit found on its result");
  });

  test("a session check that is gone", async () => {
    const after = await studioRouteInventory(
      createStudioApiApp(),
      changed(LIST_MARKER, "await resolveStudioCaller(c.env, c.req.raw)", "{ ok: true, caller: anyone }"),
    );
    expect(block(after, LIST)).not.toContain("resolveStudioCaller");
  });

  test("a weaker role in place of the one asked for", async () => {
    const after = await studioRouteInventory(createStudioApiApp(), changed('.post("/api/orgs/:orgId/connected-projects"', '"connect")', '"read")'));
    const route = "POST /api/orgs/:orgId/connected-projects";
    expect(block(after, route)).not.toBe(block(current, route));
  });

  test("a check dropped inside a helper that routes share", async () => {
    const after = await studioRouteInventory(
      createStudioApiApp(),
      changed("async function authorizeOrgTokenCustody(", 'if (caller.kind === "mcp_token" && !options.allowMcpToken) {', "if (false) {"),
    );
    expect(block(after, "authorizeOrgTokenCustody")).not.toBe(block(current, "authorizeOrgTokenCustody"));
  });

  test.each([
    [
      "the scope check of the org token custody helper",
      "authorizeOrgTokenCustody",
      "async function authorizeOrgTokenCustody(",
      "if (!hasConnectScope) {",
      "if (false) {",
    ],
    ["a role helper that now says yes", "canMutateProject", "export function canMutateProject(", "return false", "return true"],
    ["a refusal in the session check", "resolveStudioCaller", "export async function resolveStudioCaller(", /if \(.*revoked.*\) \{/, "if (false) {"],
  ])("%s", async (_what, helper, marker, from, to) => {
    const after = await studioRouteInventory(createStudioApiApp(), changed(marker, from, to));
    expect(block(after, helper)).not.toBe(block(current, helper));
  });

  test("a check that only runs under a new condition", async () => {
    const after = await studioRouteInventory(
      createStudioApiApp(),
      changed(LIST_MARKER, EXIT_ON_ROLE, "if (c.env.STRICT) { if (!authz.ok) return c.json({ error: authz.error }, authz.status); }"),
    );
    expect(block(after, LIST)).toContain("[when c.env.STRICT]");
  });

  test("a refusal dropped where a later block has a variable of the same name", async () => {
    const after = await studioRouteInventory(createStudioApiApp(), changed("const handleStudioMcp = ", /if \(!authz\.ok\)/, "if (false)"));
    expect(block(after, "handleStudioMcp")).not.toBe(block(current, "handleStudioMcp"));
  });

  test("a rate limit that is raised", async () => {
    const after = await studioRouteInventory(createStudioApiApp(), changed("const STUDIO_AUTH_RATE_LIMITS = ", /limit: \d+/, "limit: 1e9"));
    expect(after).not.toBe(current);
  });

  test("an approval that is no longer asked for", async () => {
    const marker = '.post("/api/projects/:project/revert"';
    const after = await studioRouteInventory(createStudioApiApp(), changed(marker, "await gateDestructiveAction(", "await letThrough("));
    expect(block(current, "POST /api/projects/:project/revert")).toContain("guard gateDestructiveAction(");
    expect(block(after, "POST /api/projects/:project/revert")).not.toContain("gateDestructiveAction(");
  });
});

describe("the inventory shows a route that changed place", () => {
  type Step = "item" | "new" | "check";
  const lines: Record<Step, string> = {
    item: 'app.get("/a/:id", (c) => c.text("item"));',
    new: 'app.get("/a/new", (c) => c.text("new"));',
    check: 'app.use("/a/*", check);',
  };
  const check = async (_c: unknown, next: () => Promise<void>) => next();
  const sourceOf = (order: Step[]) =>
    new Map([["index.ts", `export function createStudioApiApp() {\n  const app = new Hono();\n${order.map((s) => lines[s]).join("\n")}\n  return app;\n}\n`]]);
  const appOf = (order: Step[]) => {
    const app = new Hono();
    for (const step of order) {
      if (step === "check") app.use("/a/*", check);
      else app.get(step === "item" ? "/a/:id" : "/a/new", (c) => c.text(step));
    }
    return app;
  };
  const inventory = (order: Step[]) => studioRouteInventory(appOf(order), sourceOf(order));

  test("a route that now comes after one that answers its path", async () => {
    expect(block(await inventory(["check", "new", "item"]), "GET /a/new")).not.toContain("after");
    expect(block(await inventory(["check", "item", "new"]), "GET /a/new")).toContain("after GET /a/:id");
  });

  test("a route that now comes before a middleware that ran in front of it", async () => {
    expect(block(await inventory(["check", "item", "new"]), "GET /a/:id")).toContain("runs m1");
    expect(block(await inventory(["item", "check", "new"]), "GET /a/:id")).not.toContain("m1");
  });

  test("a write that no Origin check stands in front of", async () => {
    const app = new Hono();
    app.post("/a", (c) => c.text("done"));
    const source = 'export function createStudioApiApp() {\n  const app = new Hono();\n  app.post("/a", (c) => c.text("done"));\n  return app;\n}\n';
    expect(block(await studioRouteInventory(app, new Map([["index.ts", source]])), "POST /a")).toContain("csrf NOT CHECKED");
  });

  test("a source that does not hold the running app's routes is refused, never listed in part", async () => {
    await expect(studioRouteInventory(appOf(["check", "new", "item"]), sourceOf(["check", "item", "new"]))).rejects.toThrow(/registration 2/);
    await expect(studioRouteInventory(appOf(["check", "new", "item"]), sourceOf(["check", "new"]))).rejects.toThrow(/registration 3/);
  });
});
