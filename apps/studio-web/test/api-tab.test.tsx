// @vitest-environment jsdom
// Story 10.10: the API tab. A declared table's routes are the app's own (the OpenAPI document's /api/<table> paths, not
// a second copy of them), each with a curl to copy that carries the auth and workspace headers and, for a create or an
// update, a body the router accepts; Copy request writes it to the clipboard and one polite status says so (or how to
// copy by hand). Used by lists the bricks that serve declared tables and the workflows whose steps name the table, each
// opening its page. Show SQL reveals the migration the deploy runs (the SDK's DDL), collapsed until asked for.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_COPY, DATA_COPY } from "../src/copy/data.ts";
import { DEFAULT_VIEW, registerStudioNavigator } from "../src/navigation.ts";
import { tableDdl, tableRoutes, tableUsedBy } from "../src/pages/data/api.ts";
import { affectedWorkflows } from "../src/pages/data/fields.ts";
import { ApiTab } from "../src/pages/data/api-tab.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioState } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState, EntityDefinition, WorkflowDefinition } from "../src/types.ts";

const invoices: EntityDefinition = {
  name: "invoices",
  workspaceScoped: true,
  fields: [
    { name: "title", type: "text", required: true, maxLength: 160 },
    { name: "amount", type: "integer", required: true, min: 0 },
    { name: "status", type: "enum", required: false, values: ["draft", "paid"] },
    { name: "customer", type: "relation", relation: "customers", required: false },
    { name: "total", type: "money", currencies: ["INR"], required: false },
  ],
};

const notify: WorkflowDefinition = {
  id: "wf-notify",
  name: "Notify on paid",
  trigger: { kind: "event", event: "dynamic-entities.record_created" },
  nodes: [{ id: "trigger", type: "dynamic-entities.record_created", label: "Created", data: { entity: "invoices" } }],
  edges: [],
};

const other: WorkflowDefinition = {
  id: "wf-other",
  name: "Unrelated",
  trigger: { kind: "manual" },
  nodes: [{ id: "n", type: "core.if", label: "If", data: { field: "x", operator: "eq", value: "invoices_total" } }],
  edges: [],
};

const ON = ["multi-workspace", "dynamic-entities"];

const blueprint = (bricks: string[] = ON): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((id) => ({ id, config: {} })),
  entities: [invoices],
  workflows: [notify, other],
  secretRefs: [],
});

function signIn(role: "owner" | "viewer", patch: Partial<StudioState> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: blueprint(),
    catalog: DEFAULT_CATALOG,
    activeNav: "data",
    selection: { kind: "entity", id: "invoices" },
    view: { ...DEFAULT_VIEW, dataTab: "api" },
    ...patch,
  });
}

let opened: string[] = [];
function renderTab(bricks: string[] = ON, entity: EntityDefinition = invoices) {
  return render(
    <ApiTab
      table={{ id: entity.name, source: { kind: "blueprint" } }}
      entity={entity}
      brickIds={bricks}
      onOpenBrick={(id) => opened.push(id)}
      onOpenRecords={() => undefined}
    />,
  );
}

let navigations: string[] = [];
let unregister: () => void = () => {};
const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
let written: string[] = [];

beforeEach(() => {
  opened = [];
  navigations = [];
  written = [];
  unregister = registerStudioNavigator((href) => navigations.push(href));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void written.push(text) },
  });
});

afterEach(() => {
  cleanup();
  unregister();
  if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.useRealTimers();
});

describe("API tab helpers (story 10.10)", () => {
  it("lists the table's five routes where the brick mounts them, with the auth and workspace headers", () => {
    const { routes, served } = tableRoutes(invoices, ON, DEFAULT_CATALOG);
    expect(served).toBe(true);
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/invoices",
      "POST /api/invoices",
      "GET /api/invoices/{id}",
      "PATCH /api/invoices/{id}",
      "DELETE /api/invoices/{id}",
    ]);
    for (const route of routes) {
      expect(route.request).toContain('-H "Authorization: Bearer $TOKEN"');
      expect(route.request).toContain('-H "X-Workspace-Id: $WORKSPACE_ID"');
    }
    expect(routes[2]!.request).toContain('curl -X GET "$APP_URL/api/invoices/$RECORD_ID"');
    expect(routes[0]!.request).not.toContain("-d ");
  });

  it("a create sends every field in the declared order with a value it accepts; an update changes one field", () => {
    const { routes } = tableRoutes(invoices, ON, DEFAULT_CATALOG);
    const bodyOf = (request: string) => JSON.parse(/-d '([\s\S]*)'$/.exec(request)![1]!) as Record<string, unknown>;
    const create = bodyOf(routes.find((r) => r.operation === "create")!.request);
    expect(Object.keys(create)).toEqual(["title", "amount", "status", "customer", "total"]);
    expect(create).toMatchObject({ amount: 1, status: "draft", customer: API_COPY.relationPlaceholder("customers"), total: { amount: 1000, currency: "INR" } });
    expect(typeof create.title).toBe("string");
    const update = bodyOf(routes.find((r) => r.operation === "update")!.request);
    expect(Object.keys(update)).toEqual(["title"]);
  });

  it("builds the requests without crypto.randomUUID (a plain-HTTP address is not a secure context)", () => {
    // Shadow the method, as a browser leaves it undefined outside a secure context.
    Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
    try {
      const { routes } = tableRoutes(invoices, ON, DEFAULT_CATALOG);
      expect(routes).toHaveLength(5);
      expect(routes.find((r) => r.operation === "create")!.request).toContain(API_COPY.relationPlaceholder("customers"));
    } finally {
      Reflect.deleteProperty(crypto, "randomUUID");
    }
  });

  it("a declaration the SDK refuses has no routes and says so", () => {
    const refused: EntityDefinition = { name: "broken", workspaceScoped: true, fields: [] };
    expect(tableRoutes(refused, ON, DEFAULT_CATALOG)).toEqual({ routes: [], served: true, refused: true });
    expect(tableDdl(refused)).toBeNull();
  });

  it("with the Data tables brick off, the routes are what it will serve", () => {
    const { routes, served } = tableRoutes(invoices, ["multi-workspace"], DEFAULT_CATALOG);
    expect(served).toBe(false);
    expect(routes).toHaveLength(5);
  });

  it("a single quote in a value stays inside the shell quote", () => {
    const quoted: EntityDefinition = { name: "notes", workspaceScoped: true, fields: [{ name: "kind", type: "enum", values: ["a"], required: true }] };
    const { routes } = tableRoutes(quoted, ON, DEFAULT_CATALOG);
    expect(routes.find((r) => r.operation === "create")!.request).toMatch(/-d '\{\n {2}"kind": "a"\n\}'$/);
  });

  it("the SQL is the migration the deploy writes: no UNIQUE or field index the database never gets", () => {
    const ddl = tableDdl({ ...invoices, fields: [{ name: "email", type: "string", required: true, unique: true, indexed: true }] })!;
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "ent_invoices"');
    expect(ddl).toContain('"workspace_id" TEXT NOT NULL');
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS "ent_invoices_workspace_idx"');
    expect(ddl).not.toContain("UNIQUE");
    expect(ddl).not.toContain("idx_ent_invoices_workspace_email");
  });

  it("used by: the bricks that serve declared tables and the workflows whose steps name the table", () => {
    const usedBy = tableUsedBy("invoices", ON, DEFAULT_CATALOG, [notify, other]);
    expect(usedBy.bricks.map((b) => b.id)).toEqual(["dynamic-entities"]);
    expect(usedBy.workflows).toEqual([{ id: "wf-notify", name: "Notify on paid" }]);
  });

  it("a step naming another table whose name ends in this one's (pro_invoices.amount) does not use it", () => {
    const pro: WorkflowDefinition = {
      ...other,
      id: "wf-pro",
      nodes: [{ id: "n", type: "core.if", label: "If", data: { field: "{{pro_invoices.amount}}", operator: "eq", value: 1 } }],
    };
    const dotted: WorkflowDefinition = { ...pro, id: "wf-dotted", nodes: [{ ...pro.nodes[0]!, data: { field: "{{invoices.amount}}" } }] };
    expect(affectedWorkflows([pro, dotted], "invoices").map((w) => w.id)).toEqual(["wf-dotted"]);
    expect(affectedWorkflows([pro, dotted], "invoices", "amount").map((w) => w.id)).toEqual(["wf-dotted"]);
  });
});

describe("API tab (story 10.10)", () => {
  it("shows each route with its request, and Copy request copies it with one polite status, focus staying on the button", async () => {
    signIn("owner");
    renderTab();
    const post = screen.getByTestId("api-route-create");
    expect(post.textContent).toContain("POST /api/invoices");
    expect(post.textContent).toContain(API_COPY.purpose.create);
    expect(within(post).getByRole("region", { name: API_COPY.requestLabel("POST", "/api/invoices") }).textContent).toContain('"title"');
    const button = within(post).getByRole("button", { name: API_COPY.copyLabel("POST", "/api/invoices") });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(API_COPY.copied("POST", "/api/invoices")));
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('curl -X POST "$APP_URL/api/invoices"');
    expect(document.activeElement).toBe(button);
    expect(screen.getAllByRole("status")).toHaveLength(1);

    // A second copy within the 4 s empties the status, then says it again.
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(API_COPY.copied("POST", "/api/invoices")));
    expect(written).toHaveLength(2);
  });

  it("a table whose routes can't be worked out says so", () => {
    signIn("owner");
    renderTab(ON, { name: "broken", workspaceScoped: true, fields: [] });
    expect(screen.getByTestId("api-routes-unavailable").textContent).toBe(API_COPY.routesUnavailable);
    expect(screen.queryAllByTestId(/^api-route-/)).toHaveLength(0);
  });

  it("says how to copy by hand when the clipboard refuses", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
    signIn("owner");
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: API_COPY.copyLabel("DELETE", "/api/invoices/{id}") }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(API_COPY.copyFailed));
  });

  it("lists what uses the table, and each opens its page", () => {
    signIn("owner");
    renderTab();
    const usedBy = screen.getByTestId("api-used-by");
    expect(within(usedBy).getByTestId("api-used-by-brick-dynamic-entities")).toBeDefined();
    expect(within(usedBy).queryByTestId("api-used-by-workflow-wf-other")).toBeNull();
    fireEvent.click(within(usedBy).getByRole("button", { name: API_COPY.openWorkflow("Notify on paid") }));
    expect(useStudioStore.getState().activeNav).toBe("workflows");
    expect(useStudioStore.getState().selection).toEqual({ kind: "workflow", id: "wf-notify" });
    expect(navigations.at(-1)).toBe("/p/acme-saas/workflows/wf-notify");
    const brickName = DEFAULT_CATALOG["dynamic-entities"]!.ui!.displayName!;
    fireEvent.click(within(usedBy).getByRole("button", { name: API_COPY.openBrick(brickName) }));
    expect(opened).toEqual(["dynamic-entities"]);
  });

  it("says when nothing uses the table", () => {
    signIn("owner", { projectState: { ...blueprint(), workflows: [] } });
    renderTab(["multi-workspace"]);
    expect(screen.getByTestId("api-used-by-none").textContent).toBe(API_COPY.usedByNone);
    // The routes say they are served once the brick is on, and link to it.
    fireEvent.click(within(screen.getByTestId("api-routes-brick-off")).getByRole("button", { name: DATA_COPY.openBrick }));
    expect(opened).toEqual(["dynamic-entities"]);
  });

  it("Show SQL reveals the generated DDL and hides it again", () => {
    signIn("viewer");
    renderTab();
    expect(screen.queryByTestId("api-sql-code")).toBeNull();
    const show = screen.getByRole("button", { name: API_COPY.showSql });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(show);
    const hide = screen.getByRole("button", { name: API_COPY.hideSql });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    const code = screen.getByTestId("api-sql-code");
    expect(hide.getAttribute("aria-controls")).toBe(code.id);
    expect(within(code).getByRole("region", { name: API_COPY.sqlLabel("invoices") }).textContent).toContain('CREATE TABLE IF NOT EXISTS "ent_invoices"');
    fireEvent.click(hide);
    expect(screen.queryByTestId("api-sql-code")).toBeNull();
  });

  it("a brick's table points to the brick", () => {
    signIn("owner");
    render(
      <ApiTab
        table={{ id: "credit_paid_marks", source: { kind: "brick", brickId: "credit-wallet", brickName: "Credit wallet" } }}
        brickIds={ON}
        onOpenBrick={(id) => opened.push(id)}
        onOpenRecords={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: DATA_COPY.openBrick }));
    expect(opened).toEqual(["credit-wallet"]);
  });
});
