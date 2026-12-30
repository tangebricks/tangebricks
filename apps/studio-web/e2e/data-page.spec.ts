// Story 10.7: the Data page on the new shell. /p/$project/data opens on the first table; the arrow keys move through
// the list and the URL follows; Fields and Records open by URL; the ledgers sit under "System ledgers" with a lock; a
// project without tables teaches; axe and the tells check pass on the list and the table's header.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = "acme-saas";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

const path = (page: Page) => new URL(page.url()).pathname;
const tab = (page: Page) => new URL(page.url()).searchParams.get("tab");

async function axeClean(page: Page, ...scopes: string[]) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  for (const scope of scopes) builder = builder.include(scope);
  const axe = await builder.analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
}

test.describe("Data page (story 10.7)", () => {
  test("moves through the tables with the arrow keys, opens Fields and Records by URL, lists the ledgers with a lock", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);

    // The page opens on its first table (a replace) and Records, the default tab.
    await page.goto(`/p/${PROJECT}/data`);
    await expect.poll(() => path(page), { timeout: 15_000 }).toBe(`/p/${PROJECT}/data/invoices`);
    const list = page.getByTestId("data-table-list");
    await expect(list).toBeVisible();
    await expect(page.getByRole("tab", { name: "Records" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("records-tab")).toBeVisible();

    // System ledgers: the wallet ledger and the credit wallet's ledger tables, each with a lock.
    const ledgers = list.getByRole("group", { name: "System ledgers" });
    await expect(ledgers.getByTestId("data-ledger-item-wallet-ledger")).toHaveAttribute("data-locked", "true");
    await expect(ledgers.getByTestId("data-ledger-item-credit_ledger")).toHaveAttribute("data-locked", "true");
    await expect(page.getByTestId("data-list-column")).toContainText("System ledgers");

    // Down moves to the next table and the URL follows; Up comes back.
    const options = list.getByRole("option");
    const second = (await options.nth(1).getAttribute("data-testid"))!.replace(/^entity-list-item-/, "");
    await page.getByTestId("entity-list-item-invoices").focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/data/${second}`);
    await expect(page.getByTestId("data-detail").getByRole("heading", { level: 1 })).toHaveText(second);
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/data/invoices`);

    // Fields by URL: the field table; a reload keeps it.
    await page.goto(`/p/${PROJECT}/data/invoices?tab=fields`);
    await expect(page.getByRole("tab", { name: /Fields/ })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect(page.getByTestId("fields-tab")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("fields-tab")).toBeVisible({ timeout: 15_000 });

    // A tab change is a history entry: Back returns to Fields.
    await page.getByRole("tab", { name: "Records" }).click();
    await expect.poll(() => tab(page)).toBeNull();
    await expect(page.getByTestId("records-tab")).toBeVisible();
    await page.goBack();
    await expect.poll(() => tab(page)).toBe("fields");

    // Records by URL.
    await page.goto(`/p/${PROJECT}/data/invoices`);
    await expect(page.getByRole("tab", { name: "Records" })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect(page.getByTestId("records-tab")).toBeVisible();

    // Axe and the tells check on the list and the table's header.
    await axeClean(page, "[data-testid=data-list-column]", "[data-testid=data-detail] [data-slot=page-header]");
    expect(await measureTells(page, "[data-testid=data-list-column]")).toEqual([]);
    expect(await measureTells(page, "[data-testid=data-detail] [data-slot=page-header]")).toEqual([]);
  });

  test("a project without tables teaches, and Turn on opens the Data tables brick on Bricks", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    await page.getByTestId("sidebar-item-data").click();
    const empty = page.getByTestId("data-empty-brick-off");
    await expect(empty).toBeVisible({ timeout: 15_000 });
    await axeClean(page, "[data-testid=view-data]");
    expect(await measureTells(page, "[data-testid=view-data]")).toEqual([]);
    await empty.getByRole("button", { name: "Turn on" }).click();
    await expect.poll(() => path(page)).toMatch(/\/bricks\/dynamic-entities$/);
    expect(tab(page)).toBe("catalog");
  });
});
