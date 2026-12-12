// @vitest-environment jsdom
// Story 10.9: the Fields tab. The field table lists the fields in order with each type explained in one line; Add field
// (at most 30), Move up and Move down from the ⋯ menu, and Remove field each commit one update_entity on the revision
// shown; removing a field or the table names the data lost and the workflows affected and waits for the typed name; the
// lock and its reason come from one function (a viewer, Production, a replay, a comparison, a proposal); a change still
// saving disables every edit and a send that arrives anyway shows the one alert; refusals use the copy; New table asks
// for a name and a first field and turns on the Data tables brick in the same batch when it is off.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIELDS_COPY } from "../src/copy/data.ts";
import { errorText } from "../src/copy/errors.ts";
import { can } from "../src/data/permissions.ts";
import { DEFAULT_VIEW, registerStudioNavigator } from "../src/navigation.ts";
import { FieldsTab } from "../src/pages/data/fields-tab.tsx";
import {
  FIELD_TYPES,
  affectedWorkflows,
  fieldChange,
  fieldDetails,
  fieldRisks,
  fieldProblems,
  fieldWithType,
  fieldsLockReason,
  moveField,
  tableNameProblem,
  tablesLinkingTo,
} from "../src/pages/data/fields.ts";
import { NewTableSheet } from "../src/pages/data/new-table-sheet.tsx";
import { canvasLockReason, useStudioStore } from "../src/store.ts";
import type { StudioState } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState, EntityDefinition, EntityField, WorkflowDefinition } from "../src/types.ts";

const invoices: EntityDefinition = {
  name: "invoices",
  workspaceScoped: true,
  fields: [
    { name: "title", type: "text", required: true, maxLength: 160 },
    { name: "amount", type: "integer", required: true, min: 0, max: 100000 },
    { name: "status", type: "enum", required: false, values: ["draft", "paid"] },
  ],
};

const notify: WorkflowDefinition = {
  id: "wf-notify",
  name: "Notify on paid",
  trigger: { kind: "event", event: "dynamic-entities.record_created" },
  nodes: [
    { id: "trigger", type: "dynamic-entities.record_created", label: "Created", data: { entity: "invoices" } },
    { id: "if", type: "core.if", label: "If", data: { field: "{{steps.trigger.output.record.status}}", operator: "eq", value: "paid" } },
  ],
  edges: [{ id: "e1", source: "trigger", target: "if" }],
};

const blueprint = (bricks: string[] = ["multi-workspace", "dynamic-entities"], entities: EntityDefinition[] = [invoices]): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((id) => ({ id, config: {} })),
  entities,
  workflows: [notify],
  secretRefs: [],
});

type Commit = { ops: Array<Record<string, unknown>>; summary?: string; options?: { baseRevision?: number; onStale?: string } };
let commits: Commit[] = [];
let answer: (ops: Array<Record<string, unknown>>) => Awaited<ReturnType<StudioState["commitOps"]>> = () => ({ ok: true, state: blueprint(), revision: 8 });

function signIn(role: "owner" | "viewer", patch: Partial<StudioState> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: blueprint(),
    currentRevision: 7,
    catalog: DEFAULT_CATALOG,
    activeNav: "data",
    view: { ...DEFAULT_VIEW, dataTab: "fields" },
    ...patch,
  });
  // A fake commit: records what was sent and applies an update_entity to the store, as the server would.
  const commitOps = (async (ops: Array<Record<string, unknown>>, summary?: string, options?: Commit["options"]) => {
    commits.push({ ops, summary, options });
    const res = answer(ops);
    if (res.ok) {
      const op = ops[0]!;
      const state = useStudioStore.getState().projectState!;
      const entities =
        op.type === "update_entity"
          ? state.entities.map((e) => (e.name === (op.entity as EntityDefinition).name ? (op.entity as EntityDefinition) : e))
          : op.type === "remove_entity"
            ? state.entities.filter((e) => e.name !== op.name)
            : state.entities;
      useStudioStore.setState({ projectState: { ...state, entities }, currentRevision: 8 });
    }
    return res;
  }) as unknown as StudioState["commitOps"];
  useStudioStore.setState({ commitOps });
}

function renderTab(onTableRemoved: (table: string) => void = () => undefined) {
  const Tab = () => {
    const entity = useStudioStore((s) => s.projectState?.entities.find((e) => e.name === "invoices"));
    return (
      <FieldsTab
        table={{ id: "invoices", source: { kind: "blueprint" } }}
        entity={entity}
        onOpenBrick={() => undefined}
        onOpenRecords={() => undefined}
        onTableRemoved={onTableRemoved}
      />
    );
  };
  return render(<Tab />);
}

const names = () => screen.getAllByTestId(/^field-row-/).map((el) => el.textContent);
const menu = (field: string) => screen.getByRole("button", { name: `More actions for ${FIELDS_COPY.fieldLabel("invoices", field)}` });
const disabled = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled") || el.hasAttribute("data-disabled");

let unregister: () => void = () => {};

beforeEach(() => {
  commits = [];
  answer = () => ({ ok: true, state: blueprint(), revision: 8 });
  unregister = registerStudioNavigator(() => undefined);
});

afterEach(() => {
  unregister();
  cleanup();
});

describe("Fields tab helpers (story 10.9)", () => {
  it("explains each of the 12 field types in one line", () => {
    expect(FIELD_TYPES).toHaveLength(12);
    for (const type of FIELD_TYPES) {
      const line = FIELDS_COPY.types[type];
      expect(line.length).toBeGreaterThan(10);
      expect(line).not.toContain("\n");
    }
  });

  it("says a field's settings in words", () => {
    expect(fieldDetails(invoices.fields[0]!)).toBe("Up to 160 characters");
    expect(fieldDetails(invoices.fields[1]!)).toBe("From 0 to 100,000");
    expect(fieldDetails(invoices.fields[2]!)).toBe("One of draft, paid");
    expect(fieldDetails({ name: "total", type: "money", currencies: ["INR", "USD"], unique: true })).toBe("In INR, USD · Unique");
    expect(fieldDetails({ name: "account", type: "relation", relation: "accounts.id", indexed: true })).toBe("Links to accounts.id · Indexed");
    expect(fieldDetails({ name: "paid", type: "boolean" })).toBe("");
  });

  it("finds a draft field's problems in the copy's words", () => {
    expect(fieldProblems({ name: "", type: "text" }, []).name).toBe(FIELDS_COPY.problems.nameEmpty);
    expect(fieldProblems({ name: "workspace_id", type: "text" }, []).name).toBe(FIELDS_COPY.problems.nameReserved("workspace_id"));
    expect(fieldProblems({ name: "Title", type: "text" }, []).name).toBe(FIELDS_COPY.problems.namePattern);
    expect(fieldProblems({ name: "title", type: "text" }, invoices.fields).name).toBe(FIELDS_COPY.problems.nameTaken("title"));
    expect(fieldProblems({ name: "total", type: "money", currencies: ["inr"] }, []).currencies).toBe(FIELDS_COPY.problems.currenciesPattern);
    expect(fieldProblems({ name: "stage", type: "enum", values: [] }, []).values).toBe(FIELDS_COPY.problems.valuesEmpty);
    expect(fieldProblems({ name: "owner", type: "relation", relation: "" }, []).relation).toBe(FIELDS_COPY.problems.relationEmpty);
    expect(fieldProblems({ name: "total", type: "money", currencies: ["INR"] }, invoices.fields)).toEqual({});
  });

  it("checks a new table's name against the tables and the bricks' routes", () => {
    const reserved = new Set(["wallet"]);
    expect(tableNameProblem("", [], reserved)).toBe(FIELDS_COPY.problems.tableEmpty);
    expect(tableNameProblem("Orders", [], reserved)).toBe(FIELDS_COPY.problems.tablePattern);
    expect(tableNameProblem("wallet", [], reserved)).toBe(FIELDS_COPY.problems.tableReserved("wallet"));
    expect(tableNameProblem("invoices", ["invoices"], reserved)).toBe(FIELDS_COPY.problems.tableTaken("invoices"));
    expect(tableNameProblem("orders", ["invoices"], reserved)).toBeUndefined();
  });

  it("gives a new type its own settings and keeps the flags; a rename or a new type is destructive", () => {
    const money = fieldWithType({ name: "total", type: "text", required: true, unique: true, maxLength: 500 }, "money");
    expect(money).toEqual({ name: "total", type: "money", required: true, unique: true, currencies: ["INR"] });
    expect(fieldWithType(money, "relation", ["accounts"])).toMatchObject({ type: "relation", relation: "accounts.id" });
    expect(fieldChange(invoices.fields[0]!, { ...invoices.fields[0]!, name: "name" })).toBe("rename");
    expect(fieldChange(invoices.fields[0]!, fieldWithType(invoices.fields[0]!, "number"))).toBe("retype");
    // Same storage (a TEXT or an INTEGER column, as the deploy maps them): the values stay, so no typed confirm.
    expect(fieldChange(invoices.fields[0]!, fieldWithType(invoices.fields[0]!, "longtext"))).toBeNull();
    expect(fieldChange(invoices.fields[0]!, fieldWithType(invoices.fields[0]!, "string"))).toBeNull();
    expect(fieldChange(invoices.fields[1]!, fieldWithType(invoices.fields[1]!, "number"))).toBeNull();
    expect(fieldChange(invoices.fields[0]!, { ...invoices.fields[0]!, required: false } as EntityField)).toBeNull();
  });

  it("warns, without a typed confirm, when kept values may no longer fit", () => {
    const status = invoices.fields[2]!;
    const r = FIELDS_COPY.risks;
    expect(fieldRisks(status, { ...status, values: ["draft"] } as EntityField)).toEqual([r.valuesRemoved(["paid"])]);
    expect(fieldRisks(status, { ...status, values: ["draft", "paid", "void"] } as EntityField)).toEqual([]);
    expect(fieldRisks(status, { ...status, required: true })).toEqual([r.nowRequired]);
    const total: EntityField = { name: "total", type: "money", currencies: ["INR", "USD"] };
    expect(fieldRisks(total, { ...total, currencies: ["INR"] })).toEqual([r.currenciesRemoved(["USD"])]);
    const title = invoices.fields[0]!;
    expect(fieldRisks(title, fieldWithType(title, "string"))).toEqual([r.retyped("text", "string")]);
    expect(fieldRisks(title, { ...title, maxLength: 80 } as EntityField)).toEqual([r.shorter(80)]);
    // A destructive change gets the typed confirm instead.
    expect(fieldRisks(title, { ...title, name: "name" })).toEqual([]);
  });

  it("finds the tables that link to a table", () => {
    const orders: EntityDefinition = { name: "orders", workspaceScoped: true, fields: [{ name: "invoice", type: "relation", relation: "invoices.id" }] };
    const self: EntityDefinition = { name: "invoices", workspaceScoped: true, fields: [{ name: "parent", type: "relation", relation: "invoices.id" }] };
    expect(tablesLinkingTo([self, orders], "invoices")).toEqual(["orders"]);
    expect(tablesLinkingTo([self, orders], "orders")).toEqual([]);
  });

  it("moves a field up or down, and not past either end", () => {
    const order = (fields: EntityField[]) => fields.map((f) => f.name);
    expect(order(moveField(invoices.fields, 0, 1))).toEqual(["amount", "title", "status"]);
    expect(order(moveField(invoices.fields, 2, -1))).toEqual(["title", "status", "amount"]);
    expect(order(moveField(invoices.fields, 0, -1))).toEqual(["title", "amount", "status"]);
    expect(order(moveField(invoices.fields, 2, 1))).toEqual(["title", "amount", "status"]);
  });

  it("lists the workflows a change reaches: the table's, and for a field only those that use it", () => {
    const other: WorkflowDefinition = {
      ...notify,
      id: "wf-other",
      name: "Other",
      nodes: [{ id: "t", type: "core.manual", label: "Start", data: { status: "x" } }],
    };
    expect(affectedWorkflows([notify, other], "invoices")).toEqual([{ id: "wf-notify", name: "Notify on paid" }]);
    expect(affectedWorkflows([notify, other], "invoices", "status")).toEqual([{ id: "wf-notify", name: "Notify on paid" }]);
    expect(affectedWorkflows([notify, other], "invoices", "amount")).toEqual([]);
    const ported = { ...notify, nodes: [notify.nodes[0]!], edges: [{ id: "e", source: "trigger", target: "x", sourceHandle: "col-amount" }] };
    expect(affectedWorkflows([ported], "invoices", "amount")).toEqual([{ id: "wf-notify", name: "Notify on paid" }]);
  });

  it("decides the lock in one place: the role, Production, then a replay, a comparison or a proposal", () => {
    const owner = can("edit_blueprint", "owner");
    const viewer = can("edit_blueprint", "viewer");
    expect(fieldsLockReason({ environment: "preview", edit: owner, canvas: null })).toBeNull();
    expect(fieldsLockReason({ environment: "sandbox", edit: owner, canvas: null })).toBeNull();
    expect(fieldsLockReason({ environment: "preview", edit: viewer, canvas: null })).toBe(viewer.reason);
    expect(fieldsLockReason({ environment: "production", edit: owner, canvas: null })).toBe(FIELDS_COPY.lock.production);
    for (const lock of ["replay", "compare", "proposal"] as const) {
      expect(fieldsLockReason({ environment: "preview", edit: owner, canvas: lock })).toBe(canvasLockReason(lock));
    }
  });
});

describe("Fields tab (story 10.9)", () => {
  it("lists the fields in order, each type explained in one line, with Add field and Remove table", () => {
    signIn("owner");
    renderTab();
    expect(names()).toEqual(["title", "amount", "status"]);
    expect(screen.getByTestId("field-type-amount").textContent).toContain(FIELDS_COPY.types.integer);
    expect(screen.getByRole("button", { name: FIELDS_COPY.addField })).toBeDefined();
    expect(screen.getByRole("button", { name: FIELDS_COPY.removeTable })).toBeDefined();
    // Story 10.10: the routes, what uses the table and its SQL moved to the API tab; the legacy designer is gone.
    expect(screen.queryByText(/CREATE TABLE/)).toBeNull();
    expect(screen.queryByText(/Used by/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Show SQL" })).toBeNull();
  });

  it("adds a field in one revision on the revision shown", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: FIELDS_COPY.addField }));
    const name = await screen.findByTestId("field-sheet-name");
    fireEvent.change(name, { target: { value: "notes" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("field-sheet-save"));
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.options).toEqual({ baseRevision: 7, onStale: "refresh" });
    expect(commits[0]!.summary).toBe(FIELDS_COPY.summary.add("invoices", "notes"));
    const entity = commits[0]!.ops[0]!.entity as EntityDefinition;
    expect(entity.fields.map((f) => f.name)).toEqual(["title", "amount", "status", "notes"]);
    await waitFor(() => expect(screen.queryByTestId("field-sheet")).toBeNull());
    expect(names()).toEqual(["title", "amount", "status", "notes"]);
  });

  it("picks the money type from the Type select, explained under it", async () => {
    const user = userEvent.setup();
    signIn("owner");
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: FIELDS_COPY.addField }));
    const sheet = await screen.findByTestId("field-sheet");
    fireEvent.change(within(sheet).getByTestId("field-sheet-name"), { target: { value: "total" } });
    const type = within(document.body).getAllByRole("combobox")[0]!;
    act(() => type.focus());
    await user.keyboard("{ArrowDown}");
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: "money" }));
    await waitFor(() => expect(document.body.textContent).toContain(FIELDS_COPY.types.money));
    await act(async () => {
      fireEvent.click(screen.getByTestId("field-sheet-save"));
    });
    const entity = commits[0]!.ops[0]!.entity as EntityDefinition;
    expect(entity.fields.at(-1)).toEqual({ name: "total", type: "money", required: false, currencies: ["INR"] });
  });

  it("refuses a field name the table already has, with the reason and nothing sent", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: FIELDS_COPY.addField }));
    fireEvent.change(await screen.findByTestId("field-sheet-name"), { target: { value: "title" } });
    fireEvent.click(screen.getByTestId("field-sheet-save"));
    expect(commits).toHaveLength(0);
    expect(document.body.textContent).toContain(FIELDS_COPY.problems.nameTaken("title"));
  });

  it("moves a field down and up from the ⋯ menu, one revision each; the ends are disabled with the reason", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("title"));
    const up = await screen.findByRole("menuitem", { name: new RegExp(FIELDS_COPY.moveUp) });
    expect(disabled(up)).toBe(true);
    expect(up.textContent).toContain(FIELDS_COPY.alreadyFirst);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: FIELDS_COPY.moveDown }));
    });
    expect(names()).toEqual(["amount", "title", "status"]);
    fireEvent.click(menu("status"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.moveUp }));
    });
    expect(names()).toEqual(["amount", "status", "title"]);
    expect(commits).toHaveLength(2);
    expect(commits.map((c) => c.summary)).toEqual([FIELDS_COPY.summary.move("invoices", "title"), FIELDS_COPY.summary.move("invoices", "status")]);
  });

  it("removes a field only once its name is typed, naming the data lost and the workflow affected", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("status"));
    fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.removeField }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(FIELDS_COPY.confirm.removeFieldTitle("invoices", "status"));
    expect(dialog.textContent).toContain(FIELDS_COPY.confirm.fieldLost("invoices", "status"));
    expect(within(dialog).getByTestId("fields-impact-workflow-wf-notify").textContent).toBe("Notify on paid");
    const confirm = within(dialog).getByRole("button", { name: new RegExp(FIELDS_COPY.confirm.removeFieldLabel) });
    expect(disabled(confirm)).toBe(true);
    const typed = within(dialog).getByRole("textbox");
    fireEvent.change(typed, { target: { value: "statu" } });
    fireEvent.click(confirm);
    expect(commits).toHaveLength(0);
    fireEvent.change(typed, { target: { value: "status" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: FIELDS_COPY.confirm.removeFieldLabel }));
    });
    expect(commits).toHaveLength(1);
    expect((commits[0]!.ops[0]!.entity as EntityDefinition).fields.map((f) => f.name)).toEqual(["title", "amount"]);
    expect(names()).toEqual(["title", "amount"]);
    await waitFor(() => expect(document.activeElement?.textContent).toBe(FIELDS_COPY.addField));
  });

  it("renaming a field asks the typed confirm in the sheet before saving", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("amount"));
    fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.editField }));
    fireEvent.change(await screen.findByTestId("field-sheet-name"), { target: { value: "amount_cents" } });
    fireEvent.click(screen.getByTestId("field-sheet-save"));
    expect(commits).toHaveLength(0);
    const sheet = screen.getByTestId("field-sheet").closest("[data-slot=sheet]") as HTMLElement;
    expect(sheet.textContent).toContain(FIELDS_COPY.confirm.renameTitle("amount", "amount_cents"));
    fireEvent.change(within(sheet).getByLabelText("Type amount to confirm"), { target: { value: "amount" } });
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: FIELDS_COPY.confirm.changeLabel }));
    });
    expect((commits[0]!.ops[0]!.entity as EntityDefinition).fields.map((f) => f.name)).toEqual(["title", "amount_cents", "status"]);
  });

  it("sends an edit on the revision the sheet opened on, and a field changed meanwhile is not overwritten", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("status"));
    fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.editField }));
    const sheet = () => screen.getByTestId("field-sheet").closest("[data-slot=sheet]") as HTMLElement;
    fireEvent.click(within(sheet()).getByRole("checkbox", { name: FIELDS_COPY.sheet.unique }));
    // Another tab or an agent changes status (adds a value) at r8 while the sheet is open.
    act(() => {
      const state = useStudioStore.getState().projectState!;
      const entities = state.entities.map((e) => ({
        ...e,
        fields: e.fields.map((f) => (f.name === "status" ? { ...f, values: ["draft", "paid", "void"] } : f)),
      }));
      useStudioStore.setState({ projectState: { ...state, entities } as BlueprintState, currentRevision: 8 });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("field-sheet-save"));
    });
    // Nothing is sent over the other change; the sheet says the table changed and starts again from the latest field.
    expect(commits).toHaveLength(0);
    expect(within(sheet()).getByTestId("field-sheet-stale").textContent).toContain(FIELDS_COPY.staleTitle);
    const unique = within(sheet()).getByRole("checkbox", { name: FIELDS_COPY.sheet.unique });
    expect(unique.getAttribute("aria-checked") ?? String((unique as HTMLInputElement).checked)).not.toBe("true");
    fireEvent.click(unique);
    await act(async () => {
      fireEvent.click(screen.getByTestId("field-sheet-save"));
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.options).toEqual({ baseRevision: 8, onStale: "refresh" });
    const status = (commits[0]!.ops[0]!.entity as EntityDefinition).fields.find((f) => f.name === "status");
    expect(status).toMatchObject({ unique: true, values: ["draft", "paid", "void"] });
  });

  it("sends the opening revision, so a change elsewhere in the project meanwhile is refused as stale by the server", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("amount"));
    fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.editField }));
    fireEvent.click(within(screen.getByTestId("field-sheet")).getByRole("checkbox", { name: FIELDS_COPY.sheet.indexed }));
    act(() => useStudioStore.setState({ currentRevision: 8 }));
    answer = () => ({ ok: false, error: "stale", stale: true });
    await act(async () => {
      fireEvent.click(screen.getByTestId("field-sheet-save"));
    });
    expect(commits[0]!.options).toEqual({ baseRevision: 7, onStale: "refresh" });
    expect(screen.getByTestId("field-sheet-stale")).toBeDefined();
  });

  it("disables Remove table, naming the tables that link to it", () => {
    const orders: EntityDefinition = { name: "orders", workspaceScoped: true, fields: [{ name: "invoice", type: "relation", relation: "invoices.id" }] };
    signIn("owner", { projectState: blueprint(undefined, [invoices, orders]) });
    renderTab();
    const remove = screen.getByRole("button", { name: FIELDS_COPY.removeTable });
    expect(disabled(remove)).toBe(true);
    expect(document.body.textContent).toContain(FIELDS_COPY.linkedFrom(["orders"]));
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("removes the table after its name is typed, and tells the page", async () => {
    signIn("owner");
    let removed: string | null = null;
    renderTab((t) => (removed = t));
    fireEvent.click(screen.getByRole("button", { name: FIELDS_COPY.removeTable }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(FIELDS_COPY.confirm.tableLost("invoices", 3));
    expect(within(dialog).getByTestId("fields-impact-workflow-wf-notify")).toBeDefined();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "invoices" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: FIELDS_COPY.confirm.removeTableLabel }));
    });
    expect(commits[0]!.ops[0]).toMatchObject({ type: "remove_entity", name: "invoices" });
    expect(removed).toBe("invoices");
  });

  it.each([
    ["a viewer", "viewer", {}, (): string => can("edit_blueprint", "viewer").reason!],
    ["Production", "owner", { view: { ...DEFAULT_VIEW, dataTab: "fields", environment: "production" } }, (): string => FIELDS_COPY.lock.production],
    [
      "a comparison",
      "owner",
      { canvasVisualDiff: { fromRevision: 1, toRevision: 2, fromState: blueprint(), toState: blueprint(), diff: emptyDiff() } },
      (): string => canvasLockReason("compare"),
    ],
  ] as const)("is read-only for %s, with the lock and the reason, and sends nothing", (_label, role, patch, reason) => {
    signIn(role, patch as Partial<StudioState>);
    renderTab();
    expect(screen.getByTestId("fields-tab").hasAttribute("data-read-only")).toBe(true);
    expect(document.querySelector("[data-slot=table-read-only]")?.textContent).toContain(reason());
    expect(disabled(screen.getByRole("button", { name: FIELDS_COPY.addField }))).toBe(true);
    expect(disabled(screen.getByRole("button", { name: FIELDS_COPY.removeTable }))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: FIELDS_COPY.addField }));
    expect(screen.queryByTestId("field-sheet")).toBeNull();
    expect(commits).toHaveLength(0);
  });

  it("while another change saves, every edit says so; a confirm sent anyway shows the one alert", async () => {
    signIn("owner");
    renderTab();
    fireEvent.click(menu("status"));
    fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.removeField }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "status" } });
    act(() => useStudioStore.setState({ isMutating: true }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: FIELDS_COPY.confirm.removeFieldLabel }));
    });
    expect(commits).toHaveLength(0);
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain(FIELDS_COPY.busy);
    expect(disabled(screen.getByRole("button", { name: FIELDS_COPY.addField }))).toBe(true);
  });

  it("a refusal shows the copy's sentence with the code under Details; a stale revision says the table changed", async () => {
    signIn("owner");
    renderTab();
    answer = () => ({ ok: false, error: "nope", code: "INVALID_OP" });
    fireEvent.click(menu("title"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.moveDown }));
    });
    expect(screen.getByTestId("fields-error").textContent).toContain(errorText("INVALID_OP", { withDetails: true }));
    expect(screen.getByTestId("fields-error").textContent).not.toMatch(/^INVALID_OP/);
    answer = () => ({ ok: false, error: "stale", stale: true });
    fireEvent.click(menu("title"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: FIELDS_COPY.moveDown }));
    });
    expect(screen.getByTestId("fields-stale").textContent).toContain(FIELDS_COPY.staleTitle);
    expect(screen.queryByTestId("fields-error")).toBeNull();
  });
});

describe("New table sheet (story 10.9)", () => {
  it("refuses a reserved name, then creates the table with its first field and turns on the Data tables brick in the same batch", async () => {
    signIn("owner", { projectState: blueprint([], []) });
    let created: string | null = null;
    render(<NewTableSheet onClose={() => undefined} onCreated={(t) => (created = t)} />);
    expect(screen.getByTestId("new-table-brick-off")).toBeDefined();
    fireEvent.change(screen.getByTestId("new-table-name"), { target: { value: "wallet" } });
    fireEvent.click(screen.getByTestId("new-table-create"));
    expect(commits).toHaveLength(0);
    expect(document.body.textContent).toContain(FIELDS_COPY.problems.tableReserved("wallet"));
    fireEvent.change(screen.getByTestId("new-table-name"), { target: { value: "orders" } });
    fireEvent.change(screen.getByTestId("new-table-field-name"), { target: { value: "total" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-table-create"));
    });
    expect(commits).toHaveLength(1);
    const ops = commits[0]!.ops;
    expect(ops.map((op) => op.type)).toEqual(["enable_brick", "enable_brick", "add_entity"]);
    expect(ops.slice(0, 2).map((op) => op.brickId)).toEqual(["multi-workspace", "dynamic-entities"]);
    expect(ops[2]!.entity).toEqual({ name: "orders", workspaceScoped: true, fields: [{ name: "total", type: "text", required: true, maxLength: 500 }] });
    expect(commits[0]!.options).toEqual({ baseRevision: 7, onStale: "refresh" });
    expect(created).toBe("orders");
  });
});

function emptyDiff() {
  return {
    bricks: { added: [], removed: [], updated: [] },
    entities: { added: [], removed: [], updated: [] },
    workflows: { added: [], removed: [], updated: [] },
    secretRefs: { added: [], removed: [] },
    identityChanged: null,
  } as never;
}
