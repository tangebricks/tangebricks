// Story 7.4: the expression field and the secret field (component-specs 3). Inserting an upstream field as a pill, the
// raw toggle round trip without loss, and the secret field's masked value and `sec_` handles.
import { LightningIcon, TableIcon } from "@phosphor-icons/react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpressionField, parseExpression } from "../../src/ui/expression-field.tsx";
import type { UpstreamStep } from "../../src/ui/expression-field.tsx";
import { Field } from "../../src/ui/field.tsx";
import { SecretField } from "../../src/ui/secret-field.tsx";

afterEach(cleanup);

const UPSTREAM: UpstreamStep[] = [
  {
    id: "trigger",
    label: "Webhook received",
    icon: LightningIcon,
    fields: [
      { path: "steps.trigger.body.email", label: "email" },
      { path: "steps.trigger.body.amount", label: "amount" },
    ],
  },
  { id: "lookup", label: "Find customer", icon: TableIcon, fields: [{ path: "steps.lookup.row.name", label: "name" }] },
];

describe("parseExpression", () => {
  it("splits text and tokens, and joining them gives the input back exactly", () => {
    const input = "Hi {{ steps.lookup.row.name }}, you owe {{steps.trigger.body.amount}}{{x}} {not a token} {{";
    const segments = parseExpression(input);
    expect(segments.filter((s) => s.kind === "pill").map((s) => (s.kind === "pill" ? s.path : ""))).toEqual([
      "steps.lookup.row.name",
      "steps.trigger.body.amount",
      "x",
    ]);
    expect(segments.map((s) => (s.kind === "text" ? s.text : s.raw)).join("")).toBe(input);
  });
});

describe("ExpressionField", () => {
  const editor = () => screen.getByRole("textbox", { name: "Send to" });

  it("shows tokens as pills with the field name, not the raw text", () => {
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} defaultValue="To {{steps.trigger.body.email}}" />
      </Field>,
    );
    const pills = editor().querySelectorAll("[data-slot=expression-pill]");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toBe("email");
    expect(editor().textContent).not.toContain("{{");
    expect(editor().getAttribute("contenteditable")).toBe("true");
  });

  it("inserts an upstream field from the picker, a tree the arrow keys walk (WAI-ARIA tree), as a pill", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} onValueChange={onValueChange} />
      </Field>,
    );
    const picker = screen.getByRole("button", { name: "Data from earlier steps" });
    picker.focus();
    await user.keyboard("{Enter}");
    const tree = await screen.findByRole("tree", { name: "Upstream fields" });
    const webhook = within(tree).getByRole("treeitem", { name: "Webhook received" });
    await waitFor(() => expect(document.activeElement).toBe(webhook));
    // The first step starts open, the others closed; one tab stop.
    expect(webhook.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(tree)
        .getAllByRole("treeitem")
        .map((t) => t.getAttribute("tabindex")),
    ).toEqual(["0", "-1", "-1", "-1"]);

    // Left closes an open step, Right opens it, Right again moves to its first field, Left goes back to the step.
    await user.keyboard("{ArrowLeft}");
    expect(webhook.getAttribute("aria-expanded")).toBe("false");
    expect(within(tree).queryByRole("treeitem", { name: "email" })).toBeNull();
    await user.keyboard("{ArrowRight}");
    expect(webhook.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(within(tree).getByRole("treeitem", { name: "email" }));
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(webhook);

    // Down walks the visible rows; Right opens the closed step and moves in; Enter inserts the field.
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    const lookup = within(tree).getByRole("treeitem", { name: "Find customer" });
    expect(document.activeElement).toBe(lookup);
    expect(lookup.getAttribute("aria-expanded")).toBe("false");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    const name = within(tree).getByRole("treeitem", { name: "name" });
    expect(document.activeElement).toBe(name);
    expect(name.getAttribute("aria-level")).toBe("2");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith("{{steps.lookup.row.name}}"));
    const pill = editor().querySelector("[data-slot=expression-pill]")!;
    expect(pill.textContent).toBe("name");
    await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(picker));
  });

  it("takes typing from the keyboard in the pill editor", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} onValueChange={onValueChange} />
      </Field>,
    );
    await user.click(editor());
    await user.keyboard("Hi there");
    expect(onValueChange).toHaveBeenLastCalledWith("Hi there");
    // Enter does not add a line: the expression is one line.
    await user.keyboard("{Enter}");
    expect(onValueChange).toHaveBeenLastCalledWith("Hi there");
  });

  it("a click on the label focuses the pill editor", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} />
      </Field>,
    );
    await user.click(screen.getByText("Send to"));
    expect(document.activeElement).toBe(editor());
    expect(editor().getAttribute("aria-labelledby")).toBe(screen.getByText("Send to").id);
  });

  it("paste replaces the selection, text or pill, with plain text", () => {
    const onValueChange = vi.fn();
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} defaultValue="Hello world {{steps.trigger.body.email}} end" onValueChange={onValueChange} />
      </Field>,
    );
    const paste = (text: string) => fireEvent.paste(editor(), { clipboardData: { getData: () => text } });
    const select = (setUp: (range: Range) => void) => {
      const range = document.createRange();
      setUp(range);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    };

    // A text selection: "world".
    const first = editor().firstChild as Text;
    select((range) => {
      range.setStart(first, 6);
      range.setEnd(first, 11);
    });
    paste("there");
    expect(onValueChange).toHaveBeenLastCalledWith("Hello there {{steps.trigger.body.email}} end");

    // A selection of the pill: the whole token goes.
    const pill = editor().querySelector("[data-slot=expression-pill]")!;
    select((range) => range.selectNode(pill));
    paste("you");
    expect(onValueChange).toHaveBeenLastCalledWith("Hello there you end");
  });

  it("raw view: each describedby id once, from the Field", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Send to" helper="An email address." error="Use an email field." showError>
        <ExpressionField upstream={UPSTREAM} defaultRaw defaultValue="x" />
      </Field>,
    );
    const raw = screen.getByRole("textbox", { name: "Send to" });
    const ids = raw.getAttribute("aria-describedby")!.split(" ");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(2);
    expect(raw.getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Show as pills" }));
    expect(editor().getAttribute("aria-describedby")!.split(" ")).toEqual(ids);
  });

  it("loading upstream fields: the picker is busy and does not open", async () => {
    const user = userEvent.setup();
    render(
      <Field label="Send to">
        <ExpressionField upstream={[]} loading />
      </Field>,
    );
    const picker = screen.getByRole("button", { name: "Data from earlier steps" });
    expect(picker.getAttribute("aria-busy")).toBe("true");
    expect(picker.querySelector("[data-slot=spinner]")).not.toBeNull();
    await user.click(picker);
    picker.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("the raw toggle shows the {{…}} text, takes edits, and goes back to pills without losing a character", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const original = "Invoice for {{ steps.lookup.row.name }} ({{steps.trigger.body.amount}})";
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} defaultValue={original} onValueChange={onValueChange} />
      </Field>,
    );
    expect(editor().querySelectorAll("[data-slot=expression-pill]")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Edit as text" }));
    const raw = screen.getByRole("textbox", { name: "Send to" }) as HTMLInputElement;
    expect(raw.tagName).toBe("INPUT");
    expect(raw.value).toBe(original);

    await user.click(screen.getByRole("button", { name: "Show as pills" }));
    expect(editor().getAttribute("role")).toBe("textbox");
    expect([...editor().querySelectorAll<HTMLElement>("[data-slot=expression-pill]")].map((p) => p.textContent)).toEqual(["name", "amount"]);
    expect(onValueChange).not.toHaveBeenCalled();

    // Back to raw: still exactly the original, spacing inside the braces included.
    await user.click(screen.getByRole("button", { name: "Edit as text" }));
    const again = screen.getByRole("textbox", { name: "Send to" }) as HTMLInputElement;
    expect(again.value).toBe(original);

    // An edit in the raw view becomes a pill.
    await user.click(again);
    await user.keyboard("{End} to {{{{steps.trigger.body.email}}");
    expect(onValueChange).toHaveBeenLastCalledWith(`${original} to {{steps.trigger.body.email}}`);
    await user.click(screen.getByRole("button", { name: "Show as pills" }));
    expect([...editor().querySelectorAll<HTMLElement>("[data-slot=expression-pill]")].map((p) => p.textContent)).toEqual(["name", "amount", "email"]);
  });

  it("typing in the pill editor keeps the pills' text in the value", () => {
    const onValueChange = vi.fn();
    render(
      <Field label="Send to">
        <ExpressionField upstream={UPSTREAM} defaultValue="{{steps.trigger.body.email}}" onValueChange={onValueChange} />
      </Field>,
    );
    const el = editor();
    el.append(document.createTextNode(" and more"));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onValueChange).toHaveBeenLastCalledWith("{{steps.trigger.body.email}} and more");
  });

  it("disabled with reason: not editable, the picker says why", () => {
    render(
      <Field label="Send to" disabledReason="Connect an email provider to edit this.">
        <ExpressionField upstream={UPSTREAM} defaultValue="{{steps.trigger.body.email}}" />
      </Field>,
    );
    expect(editor().getAttribute("contenteditable")).toBe("false");
    expect(editor().getAttribute("aria-disabled")).toBe("true");
    const picker = screen.getByRole("button", { name: "Data from earlier steps" });
    expect(picker.getAttribute("aria-disabled")).toBe("true");
    const ids = (picker.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toContain("Connect an email provider to edit this.");
    // The raw toggle is off too, with the same reason.
    const toggle = screen.getByRole("button", { name: "Edit as text" });
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    const toggleIds = (toggle.getAttribute("aria-describedby") ?? "").split(" ");
    expect(toggleIds.map((id) => document.getElementById(id)?.textContent)).toContain("Connect an email provider to edit this.");
  });
});

describe("SecretField", () => {
  it("lists only sec_ handles and picks one", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<SecretField label="Stripe key" handles={["sec_stripe_live", "sec_sendgrid", "api_key_legacy"]} onValueChange={onValueChange} />);
    expect(screen.getByRole("radio", { name: "Use a saved secret" }).getAttribute("aria-checked")).toBe("true");
    const select = screen.getByRole("combobox", { name: "Saved secret" });
    select.focus();
    await user.keyboard("{Enter}");
    const listbox = await screen.findByRole("listbox");
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["sec_stripe_live", "sec_sendgrid"]);
    await user.click(within(listbox).getByRole("option", { name: "sec_sendgrid" }));
    await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith({ kind: "saved", handle: "sec_sendgrid" }));
  });

  it("adds a new value in a masked input", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<SecretField label="Stripe key" handles={["sec_stripe_live"]} onValueChange={onValueChange} />);
    await user.click(screen.getByRole("radio", { name: "Add new" }));
    const input = screen.getByLabelText("Secret value") as HTMLInputElement;
    expect(input.type).toBe("password");
    await user.type(input, "abc");
    expect(onValueChange).toHaveBeenLastCalledWith({ kind: "new", value: "abc" });
  });

  it("is keyboard operable: arrows choose the kind, Tab reaches the control, the select opens with Enter", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<SecretField label="Stripe key" handles={["sec_stripe_live", "sec_sendgrid"]} onValueChange={onValueChange} />);
    const saved = screen.getByRole("radio", { name: "Use a saved secret" });
    saved.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Add new" }).getAttribute("aria-checked")).toBe("true");
    expect(onValueChange).toHaveBeenLastCalledWith({ kind: "new", value: "" });
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText("Secret value"));
    await user.keyboard("k1");
    expect(onValueChange).toHaveBeenLastCalledWith({ kind: "new", value: "k1" });
    await user.tab({ shift: true });
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("radio", { name: "Use a saved secret" }).getAttribute("aria-checked")).toBe("true");
    await user.tab();
    const select = screen.getByRole("combobox", { name: "Saved secret" });
    expect(document.activeElement).toBe(select);
    await user.keyboard("{Enter}");
    const listbox = await screen.findByRole("listbox");
    await user.click(within(listbox).getByRole("option", { name: "sec_stripe_live" }));
    await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith({ kind: "saved", handle: "sec_stripe_live" }));
  });

  it("disabled with reason: says why once, and the choice and the control below are off and described by it", async () => {
    const user = userEvent.setup();
    render(<SecretField label="Stripe key" handles={["sec_stripe_live"]} disabledReason="Only owners can change secrets." />);
    expect(screen.getAllByText("Only owners can change secrets.")).toHaveLength(1);
    const describedBy = (el: Element) => (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
    const select = screen.getByRole("combobox", { name: "Saved secret" });
    expect(select.hasAttribute("disabled") || select.getAttribute("aria-disabled") === "true" || select.hasAttribute("data-disabled")).toBe(true);
    expect(describedBy(select)).toContain("Only owners can change secrets.");
    for (const radio of screen.getAllByRole("radio")) expect(describedBy(radio)).toContain("Only owners can change secrets.");
    select.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("shows its error at once with showError, marking the control invalid", () => {
    render(<SecretField label="Stripe key" handles={["sec_stripe_live"]} error="Choose a saved secret or add a new one." showError />);
    expect(screen.getByText("Choose a saved secret or add a new one.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Saved secret" }).getAttribute("aria-invalid")).toBe("true");
  });

  it("loading saved secrets: the select is busy and does not open", async () => {
    const user = userEvent.setup();
    render(<SecretField label="Stripe key" handles={[]} loading />);
    expect(screen.queryByText("No saved secrets yet. Add one below.")).toBeNull();
    const select = screen.getByRole("combobox", { name: "Saved secret" });
    expect(select.getAttribute("aria-busy")).toBe("true");
    select.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("with no saved secrets, starts on Add new and says why the saved option is off", () => {
    render(<SecretField label="SendGrid key" handles={["api_key_legacy"]} />);
    const saved = screen.getByRole("radio", { name: "Use a saved secret" });
    expect(saved.hasAttribute("disabled") || saved.getAttribute("aria-disabled") === "true").toBe(true);
    expect(screen.getByText("No saved secrets yet. Add one below.")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Add new" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Secret value") as HTMLInputElement).type).toBe("password");
  });
});
