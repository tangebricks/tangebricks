// Story 13.6 (audit P2-25): focus goes back to what opened a dialog or sheet after it closes: opened from a menu item,
// unmounted by the page on close, and, when the confirmed action removes the opener (Remove deletes the row once the
// server agrees), the first tab stop where it was rather than <body>.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "../../src/ui/button.tsx";
import { ConfirmDialog, Dialog } from "../../src/ui/dialog.tsx";
import { Menu } from "../../src/ui/menu.tsx";
import { Sheet } from "../../src/ui/sheet.tsx";

afterEach(cleanup);

/** A row's menu whose item opens a confirm, which the page drops on close (Settings' Remove member). */
function RowMenuConfirm() {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Menu trigger={<Button aria-label="Actions for Asha">More</Button>} items={[{ label: "Remove", onSelect: () => setAsking(true) }]} />
      {asking ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setAsking(false);
          }}
          title="Remove Asha?"
          consequence="Asha loses access to Acme."
          confirmLabel="Remove Asha"
          onConfirm={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/** Rows with menus; Remove's confirm closes at once and the row goes once the (slow) server agrees. */
function RemovableRows() {
  const [rows, setRows] = useState(["Asha", "Bo"]);
  const [asking, setAsking] = useState<string | null>(null);
  return (
    <ul>
      {rows.map((name) => (
        <li key={name}>
          <Menu trigger={<Button aria-label={`Actions for ${name}`}>More</Button>} items={[{ label: "Remove", onSelect: () => setAsking(name) }]} />
        </li>
      ))}
      {asking ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setAsking(null);
          }}
          title={`Remove ${asking}?`}
          consequence={`${asking} loses access to Acme.`}
          confirmLabel={`Remove ${asking}`}
          onConfirm={() => {
            const name = asking;
            setAsking(null);
            setTimeout(() => setRows((list) => list.filter((row) => row !== name)), 150);
          }}
        />
      ) : null}
    </ul>
  );
}

/** A row's menu whose item opens a sheet, which the page drops on close (Settings' Add member, Connected apps). */
function RowMenuSheet() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu trigger={<Button aria-label="Actions for billing">More</Button>} items={[{ label: "Replace key", onSelect: () => setOpen(true) }]} />
      {open ? <Sheet open onOpenChange={(next) => setOpen(next)} title="Replace the key" /> : null}
    </>
  );
}

/** A button that opens a dialog from state, which stays mounted. */
function StateDialog() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Change role</Button>
      <Dialog open={open} onOpenChange={setOpen} title="Change Asha's role" footer={<Button onClick={() => setOpen(false)}>Cancel</Button>} />
    </>
  );
}

describe("focus returns to the trigger", () => {
  it("after a confirm opened from a menu item closes and unmounts", async () => {
    const user = userEvent.setup();
    render(<RowMenuConfirm />);
    const trigger = screen.getByRole("button", { name: "Actions for Asha" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("after a sheet opened from a menu item closes and unmounts", async () => {
    const user = userEvent.setup();
    render(<RowMenuSheet />);
    const trigger = screen.getByRole("button", { name: "Actions for billing" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: "Replace key" }));
    await user.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("after a confirmed Remove deletes the row, to the next row's menu, never <body>", async () => {
    const user = userEvent.setup();
    render(<RemovableRows />);
    await user.click(screen.getByRole("button", { name: "Actions for Asha" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await user.click(await screen.findByRole("button", { name: "Remove Asha" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Actions for Asha" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions for Bo" })));
  });

  it("after a dialog opened from state closes with Esc", async () => {
    const user = userEvent.setup();
    render(<StateDialog />);
    const trigger = screen.getByRole("button", { name: "Change role" });
    await user.click(trigger);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
