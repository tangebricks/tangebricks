// Story 7.4: Field, Input and Textarea (component-specs 3). The label wiring, error timing (after blur or submit, never
// per keystroke), aria-invalid and described-by, and disabled with its reason.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "../../src/ui/button.tsx";
import { Field } from "../../src/ui/field.tsx";
import { Input } from "../../src/ui/input.tsx";
import { Textarea } from "../../src/ui/textarea.tsx";

afterEach(cleanup);

function NameForm() {
  const [name, setName] = useState("");
  const error = name === "" ? "Give the table a name, such as invoices." : /^[a-z_]+$/.test(name) ? null : "Use lowercase letters and underscores only.";
  return (
    <form noValidate onSubmit={(event) => event.preventDefault()}>
      <Field label="Table name" helper="Lowercase letters and underscores." error={error}>
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Button type="submit">Save table</Button>
      <button type="reset">Reset</button>
    </form>
  );
}

const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent)
    .join(" | ");

describe("Field with Input", () => {
  it("labels the control and describes it with the helper", () => {
    render(<NameForm />);
    const input = screen.getByRole("textbox", { name: "Table name" });
    expect(describedText(input)).toBe("Lowercase letters and underscores.");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.className).toContain("h-control-height");
    expect(input.className).toContain("elev-sunk");
  });

  it("shows the error after blur, not while typing, then follows the value", async () => {
    const user = userEvent.setup();
    render(<NameForm />);
    const input = screen.getByRole("textbox", { name: "Table name" });
    await user.click(input);
    await user.keyboard("Invoices");
    // Typing an invalid value shows nothing yet.
    expect(screen.queryByText("Use lowercase letters and underscores only.")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();

    await user.tab(); // blur
    const error = await screen.findByText("Use lowercase letters and underscores only.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(describedText(input)).toContain("Use lowercase letters and underscores only.");
    expect(error.closest("p")!.className).toContain("text-status-danger");

    // Once shown, it follows the value as it is fixed.
    await user.click(input);
    await user.clear(input);
    await user.keyboard("invoices");
    expect(screen.queryByText("Use lowercase letters and underscores only.")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("shows the error on submit without a blur, and a reset hides it again", async () => {
    const user = userEvent.setup();
    render(<NameForm />);
    const input = screen.getByRole("textbox", { name: "Table name" });
    expect(screen.queryByText("Give the table a name, such as invoices.")).toBeNull();
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByText("Give the table a name, such as invoices.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.queryByText("Give the table a name, such as invoices.")).toBeNull();
  });

  it("disabled with reason: the control is disabled and the reason is its description", () => {
    render(
      <Field label="Project id" disabledReason="Set when the project was created; it can't change.">
        <Input defaultValue="prj_8f3a2c" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Project id" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(describedText(input)).toBe("Set when the project was created; it can't change.");
    expect(screen.getByText("Set when the project was created; it can't change.")).toBeTruthy();
  });

  it("a long value stays on one line: an input never wraps", () => {
    render(
      <Field label="Callback URL">
        <Input defaultValue="https://billing.example.com/api/v2/webhooks/invoices/received?source=stripe&retry=true" />
      </Field>,
    );
    expect(screen.getByRole("textbox", { name: "Callback URL" }).tagName).toBe("INPUT");
  });
});

describe("Textarea", () => {
  it("takes the label, error and reason from its Field", () => {
    render(
      <>
        <Field label="SQL filter" error="Close the quote after 'paid'." showError>
          <Textarea defaultValue="status = 'paid" />
        </Field>
        <Field label="Notes" disabledReason="Only owners can edit notes.">
          <Textarea />
        </Field>
      </>,
    );
    const sql = screen.getByRole("textbox", { name: "SQL filter" });
    expect(sql.tagName).toBe("TEXTAREA");
    expect(sql.getAttribute("aria-invalid")).toBe("true");
    expect(describedText(sql)).toBe("Close the quote after 'paid'.");
    const notes = screen.getByRole("textbox", { name: "Notes" }) as HTMLTextAreaElement;
    expect(notes.disabled).toBe(true);
    expect(describedText(notes)).toBe("Only owners can edit notes.");
  });

  it("takes typed text, including new lines", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Description">
        <Textarea />
      </Field>,
    );
    const area = screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;
    await user.click(area);
    await user.keyboard("One{Enter}Two");
    expect(area.value).toBe("One\nTwo");
  });
});

describe("disabled needs a reason", () => {
  it("Input and Textarea have no bare disabled prop: only a Field's disabledReason disables them (type check)", () => {
    // @ts-expect-error a disabled Input must say why, through its Field
    void (<Input disabled />);
    // @ts-expect-error a disabled Textarea must say why, through its Field
    void (<Textarea disabled />);
    render(
      <Field label="Project id" disabledReason="Set when the project was created.">
        <Input />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Project id" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Set when the project was created.");
  });
});
