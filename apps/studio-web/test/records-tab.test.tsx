// @vitest-environment jsdom
// Story 10.8: the Records tab. The lock and its reason come from one function (production, a viewer, a replay, a
// comparison, a brick's table); writes are confirmed, send only the changed fields, say when the record changed
// meanwhile, refuse a second write while one is saving, show one alert through the copy, and an answer for a project
// the page has left is dropped. The data-browser endpoints are the server's (see data-browser.test.tsx for the real
// worker); here a small fake answers them.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RECORDS_COPY } from "../src/copy/data.ts";
import { errorText } from "../src/copy/errors.ts";
import { can } from "../src/data/permissions.ts";
import { DEFAULT_VIEW, registerStudioNavigator } from "../src/navigation.ts";
import { fieldProblem, fromText } from "../src/pages/data/record-sheet.tsx";
import { columnType, RecordsTab } from "../src/pages/data/records-tab.tsx";
import { recordsLockReason } from "../src/pages/data/records-lock.ts";
import { canvasLockReason, useStudioStore } from "../src/store.ts";
import type { StudioState } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState, EntityDefinition } from "../src/types.ts";

const invoices: EntityDefinition = {
  name: "invoices",
  workspaceScoped: true,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "amount", type: "integer", required: true },
  ],
};

const blueprint: BlueprintState = {
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: [{ id: "dynamic-entities", config: {} }],
  entities: [invoices],
  workflows: [],
  secretRefs: [],
};

const COLUMNS = [
  { name: "id", type: "TEXT", notNull: true, primaryKey: true, readOnly: true },
  { name: "workspace_id", type: "TEXT", notNull: true, primaryKey: false, readOnly: true },
  { name: "title", type: "TEXT", notNull: true, primaryKey: false, readOnly: false },
  { name: "amount", type: "INTEGER", notNull: true, primaryKey: false, readOnly: false },
];

interface Fake {
  rows: Array<Record<string, unknown>>;
  total?: number;
  tables: Array<{ name: string; category: "entity" | "brick"; readOnly: boolean }>;
  writes: Array<{ method: string; url: string; body: Record<string, unknown> }>;
  /** Answer the next write with this refusal. */
  refuse?: { status: number; code: string; message: string };
  /** Hold writes until released. */
  hold?: boolean;
  release: Array<() => void>;
  auditFails?: boolean;
  /** What a read without an id filter answers (the window on screen); `rows` when unset. */
  windowRows?: Array<Record<string, unknown>>;
  /** The tables list their columns without `id`. */
  noId?: boolean;
}

let fake: Fake;
const fetchBefore = globalThis.fetch;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname.endsWith("/data/workspaces")) return json({ ok: true, envName: "preview", workspaces: ["ws_1", "ws_2"] });
    if (url.pathname.endsWith("/data/tables"))
      return json({
        ok: true,
        envName: "preview",
        readOnly: false,
        tables: fake.tables.map((t) => ({
          ...t,
          tableName: `ent_${t.name}`,
          label: t.name,
          isLedger: false,
          columns: fake.noId ? COLUMNS.filter((c) => c.name !== "id") : COLUMNS,
        })),
      });
    if (url.pathname.endsWith("/data/audit-log")) {
      if (fake.auditFails) return json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, 500);
      return json({ ok: true, entries: [] });
    }
    if (/\/rows(\/[^/]+)?$/.test(url.pathname) && method === "GET") {
      // A read by id (the sheet's re-read) looks at every record; any other read answers the window on screen.
      if (url.searchParams.get("filterCol") === "id") {
        const rows = fake.rows.filter((r) => String(r.id) === url.searchParams.get("filterVal")).slice(0, 1);
        return json({ ok: true, columns: COLUMNS, rows, totalCount: rows.length, compiledSql: "" });
      }
      const rows = fake.windowRows ?? fake.rows;
      return json({ ok: true, columns: COLUMNS, rows, totalCount: fake.total ?? rows.length, compiledSql: "" });
    }
    if (/\/rows/.test(url.pathname)) {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      fake.writes.push({ method, url: url.pathname, body });
      if (fake.hold) await new Promise<void>((resolve) => fake.release.push(resolve));
      if (fake.refuse) return json({ error: { code: fake.refuse.code, message: fake.refuse.message } }, fake.refuse.status);
      return json({ ok: true, operation: "update", auditId: "dba_1" });
    }
    return json({ ok: true });
  }) as typeof fetch;
}

function signIn(role: "owner" | "viewer", patch: Partial<StudioState> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [
      { project: "acme-saas", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "2026-12-08T00:00:00.000Z" },
      { project: "beta-app", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "2026-12-08T00:00:00.000Z" },
    ],
    activeProjectId: "acme-saas",
    projectState: blueprint,
    catalog: DEFAULT_CATALOG,
    activeNav: "data",
    selection: { kind: "entity", id: "invoices" },
    view: { ...DEFAULT_VIEW, browserWorkspace: "ws_1" },
    ...patch,
  });
}

function renderTab(id = "invoices", source: { kind: "blueprint" } | { kind: "brick"; brickId: string; brickName: string } = { kind: "blueprint" }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RecordsTab table={{ id, source }} entity={id === "invoices" ? invoices : undefined} />
    </QueryClientProvider>,
  );
}

const addButton = () => screen.getByRole("button", { name: RECORDS_COPY.addRecord });
const isDisabled = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled");

let navigations: Array<{ href: string; replace: boolean }> = [];
let unregister: () => void = () => {};

beforeEach(() => {
  fake = {
    rows: [{ id: "inv_1", workspace_id: "ws_1", title: "First", amount: 10 }],
    tables: [{ name: "invoices", category: "entity", readOnly: false }],
    writes: [],
    release: [],
  };
  installFetch();
  navigations = [];
  unregister = registerStudioNavigator((href, { replace }) => navigations.push({ href, replace: Boolean(replace) }));
});

afterEach(() => {
  unregister();
  cleanup();
  globalThis.fetch = fetchBefore;
});

describe("recordsLockReason (story 10.8)", () => {
  const owner = can("edit_records", "owner");
  const entity = { category: "entity" as const, readOnly: false };
  const base = { environment: "preview" as const, edit: owner, canvas: null, table: entity };

  it("lets a builder edit an entity table in Preview or Sandbox", () => {
    expect(recordsLockReason(base)).toBeNull();
    expect(recordsLockReason({ ...base, environment: "sandbox" })).toBeNull();
  });

  it("locks Production first, then the role, a replay, a comparison and the table, each with its reason", () => {
    const viewer = can("edit_records", "viewer");
    expect(recordsLockReason({ ...base, environment: "production", edit: viewer })).toBe(RECORDS_COPY.lock.production);
    expect(recordsLockReason({ ...base, edit: viewer })).toBe(viewer.reason);
    expect(recordsLockReason({ ...base, canvas: "replay" })).toBe(canvasLockReason("replay"));
    expect(recordsLockReason({ ...base, canvas: "compare" })).toBe(canvasLockReason("compare"));
    expect(recordsLockReason({ ...base, canvas: "proposal" })).toBe(canvasLockReason("proposal"));
    expect(recordsLockReason({ ...base, table: { category: "brick", readOnly: true }, brickName: "Credit wallet" })).toBe(
      RECORDS_COPY.lock.brick("Credit wallet"),
    );
    expect(recordsLockReason({ ...base, table: { category: "entity", readOnly: true } })).toBe(RECORDS_COPY.lock.readOnly);
    expect(recordsLockReason({ ...base, table: null })).toBe(RECORDS_COPY.lock.notHere);
  });

  it("names column types from the blueprint, else from the SQL type", () => {
    expect(columnType({ name: "amount", type: "INTEGER" }, invoices)).toBe("integer");
    expect(columnType({ name: "total", type: "REAL" }, undefined)).toBe("number");
    expect(columnType({ name: "note", type: "TEXT" }, undefined)).toBe("text");
  });
});

describe("record field values (story 10.8)", () => {
  const int = { name: "amount", type: "INTEGER", notNull: true, primaryKey: false, readOnly: false };
  const real = { name: "rate", type: "REAL", notNull: false, primaryKey: false, readOnly: false };
  const text = { name: "note", type: "TEXT", notNull: false, primaryKey: false, readOnly: false };

  it("takes decimal digits only, with an optional sign and point; hex and exponents are refused", () => {
    expect(fieldProblem(real, "-12.5", "update")).toBeUndefined();
    expect(fromText(real, "-12.5", "update")).toBe(-12.5);
    expect(fieldProblem(real, "0x10", "update")).toBe(RECORDS_COPY.sheet.enterNumber("rate"));
    expect(fieldProblem(real, "1e3", "update")).toBe(RECORDS_COPY.sheet.enterNumber("rate"));
    expect(fieldProblem(int, "12.5", "update")).toBe(RECORDS_COPY.sheet.enterWholeNumber("amount"));
    expect(fieldProblem(real, "9".repeat(400), "update")).toBe(RECORDS_COPY.sheet.tooLarge("rate"));
  });

  it("keeps an integer past the safe range as its digits", () => {
    expect(fieldProblem(int, "9007199254740993", "update")).toBeUndefined();
    expect(fromText(int, "9007199254740993", "update")).toBe("9007199254740993");
    expect(fromText(int, "42", "update")).toBe(42);
  });

  it("an empty required field is refused on edit; a cleared nullable one sends null; on insert it is left out", () => {
    expect(fieldProblem(int, "", "update")).toBe(RECORDS_COPY.sheet.enterValue);
    expect(fromText(text, "", "update")).toBeNull();
    expect(fromText(real, " ", "update")).toBeNull();
    expect(fieldProblem(int, "", "insert")).toBeUndefined();
    expect(fromText(int, "", "insert")).toBeUndefined();
  });
});

describe("Records tab (story 10.8)", () => {
  it("shows the lock and the reason in Production, with Add record and the row actions disabled", async () => {
    signIn("owner", { view: { ...DEFAULT_VIEW, environment: "production", browserWorkspace: "ws_1" } });
    renderTab();
    await screen.findByText("inv_1");
    expect(screen.getByTestId("records-tab").textContent).toContain(RECORDS_COPY.lock.production);
    expect(isDisabled(addButton())).toBe(true);
    expect(screen.queryByTestId("records-editing-on")).toBeNull();
    // No audit line in Production: nothing is ever written there.
    expect(screen.queryByTestId("records-audit")).toBeNull();
  });

  it("a viewer sees the role's reason and no write reaches the API", async () => {
    signIn("viewer");
    renderTab();
    await screen.findByText("inv_1");
    const reason = can("edit_records", "viewer").reason!;
    expect(screen.getByTestId("records-tab").textContent).toContain(reason);
    expect(isDisabled(addButton())).toBe(true);
    // A row opens read-only: the fields carry the reason and Save is disabled with it.
    fireEvent.click(screen.getByText("inv_1"));
    const save = await screen.findByTestId("record-sheet-save");
    expect(isDisabled(save)).toBe(true);
    fireEvent.click(save);
    expect(fake.writes).toEqual([]);
  });

  it("a brick's table is read-only with the brick named", async () => {
    fake.tables = [{ name: "credit_paid_marks", category: "brick", readOnly: true }];
    signIn("owner");
    renderTab("credit_paid_marks", { kind: "brick", brickId: "credit-wallet", brickName: "Credit wallet" });
    await screen.findByText("inv_1");
    expect(screen.getByTestId("records-tab").textContent).toContain(RECORDS_COPY.lock.brick("Credit wallet"));
  });

  it("a replay, a comparison or a proposal preview on screen locks the records", async () => {
    signIn("owner", { view: { ...DEFAULT_VIEW, browserWorkspace: "ws_1", replayRun: "run_1" } });
    renderTab();
    await screen.findByText("inv_1");
    expect(screen.getByTestId("records-tab").textContent).toContain(canvasLockReason("replay"));
  });

  it("adds a record after a confirm and returns to the grid", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "Second" } });
    fireEvent.change(screen.getByTestId("record-field-amount"), { target: { value: "25" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    // Nothing is sent before the confirm.
    expect(fake.writes).toEqual([]);
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.addLabel }));
    await waitFor(() => expect(screen.queryByTestId("record-sheet-save")).toBeNull());
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.method).toBe("POST");
    expect(fake.writes[0]!.body).toMatchObject({ workspaceId: "ws_1", confirmWrite: true, row: { title: "Second", amount: 25 } });
  });

  it("says when the record changed since it was opened, and Use latest starts again from it; only changed fields are sent", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    fireEvent.change(await screen.findByTestId("record-field-amount"), { target: { value: "42" } });
    // Someone else changes the title meanwhile.
    fake.rows = [{ id: "inv_1", workspace_id: "ws_1", title: "Renamed elsewhere", amount: 10 }];
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    const changed = await screen.findByTestId("record-sheet-changed");
    expect(changed.textContent).toContain(RECORDS_COPY.sheet.changedTitle);
    expect(fake.writes).toEqual([]);
    // Saving again (told) keeps their title: only amount is sent.
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.editLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    expect(fake.writes[0]!.body.patch).toEqual({ amount: 42 });
    expect(fake.writes[0]!.url).toMatch(/\/rows\/inv_1$/);
  });

  it("Use latest puts the user's changes on top of the latest values, and names the fields both people changed", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    fireEvent.change(await screen.findByTestId("record-field-amount"), { target: { value: "42" } });
    fake.rows = [{ id: "inv_1", workspace_id: "ws_1", title: "Renamed elsewhere", amount: 11 }];
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    const changed = await screen.findByTestId("record-sheet-changed");
    expect(within(changed).getByTestId("record-sheet-both").textContent).toContain(RECORDS_COPY.sheet.bothChanged(["amount"]));
    fireEvent.click(within(changed).getByRole("button", { name: RECORDS_COPY.sheet.useLatest }));
    expect((screen.getByTestId("record-field-title") as HTMLInputElement).value).toBe("Renamed elsewhere");
    expect((screen.getByTestId("record-field-amount") as HTMLInputElement).value).toBe("42");
    expect(screen.queryByTestId("record-sheet-changed")).toBeNull();
    // Saved from there: only the user's field goes.
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.editLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    expect(fake.writes[0]!.body.patch).toEqual({ amount: 42 });
  });

  it("re-reads the record by id, so a record that moved out of the window still saves", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    fireEvent.change(await screen.findByTestId("record-field-amount"), { target: { value: "42" } });
    // The window on screen no longer holds inv_1 (other records were added before it); the record itself is unchanged.
    fake.windowRows = [{ id: "inv_0", workspace_id: "ws_1", title: "Zero", amount: 1 }];
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.editLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    expect(screen.queryByTestId("record-sheet-gone")).toBeNull();
  });

  it("a lock that appears while the confirm is open takes the confirm away and nothing is sent", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "X" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    expect(await screen.findByText(RECORDS_COPY.confirm.addTitle("invoices"))).toBeDefined();
    act(() => useStudioStore.setState((state) => ({ view: { ...state.view, replayRun: "run_1" } })));
    await waitFor(() => expect(screen.queryByText(RECORDS_COPY.confirm.addTitle("invoices"))).toBeNull());
    expect(isDisabled(screen.getByTestId("record-sheet-save"))).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  it("a delete confirmed after a lock appeared is not sent, and says why", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByRole("button", { name: `More actions for ${RECORDS_COPY.recordLabel("invoices", "inv_1")}` }));
    fireEvent.click(await screen.findByRole("menuitem", { name: RECORDS_COPY.deleteRecord }));
    await screen.findByText(RECORDS_COPY.confirm.deleteTitle("inv_1"));
    act(() => useStudioStore.setState((state) => ({ view: { ...state.view, replayRun: "run_1" } })));
    fireEvent.click(screen.getByRole("button", { name: RECORDS_COPY.confirm.deleteLabel }));
    expect((await screen.findByTestId("records-error")).textContent).toContain(canvasLockReason("replay"));
    expect(fake.writes).toEqual([]);
  });

  it("an environment change through the URL closes an open sheet", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    await screen.findByTestId("record-sheet-save");
    // The router mirrors a URL change (Back, a typed ?env=) into the store.
    act(() => useStudioStore.setState((state) => ({ view: { ...state.view, environment: "production" } })));
    await waitFor(() => expect(screen.queryByTestId("record-sheet-save")).toBeNull());
  });

  it("inserts only the filled fields, so column defaults apply", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "Only title" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.addLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    expect(fake.writes[0]!.body.row).toEqual({ title: "Only title" });
  });

  it("an emptied required field on edit says Enter a value and sends nothing", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    expect(await screen.findByText(RECORDS_COPY.sheet.enterValue)).toBeDefined();
    expect(fake.writes).toEqual([]);
  });

  it("a table without an id column can't have its records edited, and says why", async () => {
    fake.noId = true;
    signIn("owner");
    renderTab();
    await screen.findByText("First");
    const more = screen.getAllByRole("button", { name: /More actions for/ })[0]!;
    fireEvent.click(more);
    await screen.findByRole("menuitem", { name: new RegExp(RECORDS_COPY.editRecord) });
    expect(document.body.textContent).toContain(RECORDS_COPY.lock.noId);
  });

  it("a record deleted meanwhile says so and sends nothing", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByText("inv_1"));
    fireEvent.change(await screen.findByTestId("record-field-amount"), { target: { value: "42" } });
    fake.rows = [];
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    expect((await screen.findByTestId("record-sheet-gone")).textContent).toContain(RECORDS_COPY.sheet.goneTitle);
    expect(fake.writes).toEqual([]);
  });

  it("a refused write shows one alert with the copy's sentence, the code under Details, and keeps the sheet open", async () => {
    fake.refuse = { status: 403, code: "PRODUCTION_DATA_WRITE_FORBIDDEN", message: "Production is read-only" };
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "X" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.addLabel }));
    const alert = await screen.findByTestId("record-sheet-error");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain(errorText("PRODUCTION_DATA_WRITE_FORBIDDEN", { withDetails: true }));
    expect(alert.textContent).toContain("PRODUCTION_DATA_WRITE_FORBIDDEN");
    expect(screen.getByTestId("record-sheet-save")).toBeDefined();
  });

  it("deletes a record after a danger confirm naming it; a refusal shows one alert", async () => {
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(screen.getByRole("button", { name: `More actions for ${RECORDS_COPY.recordLabel("invoices", "inv_1")}` }));
    fireEvent.click(await screen.findByRole("menuitem", { name: RECORDS_COPY.deleteRecord }));
    expect(await screen.findByText(RECORDS_COPY.confirm.deleteTitle("inv_1"))).toBeDefined();
    expect(fake.writes).toEqual([]);
    fake.refuse = { status: 404, code: "ROW_NOT_FOUND", message: "gone" };
    fireEvent.click(screen.getByRole("button", { name: RECORDS_COPY.confirm.deleteLabel }));
    const alert = await screen.findByTestId("records-error");
    expect(fake.writes[0]!.method).toBe("DELETE");
    expect(fake.writes[0]!.url).toMatch(/\/rows\/inv_1$/);
    expect(alert.textContent).toContain(errorText("ROW_NOT_FOUND", { withDetails: true }));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("while a write is saving, every other write action says another change is still saving", async () => {
    fake.hold = true;
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "X" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.addLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    // The sheet's Cancel waits too; behind it, the toolbar's Add record says why it is off.
    await waitFor(() => expect(isDisabled(screen.getAllByRole("button", { name: RECORDS_COPY.addRecord, hidden: true })[0]!)).toBe(true));
    expect(document.body.textContent).toContain(RECORDS_COPY.busy);
    await act(async () => {
      for (const release of fake.release) release();
    });
    await waitFor(() => expect(screen.queryByTestId("record-sheet-save")).toBeNull());
  });

  it("drops a write's answer (here a refusal) that lands after the page moved to another project", async () => {
    fake.hold = true;
    fake.refuse = { status: 403, code: "FORBIDDEN_ROLE", message: "no" };
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await screen.findByTestId("records-editing-on");
    fireEvent.click(addButton());
    fireEvent.change(await screen.findByTestId("record-field-title"), { target: { value: "X" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.addLabel }));
    await waitFor(() => expect(fake.writes).toHaveLength(1));
    act(() => useStudioStore.setState({ activeProjectId: "beta-app" }));
    await act(async () => {
      for (const release of fake.release) release();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("past 100 records, a window line moves through them 100 at a time", async () => {
    fake.total = 340;
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    const line = await screen.findByTestId("records-window");
    expect(line.textContent).toContain(RECORDS_COPY.windowLine(1, 1, 340));
    expect(line.textContent).toContain(RECORDS_COPY.sortedWithin(1, 1));
    expect(isDisabled(within(line).getByRole("button", { name: RECORDS_COPY.previousWindow }))).toBe(true);
  });

  it("an audit trail that fails to load says so in a sentence", async () => {
    fake.auditFails = true;
    signIn("owner");
    renderTab();
    await screen.findByText("inv_1");
    await waitFor(() => expect(screen.getByTestId("records-audit-latest").textContent).toBe(RECORDS_COPY.audit.failed));
  });

  it("a workspace the environment lacks falls back to the first one, with a replace", async () => {
    signIn("owner", { view: { ...DEFAULT_VIEW, browserWorkspace: "ws_gone" } });
    renderTab();
    await waitFor(() => expect(useStudioStore.getState().view.browserWorkspace).toBe("ws_1"));
    expect(navigations.at(-1)?.replace).toBe(true);
  });
});
