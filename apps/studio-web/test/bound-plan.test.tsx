import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BoundPlan } from "../src/ui/bound-plan.tsx";

// Story 8.5: the read-only bound plan (src/ui/bound-plan.tsx), reused later by the deploy plan sheet. Plain section
// headings with counts, a record that holds no list says so (never "nothing"), each migration's SQL in a keyboard
// reachable code block, a migration that can delete data says so in words, and nothing in it can be changed.

afterEach(() => cleanup());

const section = (part: string) => document.querySelector(`[data-slot="bound-plan-section"][data-part="${part}"]`) as HTMLElement;

describe("BoundPlan", () => {
  it("shows the facts, then Creates, Changes, Removes and SQL under plain headings with their counts", () => {
    render(
      <BoundPlan
        label="Plan this request is bound to"
        facts={[
          { label: "Environment", value: "Production" },
          { label: "Revision", value: "Revision 42" },
        ]}
        creates={[
          { kind: "Data table", name: "invoices" },
          { kind: "Public file", name: "evil.js", detail: "22 B" },
        ]}
        changes={[{ kind: "Workflow", name: "wf-billing" }]}
        removes={[]}
        sql={[{ name: "0002_invoices.sql", sql: "CREATE TABLE invoices (id TEXT);\nDROP TABLE legacy;", meta: "52 B", destructive: true }]}
      />,
    );
    const plan = screen.getByRole("region", { name: "Plan this request is bound to" });
    expect(
      within(plan)
        .getAllByRole("heading")
        .map((h) => h.textContent),
    ).toEqual(["Creates2", "Changes1", "Removes0", "SQL1"]);
    expect(within(plan).getByText("Production")).toBeTruthy();
    expect(section("creates").textContent).toContain("Data table");
    expect(section("creates").textContent).toContain("evil.js");
    expect(section("creates").textContent).toContain("22 B");
    expect(section("removes").textContent).toContain("Nothing.");
    // the SQL is a labelled, focusable region (a keyboard can scroll it), and destructive is said in words
    const code = within(section("sql")).getByRole("region", { name: "SQL of 0002_invoices.sql" });
    expect(code.getAttribute("tabindex")).toBe("0");
    expect(code.textContent).toContain("DROP TABLE legacy;");
    expect(section("sql").textContent).toContain("Can delete data");
    // read-only: nothing to press or tick
    expect(plan.querySelectorAll("button, input, [role=checkbox]")).toHaveLength(0);
  });

  it("a section the record does not hold says so, and a migration without its text says only its fingerprint was kept", () => {
    render(
      <BoundPlan
        label="Plan"
        creates={null}
        changes={null}
        removes={null}
        sql={[{ name: "0001_init.sql", sql: null, meta: "118 B · sha256 3f2a9c", destructive: false }]}
        notRecorded="Not recorded with this request."
      />,
    );
    for (const part of ["creates", "changes", "removes"]) expect(section(part).textContent).toContain("Not recorded with this request.");
    // no count when nothing is recorded
    expect(within(section("creates")).getByRole("heading").textContent).toBe("Creates");
    expect(section("sql").textContent).toContain("Only this migration's fingerprint was recorded, not its text.");
    expect(section("sql").textContent).toContain("118 B · sha256 3f2a9c");
    expect(section("sql").textContent).not.toContain("Can delete data");
    expect(document.querySelector('[data-slot="bound-plan-facts"]')).toBeNull();
  });

  it("an empty SQL list says nothing runs; an absent one says it was not recorded", () => {
    const { unmount } = render(<BoundPlan label="Plan" creates={[]} changes={[]} removes={[]} sql={[]} />);
    expect(section("sql").textContent).toContain("Nothing.");
    unmount();
    render(<BoundPlan label="Plan" creates={[]} changes={[]} removes={[]} sql={null} />);
    expect(section("sql").textContent).toContain("Not recorded.");
  });

  it("takes a heading level for where it sits", () => {
    render(<BoundPlan label="Plan" creates={[]} changes={[]} removes={[]} sql={[]} headingLevel={4} />);
    expect(document.querySelectorAll("h4")).toHaveLength(4);
    expect(document.querySelectorAll("h3")).toHaveLength(0);
  });
});
