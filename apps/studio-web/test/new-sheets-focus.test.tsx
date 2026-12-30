// Story 13.6 x 13.1: the sheets 13.1 added (issues, promote) return focus to what opened them, like every other sheet.
// As in the shell, each opens from an item of the environment chip's menu and is dropped (unmounted) when it closes, so
// focus goes back to the menu's trigger, not <body>.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IssuesSheet } from "../src/shell/issues-sheet.tsx";
import { PromoteSheet } from "../src/shell/promote-sheet.tsx";
import { useStudioStore } from "../src/store.ts";
import { Button } from "../src/ui/button.tsx";
import { Menu } from "../src/ui/menu.tsx";

beforeEach(() => {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
  });
});
afterEach(cleanup);

function PromoteHost() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu trigger={<Button aria-label="Environment">Sandbox</Button>} items={[{ label: "Move to your account", onSelect: () => setOpen(true) }]} />
      {open ? (
        <PromoteSheet sandbox={{ buildHash: "b", deployedRev: 1 }} project="acme-saas" orgId="org_1" onClose={() => setOpen(false)} onPromoted={() => {}} />
      ) : null}
    </>
  );
}

function IssuesHost() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu trigger={<Button aria-label="Environment">Sandbox</Button>} items={[{ label: "2 issues", onSelect: () => setOpen(true) }]} />
      {open ? (
        <IssuesSheet open onClose={() => setOpen(false)} project="ok" secrets="ok" issues={[]} revision={1} projectState={null} onJump={() => {}} />
      ) : null}
    </>
  );
}

describe("focus after the 13.1 sheets close (story 13.6)", () => {
  it("returns to the menu that opened the promote sheet after Cancel", async () => {
    const user = userEvent.setup();
    render(<PromoteHost />);
    const trigger = screen.getByRole("button", { name: "Environment" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /Move to your account/ }));
    await user.click(await screen.findByTestId("promote-cancel-button"));
    await waitFor(() => expect(screen.queryByTestId("promote-sheet")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("returns to the menu that opened the issues sheet after Close", async () => {
    const user = userEvent.setup();
    render(<IssuesHost />);
    const trigger = screen.getByRole("button", { name: "Environment" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /2 issues/ }));
    await user.click(await screen.findByTestId("close-issues-drawer"));
    await waitFor(() => expect(screen.queryByTestId("studio-issues-drawer")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
