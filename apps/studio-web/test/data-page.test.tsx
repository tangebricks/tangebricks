// Story 10.7: the Data page on the new shell. The left list holds the project's tables (the blueprint's, then the
// workspace tables of the bricks that are on), then "System ledgers" with a lock; Up and Down move the selection (the
// path) and the detail follows; the tabs Records, Fields and API are the search (a tab change pushes, a list move
// replaces); the teaching empty states, loading, partial, review marks and the viewer's lock.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_COPY } from "../src/copy/data.ts";
import { DEFAULT_VIEW, WALLET_LEDGER_ID, registerStudioNavigator } from "../src/navigation.ts";
import { DataPage } from "../src/pages/data/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioState } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState, EntityDefinition } from "../src/types.ts";

const invoices: EntityDefinition = { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 120 }] };
const orders: EntityDefinition = { name: "orders", workspaceScoped: true, fields: [{ name: "total", type: "number", required: true }] };

const blueprint = (bricks: string[], entities: EntityDefinition[]): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((id) => ({ id, config: {} })),
  entities,
  workflows: [],
  secretRefs: [],
});

function signIn(role: "owner" | "viewer", state: BlueprintState | null, patch: Partial<StudioState> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [
      { project: "acme-saas", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "2026-12-08T00:00:00.000Z" },
      { project: "beta-app", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "2026-12-08T00:00:00.000Z" },
    ],
    activeProjectId: "acme-saas",
    projectState: state,
    catalog: DEFAULT_CATALOG,
    activeNav: "data",
    view: DEFAULT_VIEW,
    ...patch,
  });
}

let navigations: Array<{ href: string; replace: boolean }> = [];
let unregister: () => void = () => {};
const fetchBefore = globalThis.fetch;

// Story 10.8: Records reads through react-query; the page's tests give it a client, and requests wait unless a test answers them.
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={client}>
      <DataPage />
    </QueryClientProvider>
  );
  const rendered = render(page());
  return { ...rendered, rerender: () => rendered.rerender(page()) };
}

beforeEach(() => {
  navigations = [];
  unregister = registerStudioNavigator((href, { replace }) => navigations.push({ href, replace: Boolean(replace) }));
  globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
});

afterEach(() => {
  unregister();
  cleanup();
  globalThis.fetch = fetchBefore;
});

const selection = () => useStudioStore.getState().selection;
const title = () => screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent);

describe("Data page (story 10.7)", () => {
  it("shows a skeleton at the list and detail layout while the project loads", () => {
    signIn("owner", null);
    renderPage();
    expect(screen.getByTestId("view-data").getAttribute("data-state")).toBe("loading");
    expect(screen.getByRole("status", { name: DATA_COPY.loading })).toBeDefined();
  });

  it("lists your tables, then the bricks' tables, then System ledgers with a lock, and opens on the first table with a replace", () => {
    signIn("owner", blueprint(["multi-workspace", "dynamic-entities", "credit-wallet"], [invoices, orders]));
    renderPage();
    const list = screen.getByTestId("data-table-list");
    const groups = within(list).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([DATA_COPY.listLabel, DATA_COPY.ledgersGroup]);
    const tableIds = within(groups[0]!)
      .getAllByRole("option")
      .map((o) => o.getAttribute("data-testid"));
    expect(tableIds.slice(0, 2)).toEqual(["entity-list-item-invoices", "entity-list-item-orders"]);
    expect(tableIds).toContain("entity-list-item-credit_paid_marks");
    const ledgers = within(groups[1]!).getAllByRole("option");
    expect(ledgers[0]!.getAttribute("data-testid")).toBe(`data-ledger-item-${WALLET_LEDGER_ID}`);
    expect(ledgers.map((o) => o.getAttribute("data-testid"))).toContain("data-ledger-item-credit_ledger");
    for (const ledger of ledgers) {
      expect(ledger.getAttribute("data-locked")).toBe("true");
      expect(ledger.textContent).toContain(DATA_COPY.ledgerLocked);
    }
    expect(selection()).toEqual({ kind: "entity", id: "invoices" });
    expect(navigations).toEqual([{ href: "/p/acme-saas/data/invoices", replace: true }]);
    expect(title()).toContain("invoices");
    expect(screen.getByText(DATA_COPY.source.blueprint)).toBeDefined();
  });

  it("Up and Down move the selection (a replace) and the detail follows; a click adds a history entry", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices, orders]), { selection: { kind: "entity", id: "invoices" } });
    renderPage();
    const first = screen.getByTestId("entity-list-item-invoices");
    expect(first.getAttribute("aria-selected")).toBe("true");
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(selection()).toEqual({ kind: "entity", id: "orders" });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data/orders", replace: true });
    expect(title()).toContain("orders");
    expect(document.activeElement).toBe(screen.getByTestId("entity-list-item-orders"));
    fireEvent.keyDown(screen.getByTestId("entity-list-item-orders"), { key: "ArrowUp" });
    expect(selection()).toEqual({ kind: "entity", id: "invoices" });
    fireEvent.click(screen.getByTestId("entity-list-item-orders"));
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data/orders", replace: false });
  });

  it("moving through the list gives each table its own Records tab, and aborts the records request of a table left behind", async () => {
    const signals = new Map<string, AbortSignal>();
    const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    const columns = [{ name: "id", type: "TEXT", notNull: true, primaryKey: true, readOnly: true }];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
      if (url.pathname.endsWith("/data/workspaces")) return json({ ok: true, envName: "preview", workspaces: ["ws_1"] });
      if (url.pathname.endsWith("/data/tables"))
        return json({
          ok: true,
          envName: "preview",
          readOnly: false,
          tables: ["invoices", "orders"].map((name) => ({
            name,
            tableName: `ent_${name}`,
            label: name,
            category: "entity",
            readOnly: false,
            isLedger: false,
            columns,
          })),
        });
      const rows = /\/data\/tables\/([^/]+)\/rows$/.exec(url.pathname);
      if (rows && init?.signal) signals.set(decodeURIComponent(rows[1]!), init.signal);
      return new Promise(() => {});
    }) as typeof fetch;
    signIn("owner", blueprint(["dynamic-entities"], [invoices, orders]), { selection: { kind: "entity", id: "invoices" } });
    renderPage();
    expect(within(screen.getByTestId("data-tab-panel")).getByTestId("records-tab")).toBeDefined();
    await waitFor(() => expect(signals.has("invoices")).toBe(true));
    act(() => screen.getByTestId("entity-list-item-invoices").focus());
    fireEvent.keyDown(screen.getByTestId("entity-list-item-invoices"), { key: "ArrowDown" });
    expect(title()).toContain("orders");
    await waitFor(() => expect(signals.has("orders")).toBe(true));
    expect(signals.get("invoices")!.aborted).toBe(true);
    expect(signals.get("orders")!.aborted).toBe(false);
  });

  it("has one h1: the open table's name, with Data as the list's heading; Data when no table is open", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices]), { selection: { kind: "entity", id: "invoices" } });
    renderPage();
    expect(title()).toEqual(["invoices"]);
    expect(within(screen.getByTestId("data-list-column")).getByRole("heading", { level: 2, name: DATA_COPY.title })).toBeDefined();
    cleanup();
    signIn("owner", blueprint(["dynamic-entities"], []));
    renderPage();
    expect(title()).toEqual([DATA_COPY.title]);
  });

  it("a table that needs attention says why, as the row's description", () => {
    const broken: EntityDefinition = { name: "broken", workspaceScoped: true, fields: [{ name: "owner", type: "relation", relation: "people.id" }] };
    signIn("owner", blueprint(["dynamic-entities"], [invoices, broken]), { selection: { kind: "entity", id: "invoices" } });
    renderPage();
    const row = screen.getByTestId("entity-list-item-broken");
    expect(screen.getByTestId("inline-issue-badge-broken")).toBeDefined();
    const describedBy = row.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const note = document.getElementById(describedBy!)!.textContent ?? "";
    expect(note.length).toBeGreaterThan(10);
    expect(note).not.toBe(DATA_COPY.needsAttention);
    expect(screen.getByTestId("entity-list-item-invoices").getAttribute("aria-describedby")).toBeNull();
  });

  it("a tab change adds a history entry and shows that tab: Fields shows the field table, API the routes (no legacy designer)", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices]), { selection: { kind: "entity", id: "invoices" } });
    renderPage();
    expect(screen.getByTestId("data-tab-panel").getAttribute("data-tab")).toBe("records");
    fireEvent.click(screen.getByRole("tab", { name: /Fields/ }));
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data/invoices?tab=fields", replace: false });
    expect(screen.getByTestId("fields-tab")).toBeDefined();
    fireEvent.click(screen.getByRole("tab", { name: DATA_COPY.tabs.api }));
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data/invoices?tab=api", replace: false });
    expect(within(screen.getByTestId("data-api-tab")).getByTestId("api-route-create").textContent).toContain("POST /api/invoices");
    // Story 10.10: the routes, Used by and SQL are the API tab's alone; Fields no longer shows the legacy panels.
    expect(screen.getByRole("button", { name: "Show SQL" })).toBeDefined();
    fireEvent.click(screen.getByRole("tab", { name: /Fields/ }));
    expect(screen.getByTestId("fields-tab")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show SQL" })).toBeNull();
    expect(screen.queryByRole("region", { name: /^SQL of / })).toBeNull();
    expect(screen.queryByText(/CREATE TABLE/)).toBeNull();
    expect(screen.queryByText(/Used by/)).toBeNull();
  });

  it("a Fix for a table's problem lands on its Fields tab, where the offending field is shown", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices, orders]), { activeNav: "overview" });
    act(() =>
      useStudioStore.getState().jumpToValidationIssue({
        id: "i",
        code: "BROKEN_ENTITY_RELATION",
        severity: "error",
        category: "entity",
        message: "title is too long",
        nav: "data",
        entityName: "invoices",
        fieldKey: "title",
        selection: { kind: "entity", id: "invoices" },
      }),
    );
    expect(useStudioStore.getState().view.dataTab).toBe("fields");
    expect(navigations.at(-1)?.href).toBe("/p/acme-saas/data/invoices?tab=fields");
    renderPage();
    expect(screen.getByTestId("data-tab-panel").getAttribute("data-tab")).toBe("fields");
    expect(screen.getByTestId("field-row-title")).toBeDefined();
    expect(useStudioStore.getState().highlightedInspectorField).toBe("title");
  });

  it("a brick's table says where it came from, and its Fields link to the brick on Bricks (In your app)", () => {
    signIn("owner", blueprint(["credit-wallet"], []), { selection: { kind: "entity", id: "credit_paid_marks" }, view: { ...DEFAULT_VIEW, dataTab: "fields" } });
    renderPage();
    const brick = DEFAULT_CATALOG["credit-wallet"]!.ui!.displayName!;
    expect(screen.getByText(DATA_COPY.source.brick(brick))).toBeDefined();
    fireEvent.click(within(screen.getByTestId("data-fields-brick")).getByRole("button", { name: DATA_COPY.openBrick }));
    expect(useStudioStore.getState().activeNav).toBe("bricks");
    expect(selection()).toEqual({ kind: "brick", id: "credit-wallet" });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/bricks/credit-wallet", replace: false });
  });

  it("a table the page does not list (from the URL) shows as found in the environment's database", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices]), {
      selection: { kind: "entity", id: "legacy_rows" },
      view: { ...DEFAULT_VIEW, dataTab: "api" },
    });
    renderPage();
    expect(title()).toContain("legacy_rows");
    expect(screen.getByText(DATA_COPY.source.unknown)).toBeDefined();
    expect(screen.getByText(DATA_COPY.unknownFields)).toBeDefined();
  });

  it("teaches when the data tables brick is off, and Turn on opens that brick in the Catalog", () => {
    signIn("owner", blueprint([], []));
    renderPage();
    const empty = screen.getByTestId("data-empty-brick-off");
    expect(empty.textContent).toContain(DATA_COPY.brickOffTitle);
    fireEvent.click(within(empty).getByRole("button", { name: DATA_COPY.turnOn }));
    expect(selection()).toEqual({ kind: "brick", id: "dynamic-entities" });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/bricks/dynamic-entities?tab=catalog", replace: false });
  });

  it("teaches when there are no tables yet, and New table opens the sheet to create one (reset on a project switch)", () => {
    signIn("owner", blueprint(["dynamic-entities"], []));
    const { rerender } = renderPage();
    const empty = screen.getByTestId("data-empty-no-tables");
    fireEvent.click(within(empty).getByRole("button", { name: DATA_COPY.newTable }));
    expect(screen.getByTestId("new-table-sheet")).toBeDefined();
    act(() => useStudioStore.setState({ activeProjectId: "beta-app" }));
    rerender();
    expect(screen.queryByTestId("new-table-sheet")).toBeNull();
    expect(screen.getByTestId("data-empty-no-tables")).toBeDefined();
    fireEvent.click(screen.getByTestId("data-new-table"));
    expect(screen.getByTestId("new-table-sheet")).toBeDefined();
  });

  it("a saved new table opens on its Fields, saying it was saved", async () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices]), { selection: { kind: "entity", id: "invoices" } });
    const commitOps = async (ops: Array<Record<string, unknown>>) => {
      const entity = ops[0]!.entity as EntityDefinition;
      const state = useStudioStore.getState().projectState!;
      useStudioStore.setState({ projectState: { ...state, entities: [...state.entities, entity] } });
      return { ok: true as const };
    };
    useStudioStore.setState({ commitOps: commitOps as never });
    renderPage();
    fireEvent.click(screen.getByTestId("data-new-table"));
    fireEvent.change(screen.getByTestId("new-table-name"), { target: { value: "orders" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-table-create"));
    });
    expect(selection()).toEqual({ kind: "entity", id: "orders" });
    // One new entry and nothing rewritten, so Back returns to invoices, where the user was.
    expect(navigations).toEqual([{ href: "/p/acme-saas/data/orders?tab=fields", replace: false }]);
    expect(screen.getByTestId("fields-tab")).toBeDefined();
    expect(screen.getByTestId("fields-created").textContent).toContain("orders");
  });

  it("a viewer sees the lock and the reason, no New table, and the empty state's action disabled with the reason", () => {
    signIn("viewer", blueprint(["dynamic-entities"], []));
    renderPage();
    const lock = screen.getByTestId("data-read-only");
    expect(lock.textContent).toMatch(/Viewers can't change this project/);
    expect(screen.queryByTestId("data-new-table")).toBeNull();
    const action = within(screen.getByTestId("data-empty-no-tables")).getByRole("button", { name: DATA_COPY.newTable });
    expect(action.getAttribute("aria-disabled") === "true" || action.hasAttribute("disabled")).toBe(true);
  });

  it("shows the rest and a callout when a brick that is on is missing from the catalog (partial)", () => {
    signIn("owner", blueprint(["dynamic-entities", "gone-brick"], [invoices]));
    renderPage();
    expect(screen.getByTestId("data-partial").textContent).toContain(DATA_COPY.partialTitle(1));
    expect(screen.getByTestId("entity-list-item-invoices")).toBeDefined();
  });

  it("while comparing, marks added, changed and removed tables on their rows", () => {
    const from = blueprint(["dynamic-entities"], [invoices, orders]);
    const changed = { ...invoices, fields: [...invoices.fields, { name: "due", type: "date" as const, required: false }] };
    const audit: EntityDefinition = { name: "audit_logs", workspaceScoped: true, fields: [{ name: "action", type: "text", required: true }] };
    const to = blueprint(["dynamic-entities"], [changed, audit]);
    signIn("owner", from, {
      canvasVisualDiff: {
        fromRev: 1,
        toRev: 2,
        fromState: from,
        toState: to,
        diff: { entities: { added: [audit], removed: [orders], updated: [{ name: "invoices" }] }, bricks: { added: [], removed: [], updated: [] } } as never,
      },
    });
    renderPage();
    expect(screen.getByTestId("diff-badge-entity-added-audit_logs").textContent).toContain(DATA_COPY.review.added);
    expect(screen.getByTestId("diff-badge-entity-changed-invoices").textContent).toContain(DATA_COPY.review.changed);
    expect(screen.getByTestId("diff-badge-entity-removed-orders").textContent).toContain(DATA_COPY.review.removed);
  });

  it("the wallet ledger from a link with no wallet or usage brick on teaches, and opens the credit wallet on Bricks", () => {
    signIn("owner", blueprint(["dynamic-entities"], [invoices]), { selection: { kind: "entity", id: WALLET_LEDGER_ID } });
    renderPage();
    const empty = screen.getByTestId("data-empty-wallet-off");
    expect(screen.queryByRole("tab")).toBeNull();
    fireEvent.click(within(empty).getByRole("button", { name: DATA_COPY.openBrick }));
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/bricks/credit-wallet?tab=catalog", replace: false });
  });

  it("the wallet ledger has no tabs and says it is read-only", () => {
    signIn("owner", blueprint(["credit-wallet"], []), { selection: { kind: "entity", id: WALLET_LEDGER_ID }, view: { ...DEFAULT_VIEW, dataTab: "fields" } });
    // The legacy wallet ledger loads its data on mount (the requests wait); this test looks only at the page around it.
    renderPage();
    expect(title()).toContain(DATA_COPY.walletLedgerName);
    expect(screen.getByText(DATA_COPY.source.walletLedger)).toBeDefined();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByTestId("wallet-ledger-view")).toBeDefined();
  });
});
