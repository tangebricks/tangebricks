// Story 7.4: Select and Combobox (component-specs 3). Keyboard use, focus return, Field wiring and disabled with reason.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Combobox } from "../../src/ui/combobox.tsx";
import { Field } from "../../src/ui/field.tsx";
import { Select } from "../../src/ui/select.tsx";

afterEach(cleanup);

const ENVIRONMENTS = [
  { value: "preview", label: "Preview" },
  { value: "production", label: "Production" },
  { value: "sandbox", label: "Sandbox" },
];
const TABLES = [
  { value: "invoices", label: "invoices" },
  { value: "customers", label: "customers" },
  { value: "payments", label: "payments" },
];

describe("Select", () => {
  it("opens from the keyboard, moves with the arrows, picks with Enter, and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Field label="Environment">
        <Select options={ENVIRONMENTS} placeholder="Choose an environment" onValueChange={onValueChange} />
      </Field>,
    );
    const trigger = screen.getByRole("combobox", { name: "Environment" });
    expect(trigger.textContent).toContain("Choose an environment");
    await user.tab();
    expect(document.activeElement).toBe(trigger);
    await user.keyboard("{ArrowDown}");
    const listbox = await screen.findByRole("listbox");
    expect(listbox).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("option"));
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(onValueChange).toHaveBeenCalledWith("production"));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.textContent).toContain("Production");
  });

  it("Esc closes it without a change and focus returns to the trigger", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Field label="Environment">
        <Select options={ENVIRONMENTS} defaultValue="preview" onValueChange={onValueChange} />
      </Field>,
    );
    const trigger = screen.getByRole("combobox", { name: "Environment" });
    await user.tab();
    await user.keyboard("{Enter}");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("disabled with reason: not operable, the reason is its description", () => {
    render(
      <Field label="Environment" disabledReason="Production is locked while a deploy runs.">
        <Select options={ENVIRONMENTS} defaultValue="production" />
      </Field>,
    );
    const trigger = screen.getByRole("combobox", { name: "Environment" });
    expect(trigger.hasAttribute("disabled") || trigger.getAttribute("aria-disabled") === "true" || trigger.hasAttribute("data-disabled")).toBe(true);
    const ids = trigger.getAttribute("aria-describedby")!.split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toContain("Production is locked while a deploy runs.");
  });

  it("an error from its Field marks it invalid", () => {
    render(
      <Field label="Environment" error="Choose where this deploy goes." showError>
        <Select options={ENVIRONMENTS} />
      </Field>,
    );
    expect(screen.getByRole("combobox", { name: "Environment" }).getAttribute("aria-invalid")).toBe("true");
  });
});

describe("Combobox", () => {
  it("filters as you type, moves with the arrows, picks with Enter and keeps focus in the input", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Field label="Data table">
        <Combobox options={TABLES} placeholder="Search tables" onValueChange={onValueChange} />
      </Field>,
    );
    const input = screen.getByRole("combobox", { name: "Data table" });
    await user.click(input);
    await user.keyboard("pay");
    const listbox = await screen.findByRole("listbox");
    await waitFor(() => expect(listbox.querySelectorAll("[role=option]").length).toBe(1));
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(onValueChange).toHaveBeenCalledWith("payments"));
    expect(document.activeElement).toBe(input);
    expect((input as HTMLInputElement).value).toBe("payments");
  });

  it("says when nothing matches, and Esc closes the list", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Data table">
        <Combobox options={TABLES} />
      </Field>,
    );
    const input = screen.getByRole("combobox", { name: "Data table" });
    await user.click(input);
    await user.keyboard("zzz");
    expect(await screen.findByText("Nothing matches. Check the spelling or clear the search.")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Nothing matches. Check the spelling or clear the search.")).toBeNull());
    expect(document.activeElement).toBe(input);
  });

  it("disabled with reason: the input is disabled and described by the reason", () => {
    render(
      <Field label="Data table" disabledReason="Turn on the Data brick to pick a table.">
        <Combobox options={TABLES} />
      </Field>,
    );
    const input = screen.getByRole("combobox", { name: "Data table" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    const ids = input.getAttribute("aria-describedby")!.split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toContain("Turn on the Data brick to pick a table.");
  });
});

describe("loading options", () => {
  it("Select: busy with a spinner, keeps its label and value, and does not open", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Environment">
        <Select options={ENVIRONMENTS} defaultValue="preview" loading />
      </Field>,
    );
    const trigger = screen.getByRole("combobox", { name: "Environment" });
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(trigger.querySelector("[data-slot=spinner]")).not.toBeNull();
    expect(trigger.textContent).toContain("Preview");
    await user.click(trigger);
    trigger.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Combobox: busy and read-only with a spinner, and does not open", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Data table">
        <Combobox options={TABLES} loading placeholder="Loading tables" />
      </Field>,
    );
    const input = screen.getByRole("combobox", { name: "Data table" }) as HTMLInputElement;
    expect(input.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "Loading options" }).querySelector("[data-slot=spinner]")).not.toBeNull();
    await user.click(input);
    await user.keyboard("inv{ArrowDown}");
    expect(input.value).toBe("");
    await user.click(screen.getByRole("button", { name: "Loading options" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("text and choice controls have no bare disabled prop: only a Field's disabledReason disables them (type check)", () => {
    // @ts-expect-error a disabled Select must say why, through its Field
    void (<Select options={ENVIRONMENTS} disabled />);
    // @ts-expect-error a disabled Combobox must say why, through its Field
    void (<Combobox options={TABLES} disabled />);
    expect(true).toBe(true);
  });
});
