// Story 7.4: Button (component-specs 1). Keyboard use, disabled-with-reason, loading, icon-only and the tooltip.
import { DotsThreeIcon, PlusIcon, RocketLaunchIcon, TrashIcon } from "@phosphor-icons/react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "../../src/ui/button.tsx";
import { Menu } from "../../src/ui/menu.tsx";
import { TooltipProvider } from "../../src/ui/tooltip.tsx";

afterEach(cleanup);

const withProvider = (ui: React.ReactNode) => render(<TooltipProvider delay={0}>{ui}</TooltipProvider>);

describe("Button", () => {
  it("runs on click, Enter and Space, and is a real button with its variant and size", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    withProvider(
      <Button variant="primary" icon={RocketLaunchIcon} onClick={onClick}>
        Deploy
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Deploy" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.dataset.variant).toBe("primary");
    expect(button.dataset.size).toBe("default");
    expect(button.className).toContain("h-control-height");
    expect(button.className).toContain("focus-visible:focus-ring");

    await user.click(button);
    await user.tab();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(3);
  });

  it("dense is 28px", () => {
    withProvider(
      <Button size="dense" icon={PlusIcon}>
        Add step
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Add step" }).className).toContain("h-control-height-dense");
  });

  it("disabled with reason: not activatable, still focusable, reason in the description and in a tooltip on focus and hover", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    withProvider(
      <>
        <Button icon={PlusIcon} disabled disabledReason="Viewers can't add steps" onClick={onClick}>
          Add step
        </Button>
        <button type="button">After</button>
      </>,
    );
    const button = screen.getByRole("button", { name: "Add step" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    const describedBy = button.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toBe("Viewers can't add steps");

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();

    // Keyboard focus reaches it and shows the reason.
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter} ");
    expect(onClick).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText("Viewers can't add steps", { selector: "[data-slot=tooltip]" })).toBeTruthy());
    // Esc closes the tooltip and focus stays on the button.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Viewers can't add steps", { selector: "[data-slot=tooltip]" })).toBeNull());
    expect(document.activeElement).toBe(button);

    // Hover shows it too (the earlier click left the pointer on the button, so it leaves first).
    await user.tab();
    await user.unhover(button);
    await waitFor(() => expect(document.querySelector("[data-slot=tooltip]")).toBeNull());
    await user.hover(button);
    await waitFor(() => expect(screen.getByText("Viewers can't add steps", { selector: "[data-slot=tooltip]" })).toBeTruthy());
  });

  it("a disabled main action shows its reason as text beside it", () => {
    withProvider(
      <Button variant="primary" disabled disabledReason="Add a Stripe key to deploy">
        Deploy
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Deploy" });
    const reason = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(reason.textContent).toBe("Add a Stripe key to deploy");
    expect(reason.hidden).toBe(false);
    expect(screen.getByText("Add a Stripe key to deploy")).toBe(reason);
  });

  it("a button that can be disabled must carry a reason (type check)", () => {
    // @ts-expect-error: disabled without disabledReason
    const bad = <Button disabled>Deploy</Button>;
    expect(bad).toBeTruthy();
  });

  it("loading keeps the label, swaps the icon for a spinner, marks busy and does not activate", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = withProvider(
      <Button icon={PlusIcon} onClick={onClick}>
        Add step
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Add step" });
    expect(button.querySelector("[data-slot=icon]")).not.toBeNull();
    rerender(
      <TooltipProvider delay={0}>
        <Button icon={PlusIcon} loading onClick={onClick}>
          Add step
        </Button>
      </TooltipProvider>,
    );
    expect(screen.getByRole("button", { name: "Add step" })).toBe(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector("[data-slot=spinner]")).not.toBeNull();
    expect(button.querySelector("[data-slot=icon]")).toBeNull();
    expect(button.textContent).toBe("Add step");
    await user.click(button);
    button.focus();
    await user.keyboard("{Enter}");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("a loading button used as a menu trigger opens nothing: not by pointer, Enter, Space or the arrows", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const menu = (loading: boolean) => (
      <TooltipProvider delay={0}>
        <Menu
          trigger={
            <Button icon={DotsThreeIcon} loading={loading}>
              Actions
            </Button>
          }
          items={[{ label: "Rename", onSelect }]}
        />
      </TooltipProvider>
    );
    const { rerender } = render(menu(true));
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.click(trigger);
    await user.pointer({ keys: "[MouseLeft>]", target: trigger });
    await user.pointer({ keys: "[/MouseLeft]", target: trigger });
    trigger.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.keyboard("{ArrowDown}");
    expect(screen.queryByRole("menu")).toBeNull();
    // Once it has loaded, the same trigger opens the menu.
    rerender(menu(false));
    await user.click(trigger);
    expect(await screen.findByRole("menu")).toBeTruthy();
  });

  it("loading locks the width the button had before", () => {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 113, height: 32 } as DOMRect);
    try {
      const { rerender } = withProvider(<Button>Accept 3 changes</Button>);
      const button = screen.getByRole("button", { name: "Accept 3 changes" });
      expect(button.style.width).toBe("");
      rerender(
        <TooltipProvider delay={0}>
          <Button loading>Accept 3 changes</Button>
        </TooltipProvider>,
      );
      expect(button.style.width).toBe("113px");
      rerender(
        <TooltipProvider delay={0}>
          <Button>Accept 3 changes</Button>
        </TooltipProvider>,
      );
      expect(button.style.width).toBe("");
    } finally {
      rect.mockRestore();
    }
  });

  it("icon-only: the aria-label names it and shows as its tooltip; a missing label is a type error and a dev warning", async () => {
    const user = userEvent.setup();
    withProvider(<Button iconOnly icon={TrashIcon} aria-label="Delete step" />);
    const button = screen.getByRole("button", { name: "Delete step" });
    expect(button.textContent).toBe("");
    await user.tab();
    await waitFor(() => expect(screen.getByText("Delete step", { selector: "[data-slot=tooltip]" })).toBeTruthy());

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // @ts-expect-error: an icon-only button needs an aria-label
      render(<Button iconOnly icon={TrashIcon} />);
      expect(warn).toHaveBeenCalledWith("Button: an icon-only button needs an aria-label.");
    } finally {
      warn.mockRestore();
    }
  });

  it("a long label stays on one line and its full text is in a tooltip when cut off", async () => {
    const user = userEvent.setup();
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(400);
    const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(180);
    try {
      withProvider(<Button>Open the invoices received from the billing provider</Button>);
      const button = screen.getByRole("button", { name: "Open the invoices received from the billing provider" });
      expect(button.className).toContain("whitespace-nowrap");
      expect(button.querySelector("span")!.className).toContain("truncate");
      await user.tab();
      await waitFor(() => expect(screen.getByText("Open the invoices received from the billing provider", { selector: "[data-slot=tooltip]" })).toBeTruthy());
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });
});
