// Story 7.5: the Table (component-specs 10) on TanStack Table v9: 25 rows a page, sortable headers, per-column text
// filters, keyboard row navigation, a row click and a row menu, and the loading, empty, error and read-only states.
import { PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE, Table } from "../../src/ui/table.tsx";
import type { TableColumn, TableProps } from "../../src/ui/table.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Invoice extends Record<string, unknown> {
  id: string;
  customer: string;
  amount: number;
}

const CUSTOMERS = ["Acme", "Bluebird", "Cobalt"];
const ROWS: Invoice[] = Array.from({ length: 60 }, (_, i) => ({
  id: `inv_${String(i + 1).padStart(4, "0")}`,
  customer: CUSTOMERS[i % 3]!,
  amount: ((i * 37) % 100) + 1,
}));

const COLUMNS: TableColumn<Invoice>[] = [
  { id: "id", header: "Invoice", kind: "mono", value: (r) => r.id, filterable: true },
  { id: "customer", header: "Customer", value: (r) => r.customer, filterable: true },
  { id: "amount", header: "Amount", kind: "number", value: (r) => r.amount },
];

const EMPTY = { title: "Invoices are records.", body: "Add one.", action: { label: "Add invoice", icon: PlusIcon, onClick: () => undefined } };

function setup(overrides: Partial<TableProps<Invoice>> = {}) {
  const onRowClick = vi.fn();
  const onDelete = vi.fn();
  render(
    <Table
      label="Invoices"
      columns={COLUMNS}
      rows={ROWS}
      rowId={(r) => r.id}
      rowLabel={(r) => `invoice ${r.id}`}
      onRowClick={onRowClick}
      rowActions={() => [{ label: "Delete invoice", icon: TrashIcon, danger: true, edits: true, onSelect: onDelete }]}
      toolbarActions={[
        { label: "Add invoice", icon: PlusIcon, edits: true, onSelect: () => undefined },
        { label: "Export CSV", onSelect: () => undefined },
      ]}
      empty={EMPTY}
      {...overrides}
    />,
  );
  const table = screen.getByRole("table", { name: "Invoices" });
  const bodyRows = () =>
    within(table)
      .getAllByRole("row")
      .filter((r) => r.getAttribute("data-slot") === "table-row");
  return { onRowClick, onDelete, table, bodyRows };
}

const firstCells = (rows: HTMLElement[]) => rows.map((r) => r.querySelector("td")!.textContent);

describe("Table", () => {
  it("shows 25 rows a page and pages with Next and Previous; Previous is disabled with a reason on the first page", async () => {
    const user = userEvent.setup();
    const { bodyRows } = setup();
    expect(PAGE_SIZE).toBe(25);
    expect(bodyRows()).toHaveLength(25);
    expect(screen.getByText("1–25 of 60")).toBeTruthy();
    expect(screen.getByText("60 rows")).toBeTruthy();
    const previous = screen.getByRole("button", { name: "Previous page" });
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("This is the first page.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(firstCells(bodyRows())[0]).toBe("inv_0026");
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(bodyRows()).toHaveLength(10);
    expect(screen.getByText("51–60 of 60")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next page" }).getAttribute("aria-disabled")).toBe("true");
    await user.click(previous);
    expect(screen.getByText("26–50 of 60")).toBeTruthy();
  });

  it("sorts from the header button: ascending, descending, then none, with aria-sort", async () => {
    const user = userEvent.setup();
    const { bodyRows } = setup();
    const header = screen.getByRole("columnheader", { name: "Amount" });
    const amounts = () => bodyRows().map((r) => Number(r.querySelectorAll("td")[2]!.textContent));
    expect(header.getAttribute("aria-sort")).toBe("none");
    await user.click(within(header).getByRole("button"));
    expect(header.getAttribute("aria-sort")).toBe("ascending");
    expect(amounts()).toEqual([...amounts()].sort((a, b) => a - b));
    // Keyboard works too: the sort control is a button.
    within(header).getByRole("button").focus();
    await user.keyboard("{Enter}");
    expect(header.getAttribute("aria-sort")).toBe("descending");
    expect(amounts()[0]).toBe(100);
    await user.keyboard("{Enter}");
    expect(header.getAttribute("aria-sort")).toBe("none");
    expect(firstCells(bodyRows())[0]).toBe("inv_0001");
  });

  it("filters by text on the columns that allow it, counts the matches, and clears", async () => {
    const user = userEvent.setup();
    const { bodyRows } = setup();
    expect(screen.queryByRole("textbox", { name: "Filter Amount" })).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Filter Customer" }), "cob");
    expect(screen.getByText("20 of 60 rows")).toBeTruthy();
    expect(bodyRows().every((r) => r.querySelectorAll("td")[1]!.textContent === "Cobalt")).toBe(true);
    await user.type(screen.getByRole("textbox", { name: "Filter Invoice" }), "zzz");
    expect(screen.getByText("No rows match these filters.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(bodyRows()).toHaveLength(25);
    expect((screen.getByRole("textbox", { name: "Filter Customer" }) as HTMLInputElement).value).toBe("");
  });

  it("keyboard: rows are one tab stop; Up, Down, Home and End move; Enter opens; a click opens", async () => {
    const user = userEvent.setup();
    const { bodyRows, onRowClick } = setup();
    const rows = bodyRows();
    expect(rows.filter((r) => r.tabIndex === 0)).toEqual([rows[0]]);
    rows[0]!.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[1]);
    expect(rows[1]!.tabIndex).toBe(0);
    expect(rows[0]!.tabIndex).toBe(-1);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(document.activeElement).toBe(rows[0]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(rows[24]);
    await user.keyboard("{Home}{Enter}");
    expect(onRowClick).toHaveBeenLastCalledWith(ROWS[0]);
    await user.click(within(rows[4]!).getByText("inv_0005"));
    expect(onRowClick).toHaveBeenLastCalledWith(ROWS[4]);
  });

  it("the row menu opens without opening the row, and runs its action", async () => {
    const user = userEvent.setup();
    const { onRowClick, onDelete } = setup();
    const more = screen.getByRole("button", { name: "More actions for invoice inv_0002" });
    await user.click(more);
    expect(onRowClick).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("menuitem", { name: /Delete invoice/ }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
    // Enter on the focused menu button opens the menu, not the row.
    more.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("numbers are right-aligned and tabular; ids are mono", () => {
    const { bodyRows } = setup();
    const cells = bodyRows()[0]!.querySelectorAll("td");
    expect(cells[0]!.querySelector("[data-slot=truncated-text]")!.className).toContain("type-mono");
    expect(cells[2]!.className).toContain("text-right");
    expect(cells[2]!.querySelector("[data-slot=truncated-text]")!.className).toContain("tabular-nums");
    expect(screen.getByRole("columnheader", { name: "Amount" }).className).toContain("sticky");
  });

  it("loading: skeleton rows at row height in a busy table, and a plain message after 10s", () => {
    vi.useFakeTimers();
    const { table } = setup({ rows: [], loading: true, slowAfterMs: 10_000 });
    expect(table.getAttribute("aria-busy")).toBe("true");
    const skeletonRows = table.querySelectorAll("[data-slot=table-skeleton-row]");
    expect(skeletonRows).toHaveLength(5);
    expect(skeletonRows[0]!.className).toContain("h-row-height");
    expect(table.querySelector("[data-slot=loading-slow]")).toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(table.querySelector("[data-slot=loading-slow]")?.textContent).toMatch(/taking longer than usual/);
    expect(screen.queryByRole("columnheader", { name: "Amount" })!.getAttribute("aria-sort")).toBeNull();
  });

  it("empty: the teaching empty state with its action", () => {
    setup({ rows: [] });
    expect(screen.getByText("Invoices are records.")).toBeTruthy();
    const add = screen.getAllByRole("button", { name: "Add invoice" }).find((b) => b.getAttribute("data-variant") === "primary")!;
    expect(add.getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.queryByText(/of 60/)).toBeNull();
  });

  it("error: the sentence and Retry replace the rows", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { bodyRows } = setup({ error: { sentence: "The invoices didn't load because the project is offline.", onRetry, details: "PROJECT_OFFLINE" } });
    expect(screen.getByText("The invoices didn't load because the project is offline.")).toBeTruthy();
    expect(bodyRows()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("read-only: a lock and the reason in the toolbar; editing actions stay visible, disabled with that reason", async () => {
    const user = userEvent.setup();
    const reason = "Production is read-only. Switch to preview to edit.";
    const { onDelete } = setup({ readOnlyReason: reason });
    expect(document.querySelector("[data-slot=table-read-only]")?.textContent).toBe(`Read-only: ${reason}`);
    const add = screen.getByRole("button", { name: "Add invoice" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(add.getAttribute("aria-describedby")!.split(" ").pop()!)?.textContent).toBe(reason);
    expect(screen.getByRole("button", { name: "Export CSV" }).getAttribute("aria-disabled")).not.toBe("true");
    await user.click(screen.getByRole("button", { name: "More actions for invoice inv_0001" }));
    const item = await screen.findByRole("menuitem", { name: /Delete invoice/ });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent).toContain(reason);
    await user.click(item);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("read-only and empty: the empty state's action is disabled with the reason", async () => {
    setup({ rows: [], readOnlyReason: "Viewers can't add invoices." });
    const add = screen.getAllByRole("button", { name: "Add invoice" }).find((b) => b.getAttribute("data-variant") === "primary")!;
    await waitFor(() => expect(add.getAttribute("aria-disabled")).toBe("true"));
  });

  it("keeps its page when the page passes a new rows array every render, and clamps when the rows shrink", async () => {
    const user = userEvent.setup();
    const props = { label: "Invoices", columns: COLUMNS, rowId: (r: Invoice) => r.id, rowLabel: (r: Invoice) => r.id, empty: EMPTY };
    const { rerender } = render(<Table {...props} rows={[...ROWS]} />);
    await user.click(screen.getByRole("button", { name: "Next page" }));
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("51–60 of 60")).toBeTruthy();
    rerender(<Table {...props} rows={[...ROWS]} />);
    rerender(<Table {...props} rows={ROWS.map((r) => ({ ...r }))} />);
    expect(screen.getByText("51–60 of 60")).toBeTruthy();
    rerender(<Table {...props} rows={ROWS.slice(0, 30)} />);
    expect(screen.getByText("26–30 of 30")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
  });

  it("a filter goes back to the first page", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("26–50 of 60")).toBeTruthy();
    await user.type(screen.getByRole("textbox", { name: "Filter Customer" }), "a");
    expect(screen.getByText(/^1–25 of/)).toBeTruthy();
  });

  it("shows a column's type in mono after its name", () => {
    setup({ columns: [COLUMNS[0]!, COLUMNS[1]!, { ...COLUMNS[2]!, type: "number" }] });
    const header = screen.getByRole("columnheader", { name: /^Amount,\s?number$/ });
    const type = within(header).getByText("number", { exact: false });
    expect(type.className).toContain("type-mono");
    expect(within(header).getByText("Amount").compareDocumentPosition(type) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the filter row uses data cells, not column headers", () => {
    const { table } = setup();
    expect(table.querySelector("[data-slot=table-filters]")!.querySelectorAll("th")).toHaveLength(0);
    expect(within(table).getAllByRole("columnheader")).toHaveLength(4);
  });

  it("a click on a control inside a cell does not open the row", async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    const { onRowClick, bodyRows } = setup({
      columns: [
        ...COLUMNS,
        {
          id: "copy",
          header: "Copy",
          value: (r) => r.id,
          cell: (r) => (
            <button type="button" onClick={onCopy}>
              Copy {r.id}
            </button>
          ),
        },
      ],
    });
    await user.click(screen.getByRole("button", { name: "Copy inv_0001" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
    await user.click(bodyRows()[0]!.querySelector("td")!);
    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  it("a focusable row says that Enter opens it", () => {
    const { bodyRows } = setup();
    const row = bodyRows()[0]!;
    expect(row.getAttribute("aria-keyshortcuts")).toBe("Enter");
    expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe("Press Enter to open.");
  });

  it("keyboard focus on a row shows the full text of a cut-off cell, with no extra tab stop", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
    const user = userEvent.setup();
    const { bodyRows } = setup({
      rowActions: undefined,
      toolbarActions: undefined,
      columns: COLUMNS.map((c) => ({ ...c, filterable: false, sortable: false })),
    });
    const row = bodyRows()[0]!;
    expect(row.querySelector("[data-slot=truncated-text]")!.hasAttribute("tabindex")).toBe(false);
    await user.tab();
    expect(document.activeElement).toBe(row);
    // Every cut-off cell in the focused row shows its full text.
    await waitFor(() =>
      expect([...document.querySelectorAll("[data-slot=tooltip]")].map((t) => t.textContent)).toEqual(expect.arrayContaining(["inv_0001", "Acme"])),
    );
  });
});
