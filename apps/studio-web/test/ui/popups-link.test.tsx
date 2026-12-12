// Story 7.4: Tooltip, Menu and Popover open by keyboard, close on Esc and return focus to the trigger; Link goes
// through the router inside Studio and opens a new tab, safely, outside it.
import { CopyIcon, DotsThreeIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "../../src/ui/button.tsx";
import { ExternalLink, Link } from "../../src/ui/link.tsx";
import { Menu } from "../../src/ui/menu.tsx";
import { Popover } from "../../src/ui/popover.tsx";
import { Tooltip, TooltipProvider } from "../../src/ui/tooltip.tsx";

afterEach(cleanup);

describe("Tooltip", () => {
  it("opens on keyboard focus and on hover, Esc closes it, and focus stays on the trigger", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delay={0}>
        <Tooltip content="Copies rev_0042 to the clipboard">
          <Button icon={CopyIcon}>Copy revision</Button>
        </Tooltip>
      </TooltipProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Copy revision" });
    await user.tab();
    await waitFor(() => expect(screen.getByText("Copies rev_0042 to the clipboard")).toBeTruthy());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Copies rev_0042 to the clipboard")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    await user.tab();
    await user.hover(trigger);
    await waitFor(() => expect(screen.getByText("Copies rev_0042 to the clipboard")).toBeTruthy());
  });
});

describe("Menu", () => {
  const setup = () => {
    const rename = vi.fn();
    const remove = vi.fn();
    const exportCsv = vi.fn();
    render(
      <Menu
        trigger={<Button iconOnly variant="ghost" icon={DotsThreeIcon} aria-label="More actions" />}
        items={[
          { label: "Rename", icon: PencilSimpleIcon, kbd: "F2", onSelect: rename },
          { label: "Export as CSV", disabledReason: "The table is empty.", onSelect: exportCsv },
          { separator: true, key: "danger" },
          { label: "Delete table", icon: TrashIcon, danger: true, onSelect: remove },
        ]}
      />,
    );
    return { rename, remove, exportCsv, trigger: screen.getByRole("button", { name: "More actions" }) };
  };

  it("opens from the keyboard on the first item, runs an item with Enter, and returns focus", async () => {
    const user = userEvent.setup();
    const { rename, trigger } = setup();
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: /Rename/ })));
    await user.keyboard("{Enter}");
    expect(rename).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("Esc closes it and focus returns to the trigger; a disabled item says why and does not run", async () => {
    const user = userEvent.setup();
    const { exportCsv, remove, trigger } = setup();
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    const menu = await screen.findByRole("menu");
    // The reason is shown and is the item's description; the name stays the label.
    const exportItem = within(menu).getByRole("menuitem", { name: "Export as CSV" });
    expect(exportItem.getAttribute("aria-disabled")).toBe("true");
    expect(exportItem.textContent).toContain("The table is empty.");
    expect(document.getElementById(exportItem.getAttribute("aria-describedby")!)?.textContent).toBe("The table is empty.");
    await user.click(exportItem);
    expect(exportCsv).not.toHaveBeenCalled();
    const deleteItem = within(menu).getByRole("menuitem", { name: /Delete table/ });
    expect(deleteItem.dataset.danger).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(remove).not.toHaveBeenCalled();
  });

  it("a mousemove with no movement doesn't take the keyboard's place; a real move still hovers", async () => {
    const user = userEvent.setup();
    const { trigger } = setup();
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    const renameItem = within(menu).getByRole("menuitem", { name: /Rename/ });
    const deleteItem = within(menu).getByRole("menuitem", { name: /Delete table/ });
    await waitFor(() => expect(document.activeElement).toBe(renameItem));
    await user.keyboard("{End}");
    await waitFor(() => expect(document.activeElement).toBe(deleteItem));

    const move = (target: Element, movement: number) => {
      const event = new MouseEvent("mousemove", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "movementX", { value: movement });
      Object.defineProperty(event, "movementY", { value: 0 });
      fireEvent(target, event);
    };
    // What Chrome sends to a pointer resting where the menu opened (the story 9.13 e2e flake): the keyboard keeps its place.
    move(renameItem, 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.activeElement).toBe(deleteItem);
    expect(renameItem.hasAttribute("data-highlighted")).toBe(false);
    // A real move hovers as before.
    move(renameItem, 4);
    await waitFor(() => expect(document.activeElement).toBe(renameItem));
  });
});

// Story 9.13 review: where focus goes when the chosen item changes the page.
describe("Menu focus after an item changes the page", () => {
  function Rows() {
    const [rows, setRows] = useState(["Invoices", "Refunds"]);
    return (
      <div>
        {rows.map((row) => (
          <div key={row}>
            <span>{row}</span>
            <Menu
              trigger={<Button iconOnly variant="ghost" icon={DotsThreeIcon} aria-label={`More for ${row}`} />}
              items={[{ label: "Delete row", icon: TrashIcon, danger: true, onSelect: () => setRows((all) => all.filter((r) => r !== row)) }]}
            />
          </div>
        ))}
      </div>
    );
  }

  // Base UI picks where focus returns while the deleted row is still on the page (its own trigger) and focuses it once
  // it is gone, so its fallback would end on the body too; the menu pulls focus nowhere (to no earlier element).
  it("a row menu that deletes its own row closes cleanly, and focus is not left on a removed element", async () => {
    const user = userEvent.setup();
    render(<Rows />);
    const refunds = screen.getByRole("button", { name: "More for Refunds" });
    screen.getByRole("button", { name: "More for Invoices" }).focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Delete row" })));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.queryByText("Invoices")).toBeNull();
    expect(document.activeElement?.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(refunds);
    // The next row's menu still opens and closes as usual.
    refunds.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(refunds));
  });

  it("an item that puts focus somewhere else keeps it there", async () => {
    const user = userEvent.setup();
    function Renaming() {
      const [editing, setEditing] = useState(false);
      return (
        <div>
          {editing ? <input aria-label="Name" autoFocus /> : null}
          <Menu
            trigger={<Button iconOnly variant="ghost" icon={DotsThreeIcon} aria-label="More" />}
            items={[{ label: "Rename", icon: PencilSimpleIcon, onSelect: () => setEditing(true) }]}
          />
        </div>
      );
    }
    render(<Renaming />);
    screen.getByRole("button", { name: "More" }).focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Rename" })));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" })));
  });
});

describe("Popover", () => {
  it("opens from the keyboard with focus inside, Esc and the close button close it, and focus returns", async () => {
    const user = userEvent.setup();
    render(
      <Popover trigger={<Button>Show what changes</Button>} title="What this deploy changes" description="Two workflows move to production.">
        <Button variant="primary" size="dense">
          Review changes
        </Button>
      </Popover>,
    );
    const trigger = screen.getByRole("button", { name: "Show what changes" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "What this deploy changes" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await user.click(trigger);
    const again = await screen.findByRole("dialog", { name: "What this deploy changes" });
    await user.click(within(again).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("Link", () => {
  it("an external link opens a new tab with rel noopener noreferrer, an icon, and says so", () => {
    render(<ExternalLink href="https://developers.cloudflare.com/workers/">Cloudflare Workers docs</ExternalLink>);
    const link = screen.getByRole("link", { name: /Cloudflare Workers docs/ });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(link.textContent).toContain("(opens in a new tab)");
    expect(link.className).toContain("focus-visible:focus-ring");
  });

  it("an internal link navigates through the router", async () => {
    const user = userEvent.setup();
    // A small router whose paths are Studio's own, so the typed `to` checks against the registered route tree.
    const rootRoute = createRootRoute();
    const home = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => <Link to="/_gallery">Open the next page</Link> });
    const next = createRoute({ getParentRoute: () => rootRoute, path: "/_gallery", component: () => <p>Next page</p> });
    const router = createRouter({ routeTree: rootRoute.addChildren([home, next]), history: createMemoryHistory({ initialEntries: ["/"] }) });
    render(<RouterProvider router={router} />);
    const link = await screen.findByRole("link", { name: "Open the next page" });
    expect(link.getAttribute("href")).toBe("/_gallery");
    expect(link.getAttribute("target")).toBeNull();
    await user.click(link);
    expect(await screen.findByText("Next page")).toBeTruthy();
  });

  it("an internal link is reached with Tab and followed with Enter", async () => {
    const user = userEvent.setup();
    const rootRoute = createRootRoute();
    const home = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => <Link to="/_gallery">Open the next page</Link> });
    const next = createRoute({ getParentRoute: () => rootRoute, path: "/_gallery", component: () => <p>Next page</p> });
    const router = createRouter({ routeTree: rootRoute.addChildren([home, next]), history: createMemoryHistory({ initialEntries: ["/"] }) });
    render(<RouterProvider router={router} />);
    const link = await screen.findByRole("link", { name: "Open the next page" });
    await user.tab();
    expect(document.activeElement).toBe(link);
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Next page")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/_gallery");
  });

  it("an external link is reached with Tab, and Enter activates it", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn((event: React.MouseEvent) => event.preventDefault());
    render(
      <ExternalLink href="https://developers.cloudflare.com/workers/" onClick={onClick}>
        Cloudflare Workers docs
      </ExternalLink>,
    );
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: /Cloudflare Workers docs/ }));
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
