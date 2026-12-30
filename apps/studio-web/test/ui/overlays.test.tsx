// Story 7.6: the overlays. Each one moves focus inside, keeps Tab inside, closes on Esc and gives focus back; the
// inspector asks before throwing away edits and remembers a clamped width; no dialog opens on a sheet; a data-loss
// confirm waits for the typed name; toasts offer Undo, last 5s and pause on hover; the Inbox pop-up shows at most 3;
// the command palette works from the keyboard; diff rows group, select all and expand long values.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Button } from "../../src/ui/button.tsx";
import { CodeBlock, diffLines } from "../../src/ui/code-block.tsx";
import { CommandPalette } from "../../src/ui/command-palette.tsx";
import type { PaletteGroup, PaletteItem } from "../../src/ui/command-palette.tsx";
import { ConfirmDialog, Dialog, typedNameReason } from "../../src/ui/dialog.tsx";
import { DiffList } from "../../src/ui/diff-row.tsx";
import type { DiffChange } from "../../src/ui/diff-row.tsx";
import { InboxPopups } from "../../src/ui/inbox-popup.tsx";
import type { InboxArrival } from "../../src/ui/inbox-popup.tsx";
import { INSPECTOR_DEFAULT, INSPECTOR_MAX, INSPECTOR_MIN, Inspector, inspectorWidthKey, parseInspectorWidth } from "../../src/ui/inspector.tsx";
import type { InspectorHandle } from "../../src/ui/inspector.tsx";
import { DIALOG_ON_SHEET_ERROR } from "../../src/ui/lib/layers.ts";
import { DIALOG_MOTION, ENTER_MOTION, SCRIM_MOTION, SHEET_MOTION } from "../../src/ui/lib/utils.ts";
import { Popover } from "../../src/ui/popover.tsx";
import { Select } from "../../src/ui/select.tsx";
import { Sheet } from "../../src/ui/sheet.tsx";
import type { SheetConfirm } from "../../src/ui/sheet.tsx";
import { TOAST_DURATION, TOAST_MOTION, Toaster, dismissToast, toast } from "../../src/ui/toast.tsx";

beforeAll(() => {
  // jsdom has no layout observers or scrolling; cmdk expects them.
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  Element.prototype.scrollIntoView = function scrollIntoView() {};
  // Sonner captures the pointer on a toast (for swiping); jsdom has no pointer capture.
  Element.prototype.setPointerCapture = function setPointerCapture() {};
  Element.prototype.releasePointerCapture = function releasePointerCapture() {};
  Element.prototype.hasPointerCapture = () => false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Whether focus is held by `layer`: on an element inside it. */
function held(layer: Element, el: Element): boolean {
  return layer.contains(el);
}

/** Base UI's focus guards: the invisible spans around a modal layer that send Tab back to its other end. */
function isFocusGuard(el: Element | null): boolean {
  return el?.hasAttribute("data-base-ui-focus-guard") ?? false;
}

/**
 * Presses Tab `count` times and returns the focused element after each press. When a press lands on one of Base UI's
 * focus guards, the guard moves focus to the layer's other end on the next animation frame; this waits for that move
 * (as a person's next key press would) and returns where focus ended up, never the guard itself. Pressing again before
 * the frame would Tab on from the guard, a race a fast run loses and a slow one wins.
 */
async function tabs(user: ReturnType<typeof userEvent.setup>, count: number, shift = false) {
  const seen: Element[] = [];
  for (let i = 0; i < count; i++) {
    await user.keyboard(shift ? "{Shift>}{Tab}{/Shift}" : "{Tab}");
    await waitFor(() => expect(isFocusGuard(document.activeElement)).toBe(false));
    seen.push(document.activeElement!);
  }
  return seen;
}

describe("Dialog", () => {
  it("moves focus inside, keeps Tab inside, closes on Esc and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(
      <>
        <Button>Before</Button>
        <Dialog
          trigger={<Button>Rename table</Button>}
          title="Rename the invoices table"
          footer={
            <>
              <Button variant="secondary">Cancel</Button>
              <Button variant="primary">Rename</Button>
            </>
          }
        />
        <Button>After</Button>
      </>,
    );
    const trigger = screen.getByRole("button", { name: "Rename table" });
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Rename the invoices table" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (const el of await tabs(user, 5)) expect(held(dialog, el)).toBe(true);
    for (const el of await tabs(user, 3, true)) expect(held(dialog, el)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("a destructive confirm names the object and the consequence; a data-loss confirm waits for the typed name, with the reason", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        trigger={<Button>Delete table</Button>}
        title="Delete the invoices table?"
        consequence="Its 1,284 records are deleted. This can't be undone."
        confirmLabel="Delete table"
        tone="danger"
        objectName="invoices"
        typeToConfirm
        onConfirm={onConfirm}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Delete table" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the invoices table?" });
    expect(dialog.textContent).toContain("Its 1,284 records are deleted. This can't be undone.");
    const field = within(dialog).getByRole("textbox", { name: "Type invoices to confirm" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    const confirm = within(dialog).getByRole("button", { name: "Delete table" });
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.textContent).toBe("Type invoices to confirm.");

    await user.type(field, "invoice");
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.textContent).toBe("That doesn't match. Type invoices exactly to confirm.");
    await user.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();

    await user.type(field, "s");
    expect(confirm.getAttribute("aria-disabled")).not.toBe("true");
    expect(confirm.dataset.variant).toBe("danger");
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("explains a mismatched name", () => {
    expect(typedNameReason("invoices", "")).toBe("Type invoices to confirm.");
    expect(typedNameReason("invoices", "Invoices")).toBe("That doesn't match. Type invoices exactly to confirm.");
    expect(typedNameReason("invoices", "invoices")).toBeUndefined();
  });
});

describe("Sheet", () => {
  function DeploySheet({ onRemove }: { onRemove?: () => void }) {
    const [confirm, setConfirm] = useState<SheetConfirm | null>(null);
    return (
      <Sheet
        trigger={<Button>Review the deploy plan</Button>}
        title="Deploy to production"
        confirm={confirm}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() =>
                setConfirm({
                  title: "Remove the refunds brick from this deploy?",
                  consequence: "Its 3 changes stay in preview.",
                  confirmLabel: "Remove brick",
                  tone: "danger",
                  objectName: "refunds",
                  onConfirm: () => {
                    onRemove?.();
                    setConfirm(null);
                  },
                  onCancel: () => setConfirm(null),
                })
              }
            >
              Remove a brick
            </Button>
            <Button variant="primary">Deploy rev_0042</Button>
          </>
        }
      >
        <p>Three changes go out.</p>
        <Dialog defaultOpen title="Are you sure?" />
      </Sheet>
    );
  }

  it("traps focus, Esc closes it and focus returns; a dialog inside it is refused with a dev error", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(<DeploySheet />);
    const trigger = screen.getByRole("button", { name: "Review the deploy plan" });
    await user.click(trigger);
    const sheet = await screen.findByRole("dialog", { name: "Deploy to production" });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    for (const el of await tabs(user, 6)) expect(held(sheet, el)).toBe(true);
    // The nested dialog never opened.
    expect(screen.queryByRole("dialog", { name: "Are you sure?" })).toBeNull();
    expect(error).toHaveBeenCalledWith(DIALOG_ON_SHEET_ERROR);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    error.mockRestore();
  });

  it("refuses a dialog opened elsewhere while a sheet is open", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    function Page() {
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <>
          <Sheet defaultOpen title="Import an API">
            <Button onClick={() => setDialogOpen(true)}>Ask from outside</Button>
          </Sheet>
          <Dialog open={dialogOpen} onOpenChange={setDialogOpen} title="Leave the import?" />
          <p data-testid="dialog-state">{dialogOpen ? "open" : "closed"}</p>
        </>
      );
    }
    render(<Page />);
    await user.click(await screen.findByRole("button", { name: "Ask from outside" }));
    await waitFor(() => expect(screen.getByTestId("dialog-state").textContent).toBe("closed"));
    expect(screen.queryByRole("dialog", { name: "Leave the import?" })).toBeNull();
    expect(error).toHaveBeenCalledWith(DIALOG_ON_SHEET_ERROR);
    error.mockRestore();
  });

  it("offers an inline confirm step instead: focus moves into it, Esc cancels it (not the sheet) and focus goes back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    const onRemove = vi.fn();
    render(<DeploySheet onRemove={onRemove} />);
    await user.click(screen.getByRole("button", { name: "Review the deploy plan" }));
    const sheet = await screen.findByRole("dialog", { name: "Deploy to production" });
    const remove = within(sheet).getByRole("button", { name: "Remove a brick" });
    await user.click(remove);
    const step = await within(sheet).findByRole("group", { name: "Remove the refunds brick from this deploy?" });
    expect(step.textContent).toContain("Its 3 changes stay in preview.");
    await waitFor(() => expect(step.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(within(sheet).queryByRole("group", { name: /Remove the refunds brick/ })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Deploy to production" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(remove));

    await user.click(remove);
    const again = await within(sheet).findByRole("group", { name: /Remove the refunds brick/ });
    await user.click(within(again).getByRole("button", { name: "Remove brick" }));
    expect(onRemove).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe("Confirm requests", () => {
  it("a new confirm request starts with an empty typed-name field", async () => {
    const user = userEvent.setup();
    const request = (name: string): SheetConfirm => ({
      title: `Delete the ${name} table?`,
      consequence: "Its records are deleted.",
      confirmLabel: "Delete table",
      tone: "danger",
      objectName: name,
      typeToConfirm: true,
      onConfirm: () => undefined,
      onCancel: () => undefined,
    });
    function Page() {
      const [confirm, setConfirm] = useState<SheetConfirm>(request("invoices"));
      return (
        <Sheet defaultOpen title="Clean up tables" confirm={confirm}>
          <Button onClick={() => setConfirm(request("refunds"))}>Ask about refunds</Button>
        </Sheet>
      );
    }
    render(<Page />);
    const first = await screen.findByRole("textbox", { name: "Type invoices to confirm" });
    await user.type(first, "invo");
    await user.click(screen.getByRole("button", { name: "Ask about refunds" }));
    const second = await screen.findByRole("textbox", { name: "Type refunds to confirm" });
    expect((second as HTMLInputElement).value).toBe("");
  });
});

describe("Inspector", () => {
  function Stage({ initialEdits = 0, onClose, onDiscard }: { initialEdits?: number; onClose?: () => void; onDiscard?: () => void }) {
    const [open, setOpen] = useState(false);
    const [edits, setEdits] = useState(initialEdits);
    const item = useRef<HTMLButtonElement>(null);
    return (
      <>
        <Button ref={item} onClick={() => setOpen(true)}>
          Parse the invoice
        </Button>
        {open ? (
          <Inspector
            type="Step"
            name="Parse the invoice"
            status={{ status: "ok", word: "Last run ok" }}
            tabs={{
              items: [
                { value: "settings", label: "Settings" },
                { value: "test", label: "Test" },
              ],
              value: "settings",
              onValueChange: () => undefined,
            }}
            unsavedCount={edits}
            onSave={() => setEdits(0)}
            onClose={() => {
              onClose?.();
              setOpen(false);
            }}
            onDiscard={() => {
              onDiscard?.();
              setEdits(0);
            }}
            returnFocusRef={item}
          >
            <Button onClick={() => setEdits((n) => n + 1)}>Edit a field</Button>
          </Inspector>
        ) : null}
      </>
    );
  }

  it("moves focus inside, keeps Tab inside, and Esc returns focus to the selected item", async () => {
    const user = userEvent.setup();
    render(<Stage />);
    const item = screen.getByRole("button", { name: "Parse the invoice" });
    await user.click(item);
    const panel = await screen.findByRole("complementary", { name: "Parse the invoice" });
    await waitFor(() => expect(document.activeElement).toBe(panel));
    expect(panel.textContent).toContain("Step");
    expect(panel.textContent).toContain("Last run ok");
    for (const el of await tabs(user, 6)) expect(panel.contains(el)).toBe(true);
    for (const el of await tabs(user, 4, true)) expect(panel.contains(el)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(item));
  });

  it("story 14.28: Esc with a popup of the panel open closes only the popup, also while focus is still on its button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Inspector type="Step" name="Parse the invoice" unsavedCount={1} onSave={() => undefined} onClose={onClose}>
        <Popover title="Fields" trigger={<Button>Open fields</Button>}>
          <p>status</p>
        </Popover>
        <Select aria-label="Operator" options={[{ value: "eq", label: "is" }]} value="eq" onValueChange={() => undefined} />
      </Inspector>,
    );
    for (const [button, popup] of [
      [screen.getByRole("button", { name: "Open fields" }), "dialog"],
      [screen.getByRole("combobox", { name: "Operator" }), "listbox"],
    ] as const) {
      await user.click(button);
      await screen.findByRole(popup);
      // Focus as it is before the popup takes it.
      act(() => button.focus());
      expect(button.getAttribute("aria-expanded")).toBe("true");
      fireEvent.keyDown(button, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole(popup)).toBeNull());
      expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    }
    // Nothing is open any more: Esc is the inspector's again.
    act(() => screen.getByRole("button", { name: "Open fields" }).focus());
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard changes?" });
    // The question takes focus a frame after it shows, too: an Esc before that answers it (keeps the edits).
    const panel = document.querySelector<HTMLElement>("[data-slot=inspector]")!;
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("story 14.28: Esc with only a tooltip showing on a popup's button still closes the inspector", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Inspector type="Step" name="Parse the invoice" onClose={onClose}>
        <Popover
          title="Fields"
          trigger={
            <Button disabled disabledReason="You can only view this project">
              Open fields
            </Button>
          }
        >
          <p>status</p>
        </Popover>
      </Inspector>,
    );
    const button = screen.getByRole("button", { name: "Open fields" });
    await user.hover(button);
    await waitFor(() => expect(button.hasAttribute("data-popup-open")).toBe(true));
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(document.querySelector("[data-slot=inspector]")!, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("with focusOnOpen false, opening leaves focus where it is (story 9.3: the canvas keeps arrow keys on its steps)", async () => {
    function Quiet() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button onClick={() => setOpen(true)}>Open quietly</Button>
          {open ? (
            <Inspector type="Step" name="Quiet step" focusOnOpen={false} onClose={() => setOpen(false)}>
              <p>Body</p>
            </Inspector>
          ) : null}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Quiet />);
    const opener = screen.getByRole("button", { name: "Open quietly" });
    await user.click(opener);
    await screen.findByRole("complementary", { name: "Quiet step" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(opener);
  });

  it("with 2 unsaved fields, Esc or close asks Discard changes?; Cancel keeps the edits, Discard throws them away", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onDiscard = vi.fn();
    render(<Stage onClose={onClose} onDiscard={onDiscard} />);
    await user.click(screen.getByRole("button", { name: "Parse the invoice" }));
    const panel = await screen.findByRole("complementary", { name: "Parse the invoice" });
    const edit = within(panel).getByRole("button", { name: "Edit a field" });
    await user.click(edit);
    await user.click(edit);
    expect(within(panel).getByRole("status").textContent).toBe("2 unsaved fields");
    expect(within(panel).getByRole("button", { name: "Save" })).toBeTruthy();

    edit.focus();
    await user.keyboard("{Escape}");
    const ask = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(ask.textContent).toContain("2 unsaved fields on Parse the invoice will be lost.");
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(within(panel).getByRole("status").textContent).toBe("2 unsaved fields");

    await user.click(within(panel).getByRole("button", { name: "Close the inspector" }));
    const again = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(again).getByRole("button", { name: "Discard changes" }));
    expect(onDiscard).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Parse the invoice" })));
  });

  it("closes at once without unsaved edits", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Stage onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "Parse the invoice" }));
    const panel = await screen.findByRole("complementary");
    await user.click(within(panel).getByRole("button", { name: "Close the inspector" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the body as the active tab's panel", async () => {
    const user = userEvent.setup();
    render(<Stage />);
    await user.click(screen.getByRole("button", { name: "Parse the invoice" }));
    const panel = await screen.findByRole("complementary");
    const tab = within(panel).getByRole("tab", { name: "Settings" });
    const tabpanel = within(panel).getByRole("tabpanel");
    expect(tab.getAttribute("aria-controls")).toBe(tabpanel.id);
    expect(tabpanel.contains(within(panel).getByRole("button", { name: "Edit a field" }))).toBe(true);
  });

  it("after Save removes the footer, focus stays in the panel, so Esc still closes it", async () => {
    const user = userEvent.setup();
    render(<Stage initialEdits={2} />);
    const item = screen.getByRole("button", { name: "Parse the invoice" });
    await user.click(item);
    const panel = await screen.findByRole("complementary");
    await user.click(within(panel).getByRole("button", { name: "Save" }));
    expect(within(panel).queryByRole("button", { name: "Save" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(panel));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(item));
  });

  it("guards a change of selection: with unsaved edits it asks first, and Keep editing keeps the selection", async () => {
    const user = userEvent.setup();
    function Picker() {
      const [selected, setSelected] = useState<string | null>(null);
      const [edits, setEdits] = useState(0);
      const handle = useRef<InspectorHandle>(null);
      const choose = (name: string) => {
        const show = () => {
          setSelected(name);
          setEdits(0);
        };
        if (handle.current) handle.current.requestLeave(show);
        else show();
      };
      return (
        <>
          <Button onClick={() => choose("Parse the invoice")}>Pick parse</Button>
          <Button onClick={() => choose("Send the receipt")}>Pick receipt</Button>
          {selected ? (
            <Inspector key={selected} handleRef={handle} type="Step" name={selected} unsavedCount={edits} onClose={() => setSelected(null)}>
              <Button onClick={() => setEdits((n) => n + 1)}>Edit a field</Button>
            </Inspector>
          ) : null}
        </>
      );
    }
    render(<Picker />);
    await user.click(screen.getByRole("button", { name: "Pick parse" }));
    // Without edits, switching is immediate.
    await user.click(screen.getByRole("button", { name: "Pick receipt" }));
    expect(screen.getByRole("complementary", { name: "Send the receipt" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Edit a field" }));
    await user.click(screen.getByRole("button", { name: "Pick parse" }));
    const ask = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("complementary", { name: "Send the receipt" }).textContent).toContain("1 unsaved field");

    await user.click(screen.getByRole("button", { name: "Pick parse" }));
    const again = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(again).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Parse the invoice" })).toBeTruthy());
    expect(screen.queryByRole("complementary", { name: "Send the receipt" })).toBeNull();
  });

  it("keeps the width clamped to 320-560px, under a namespaced key, and falls back to 384px", () => {
    expect([INSPECTOR_MIN, INSPECTOR_MAX, INSPECTOR_DEFAULT]).toEqual([320, 560, 384]);
    expect(inspectorWidthKey("gallery")).toBe("tangebricks.studio.inspector-width.gallery");
    expect(parseInspectorWidth("500")).toBe(500);
    expect(parseInspectorWidth("900")).toBe(560);
    expect(parseInspectorWidth("100")).toBe(320);
    for (const bad of [null, "", "wide", "NaN", "Infinity", "{}"]) expect(parseInspectorWidth(bad)).toBe(384);
  });
});

describe("Toast", () => {
  it("a reversible action shows Undo; Undo calls the callback and closes the toast", async () => {
    const user = userEvent.setup();
    const undo = vi.fn();
    render(<Toaster />);
    act(() => {
      toast("Step deleted", { undo });
    });
    const message = await screen.findByText("Step deleted");
    // Toasts never take focus.
    expect(document.activeElement).toBe(document.body);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(undo).toHaveBeenCalledOnce();
    await waitFor(() => expect(message.isConnected).toBe(false));
  });

  it("story 8.9: a toast's own control renders live in place of Undo, and its dismiss closes the toast", async () => {
    const user = userEvent.setup();
    render(<Toaster />);
    act(() => {
      toast("Added AI credits SaaS", {
        undo: () => undefined,
        action: (dismiss) => (
          <button type="button" onClick={dismiss}>
            Open History
          </button>
        ),
      });
    });
    const message = await screen.findByText("Added AI credits SaaS");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open History" }));
    await waitFor(() => expect(message.isConnected).toBe(false));
  });

  it("lasts 5s, and pauses while the pointer is over it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Toaster />);
    act(() => {
      toast("Saved Parse the invoice");
    });
    expect(TOAST_DURATION).toBe(5000);
    const message = await screen.findByText("Saved Parse the invoice");
    const list = message.closest("ol")!;

    fireEvent.mouseEnter(list);
    fireEvent.mouseMove(list);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_DURATION + 2000);
    });
    expect(screen.queryByText("Saved Parse the invoice")).not.toBeNull();

    fireEvent.mouseLeave(list);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_DURATION + 1000);
    });
    await waitFor(() => expect(screen.queryByText("Saved Parse the invoice")).toBeNull());
    act(() => dismissToast());
  });

  it("story 13.6: an error toast stays until dismissed while a success toast still times out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Toaster />);
    act(() => {
      toast("Saved the invoice");
      toast("Couldn't remove Asha", { tone: "error" });
    });
    await screen.findByText("Couldn't remove Asha");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_DURATION * 4);
    });
    await waitFor(() => expect(screen.queryByText("Saved the invoice")).toBeNull());
    const failure = screen.getByText("Couldn't remove Asha");
    expect(failure.isConnected).toBe(true);
    await user.click(within(failure.closest("[data-slot=toast]") as HTMLElement).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(failure.isConnected).toBe(false));
    vi.useRealTimers();
  });

  it("story 13.6: Retry calls the failed action again and closes the toast", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    render(<Toaster />);
    act(() => {
      toast("Couldn't revoke Claude", { tone: "error", retry });
    });
    const message = await screen.findByText("Couldn't revoke Claude");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(message.isConnected).toBe(false));
  });
});

describe("Inbox pop-up", () => {
  const arrivals: InboxArrival[] = [1, 2, 3, 4].map((n) => ({ id: `a${n}`, agent: "Coding agent", title: `Change number ${n}` }));

  it("shows at most 3, newest on top, with the rest queued; each card stays until Review or Dismiss", async () => {
    const user = userEvent.setup();
    const onReview = vi.fn();
    const onDismiss = vi.fn();
    function Page() {
      const [items, setItems] = useState(arrivals);
      const drop = (id: string) => setItems((list) => list.filter((a) => a.id !== id));
      return (
        <InboxPopups
          items={items}
          onReview={(id) => {
            onReview(id);
            drop(id);
          }}
          onDismiss={(id) => {
            onDismiss(id);
            drop(id);
          }}
        />
      );
    }
    render(<Page />);
    const region = screen.getByRole("region", { name: "Agent activity" });
    expect(region.getAttribute("aria-live")).toBe("polite");
    const titles = () =>
      within(region)
        .getAllByRole("listitem")
        .map((li) => li.querySelector("p")?.textContent);
    expect(titles()).toEqual(["Change number 4", "Change number 3", "Change number 2"]);
    expect(region.textContent).toContain("1 more waiting in Inbox");
    expect(document.activeElement).toBe(document.body);

    await user.click(within(region).getByRole("button", { name: "Review: Change number 4" }));
    expect(onReview).toHaveBeenCalledWith("a4");
    expect(titles()).toEqual(["Change number 3", "Change number 2", "Change number 1"]);
    expect(region.textContent).not.toContain("more waiting");

    await user.click(within(region).getByRole("button", { name: "Dismiss: Change number 2" }));
    expect(onDismiss).toHaveBeenCalledWith("a2");
    expect(titles()).toEqual(["Change number 3", "Change number 1"]);
  });
});

describe("Command palette", () => {
  const run = vi.fn();
  const item = (id: string, label: string, extra: Partial<PaletteItem> = {}): PaletteItem => ({ id, label, onSelect: () => run(label), ...extra });
  const recent = [item("r1", "invoices", { hint: "Data table" }), item("r2", "Overview")];
  const groups: PaletteGroup[] = [
    { heading: "Pages", items: [item("p1", "Overview", { shortcut: "G then O" }), item("p2", "Inbox", { shortcut: "G then I" })] },
    { heading: "Tables", items: [item("t1", "invoices"), item("t2", "refunds")] },
  ];

  it("Ctrl+K opens it with recent items, typing groups results, arrows and Enter select, Esc closes and focus returns", async () => {
    const user = userEvent.setup();
    run.mockClear();
    render(
      <>
        <Button>Somewhere</Button>
        <CommandPalette recent={recent} groups={groups} />
      </>,
    );
    const before = screen.getByRole("button", { name: "Somewhere" });
    before.focus();
    await user.keyboard("{Control>}k{/Control}");
    const combobox = await screen.findByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(combobox));
    const listbox = screen.getByRole("listbox");
    expect(combobox.getAttribute("aria-controls")).toBe(listbox.id);
    expect(within(listbox).getByRole("group", { name: "Recent" })).toBeTruthy();
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["invoicesData table", "Overview"]);
    // Tab stays inside.
    for (const el of await tabs(user, 3)) expect(held(screen.getByRole("dialog"), el)).toBe(true);

    await user.type(combobox, "in");
    await waitFor(() => expect(within(listbox).queryByRole("group", { name: "Recent" })).toBeNull());
    expect(within(listbox).getByRole("group", { name: "Pages" })).toBeTruthy();
    expect(within(listbox).getByRole("group", { name: "Tables" })).toBeTruthy();
    expect(within(listbox).getByText("G then I")).toBeTruthy();
    const active = () => document.getElementById(combobox.getAttribute("aria-activedescendant") ?? "")?.textContent;
    const first = active();
    await user.keyboard("{ArrowDown}");
    expect(active()).not.toBe(first);
    const chosen = active()!;
    await user.keyboard("{Enter}");
    expect(run).toHaveBeenCalledOnce();
    expect(chosen).toContain(run.mock.calls[0]![0] as string);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(before));

    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(before));
  });
});

describe("Command palette search and layers", () => {
  const item = (id: string, label: string): PaletteItem => ({ id, label, onSelect: () => undefined });
  const groups: PaletteGroup[] = [{ heading: "Pages", items: [item("page-overview", "Overview")] }];

  it("matches only labels and keywords: a group name or an id finds nothing", async () => {
    const user = userEvent.setup();
    render(<CommandPalette recent={[]} groups={groups} />);
    await user.keyboard("{Control>}k{/Control}");
    const combobox = await screen.findByRole("combobox");
    await user.type(combobox, "pages");
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    await user.clear(combobox);
    await user.type(combobox, "page-over");
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    await user.clear(combobox);
    await user.type(combobox, "overv");
    await waitFor(() => expect(screen.getByRole("option", { name: "Overview" })).toBeTruthy());
  });

  it("Ctrl+K does not open it over an open sheet or dialog", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    const { unmount } = render(
      <>
        <Sheet defaultOpen title="Deploy to production">
          <Button>Inside</Button>
        </Sheet>
        <CommandPalette recent={[]} groups={groups} />
      </>,
    );
    await screen.findByRole("dialog", { name: "Deploy to production" });
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.queryByRole("combobox")).toBeNull();
    unmount();

    render(
      <>
        <Dialog defaultOpen title="Turn off live sync?" />
        <CommandPalette recent={[]} groups={groups} />
      </>,
    );
    await screen.findByRole("dialog", { name: "Turn off live sync?" });
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.queryByRole("combobox")).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("Diff row", () => {
  const changes: DiffChange[] = [
    { id: "c1", kind: "added", object: { type: "Data table", name: "invoices" }, type: "Column", name: "due_date", after: "date" },
    { id: "c2", kind: "changed", object: { type: "Data table", name: "invoices" }, type: "Column", name: "amount", before: "integer", after: "decimal" },
    {
      id: "c3",
      kind: "changed",
      object: { type: "Data table", name: "invoices" },
      type: "Setting",
      name: "schema",
      before: '{\n  "amount": "integer"\n}',
      after: '{\n  "amount": "decimal",\n  "due_date": "date"\n}',
    },
    { id: "c4", kind: "removed", object: { type: "Workflow", name: "send-receipt" }, type: "Step", name: "Wait", before: "delay: 300s" },
  ];

  it("groups by object with a count, selects all, and shows the marker as text", async () => {
    const user = userEvent.setup();
    const onSelected = vi.fn();
    function Page() {
      const [selected, setSelected] = useState<string[]>(["c1"]);
      return (
        <DiffList
          label="Changes"
          changes={changes}
          selectable
          selected={selected}
          onSelectedChange={(ids) => {
            onSelected(ids);
            setSelected(ids);
          }}
        />
      );
    }
    render(<Page />);
    const table = screen.getByRole("region", { name: "Data table invoices" });
    const workflow = screen.getByRole("region", { name: "Workflow send-receipt" });
    expect(table.textContent).toContain("1 of 3 changes");
    expect(workflow.textContent).toContain("0 of 1 change");
    const markers = [...document.querySelectorAll("[data-slot=change-marker]")].map((m) => m.textContent);
    expect(markers).toEqual(["+Added", "~Changed", "~Changed", "−Removed"]);

    const selectAll = within(table).getByRole("checkbox", { name: "Select all 3 changes in Data table invoices" });
    expect(selectAll.getAttribute("aria-checked")).toBe("mixed");
    await user.click(selectAll);
    expect(onSelected).toHaveBeenLastCalledWith(["c1", "c2", "c3"]);
    expect(table.textContent).toContain("3 of 3 changes");
    expect(selectAll.getAttribute("aria-checked")).toBe("true");
    await user.click(selectAll);
    expect(onSelected).toHaveBeenLastCalledWith([]);

    await user.click(within(workflow).getByRole("checkbox", { name: /Removed.*Step.*Wait/ }));
    expect(onSelected).toHaveBeenLastCalledWith(["c4"]);
  });

  it("collapses a long JSON value and expands it into a code block in diff mode", async () => {
    const user = userEvent.setup();
    render(<DiffList label="Changes" changes={changes} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    const show = screen.getByRole("button", { name: "Show diff" });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: /schema, before and after/ })).toBeNull();
    await user.click(show);
    const block = screen.getByRole("region", { name: "Setting schema, before and after" });
    expect(block.dataset.mode).toBe("diff");
    expect(block.tabIndex).toBe(0);
    const lines = [...block.querySelectorAll("[data-line]")].map((l) => `${l.getAttribute("data-line")}|${l.textContent}`);
    expect(lines).toEqual([
      "same| {",
      'removed|−Removed:   "amount": "integer"',
      'added|+Added:   "amount": "decimal",',
      'added|+Added:   "due_date": "date"',
      "same| }",
    ]);
    expect(screen.getByRole("button", { name: "Hide diff" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps a pre's content to phrasing elements", () => {
    const { container } = render(<CodeBlock mode="diff" label="Schema" before={"a\nb"} after={"a\nc"} />);
    const pre = container.querySelector("pre")!;
    expect(pre.querySelectorAll("div")).toHaveLength(0);
    expect(pre.querySelectorAll("[data-line]")).toHaveLength(3);
  });

  it("diffs lines with the longest common subsequence", () => {
    expect(diffLines("a\nb\nc", "a\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
    expect(diffLines("", "x")).toEqual([{ kind: "added", text: "x" }]);
  });
});

describe("Motion", () => {
  it("floating layers fade plus 6px over 150-240ms, and only fade under reduced motion", () => {
    for (const motion of [SHEET_MOTION, DIALOG_MOTION]) {
      expect(motion).toMatch(/duration-(base|slow)/);
      expect(motion).toMatch(/data-starting-style:opacity-0/);
      expect(motion).toMatch(/motion-safe:data-starting-style:-?translate-[xy]-1\.5/);
      expect(motion).toContain("motion-reduce:transition-opacity");
    }
    expect(ENTER_MOTION).toContain("starting:opacity-0");
    expect(ENTER_MOTION).toContain("motion-safe:starting:-translate-y-1.5");
    expect(ENTER_MOTION).toContain("motion-reduce:transition-opacity");
    expect(SCRIM_MOTION).toContain("transition-opacity");
    // Toasts: Sonner's full-height slide is replaced by 6px (motion-safe only) and its opacity fade.
    expect(TOAST_MOTION).toContain("data-[mounted=false]:transform-none!");
    expect(TOAST_MOTION).toContain("motion-safe:data-[mounted=false]:translate-y-1.5!");
    expect(TOAST_MOTION).toContain("duration-slow!");
  });
});
