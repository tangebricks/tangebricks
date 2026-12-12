// Story 7.7: the top bar's signals live in menus (the environment chip's, the project switcher's, the account menu's).
// These open one the way a user would and return it.
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect } from "vitest";

/** Clicks the trigger with this test id and returns the menu it opens. */
export async function openMenu(triggerTestId: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  await user.click(await screen.findByTestId(triggerTestId));
  return screen.findByRole("menu");
}

/** Opens the environment chip's menu. */
export function openEnvironmentMenu(): Promise<HTMLElement> {
  return openMenu("env-chip");
}

/**
 * Opens the environment chip's menu and picks its Upgrades line once it offers an upgrade (story 11.23: the Deploys
 * page's Upgrades), then that environment's Review there (the deploy plan at its Upgrades).
 */
export async function openUpgradeReviewFromMenu(envName: "preview" | "production" = "preview"): Promise<void> {
  await openEnvironmentMenu();
  const item = await screen.findByTestId("env-menu-upgrades");
  await waitFor(() => expect(item.getAttribute("data-upgrade-kind")).toBeTruthy());
  const user = userEvent.setup();
  await user.click(item);
  await user.click(await screen.findByTestId(`deploys-upgrades-review-${envName}`));
}

/**
 * Story 9.9: opens the Workflows header's More from the keyboard (jsdom's narrow window shows a selected step's
 * inspector as a modal sheet, which takes pointer presses) and returns the menu.
 */
export async function openMore(): Promise<HTMLElement> {
  const button = await screen.findByTestId("workflow-more-button");
  button.focus();
  await userEvent.setup().keyboard("{Enter}");
  return screen.findByRole("menu");
}

/** Story 9.9: opens More and chooses the item with this test id. */
export async function chooseMore(itemTestId: string): Promise<void> {
  const menu = await openMore();
  const item = menu.querySelector<HTMLElement>(`[data-testid="${itemTestId}"]`);
  if (!item) throw new Error(`More has no item ${itemTestId}`);
  await userEvent.setup().click(item);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}
