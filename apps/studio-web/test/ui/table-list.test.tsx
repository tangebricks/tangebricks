// Story 10.7: the table list (src/ui/table-list.tsx). One listbox in groups with one tab stop; Up and Down move through
// every group (a "move"), Home and End jump to the ends, a click, Enter or Space pick; a locked row says so in words.
import { TableIcon } from "@phosphor-icons/react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TableList } from "../../src/ui/table-list.tsx";
import type { TableListGroup } from "../../src/ui/table-list.tsx";

afterEach(() => cleanup());

const GROUPS: TableListGroup[] = [
  {
    id: "tables",
    items: [
      { id: "a", name: "a", icon: TableIcon, testId: "row-a" },
      { id: "b", name: "b", icon: TableIcon, testId: "row-b", tags: [{ status: "ok", word: "Added", testId: "tag-b" }] },
    ],
  },
  { id: "ledgers", label: "System ledgers", items: [{ id: "c", name: "c", icon: TableIcon, locked: true, testId: "row-c" }] },
  { id: "empty", label: "Nothing", items: [] },
];

describe("TableList (story 10.7)", () => {
  it("groups the rows, with one tab stop on the selected row and a lock in words", () => {
    render(<TableList label="Data tables" groups={GROUPS} selectedId="b" onSelect={() => undefined} lockedLabel="Read-only" />);
    const list = screen.getByRole("listbox", { name: "Data tables" });
    expect(
      within(list)
        .getAllByRole("group")
        .map((g) => g.getAttribute("aria-label")),
    ).toEqual(["Data tables", "System ledgers"]);
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.tabIndex),
    ).toEqual([-1, 0, -1]);
    expect(screen.getByTestId("row-c").textContent).toContain("Read-only");
    expect(screen.getByTestId("tag-b").textContent).toBe("Added");
  });

  it("moves through every group with the arrow keys, Home and End, and picks with a click, Enter or Space", () => {
    const onSelect = vi.fn();
    render(<TableList label="Data tables" groups={GROUPS} selectedId="a" onSelect={onSelect} />);
    const a = screen.getByTestId("row-a");
    act(() => a.focus());
    fireEvent.keyDown(a, { key: "ArrowDown" });
    expect(onSelect).toHaveBeenLastCalledWith("b", "move");
    fireEvent.keyDown(screen.getByTestId("row-b"), { key: "ArrowDown" });
    expect(onSelect).toHaveBeenLastCalledWith("c", "move");
    expect(document.activeElement).toBe(screen.getByTestId("row-c"));
    fireEvent.keyDown(screen.getByTestId("row-c"), { key: "Home" });
    expect(document.activeElement).toBe(a);
    fireEvent.keyDown(a, { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith("c", "move");
    fireEvent.keyDown(screen.getByTestId("row-c"), { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("c", "pick");
    fireEvent.keyDown(a, { key: " " });
    expect(onSelect).toHaveBeenLastCalledWith("a", "pick");
    fireEvent.click(screen.getByTestId("row-b"));
    expect(onSelect).toHaveBeenLastCalledWith("b", "pick");
  });
});
