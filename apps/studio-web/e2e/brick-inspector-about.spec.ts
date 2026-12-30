// Story 10.5: the brick inspector's About and Upgrades tabs and its footer, on a project of the spec's own (acme-saas is
// shared: other specs change its bricks). About shows the brick's maturity and version; Upgrades shows a major upgrade
// waiting in Preview with its class and notes and no apply action; the footer's Turn off opens the turn-off sheet; a
// reload keeps the open tab (the URL's `panel`); axe and the tells check pass on each tab.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";
import { INSPECTOR_MAJOR_NOTES, stubBrickMajorUpgrade } from "./upgrade-review-stubs.ts";

const test = studioTest();

// The tier and its reason About must show, read from the recorded evidence rather than hard-coded (as read-only-views).
const WALLET_TIER = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../evidence/brick-tiers.json"), "utf8")) as {
    bricks: Array<{ id: string; tier: "production" | "beta" | "experimental"; reason?: string }>;
  }
).bricks.find((b) => b.id === "credit-wallet")!;
const TIER_WORD = { production: "Production", beta: "Beta", experimental: "Experimental" } as const;

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function checkInspector(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=inspector]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=inspector]")).toEqual([]);
}

test.describe("Brick inspector About, Upgrades and footer (story 10.5)", () => {
  test("shows About and a major upgrade with its notes and no apply action, opens Turn off from the footer, and keeps the tab across a reload", async ({
    page,
  }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);
    const seeded = await page.request.post(`/api/projects/${project}/ops`, {
      data: {
        summary: "Seed the wallet",
        ops: [
          { opId: "a-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "a-2", type: "enable_brick", brickId: "credit-wallet", config: {} },
        ],
      },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    // The upgrade the next deploy to Preview would make: a major one, from the e2e fixture.
    await stubBrickMajorUpgrade(page, project, { id: "credit-wallet", from: "1.0.0", to: "9.0.0" });

    await page.goto(`/p/${project}/bricks/credit-wallet`);
    const inspector = page.locator("[data-slot=inspector]");
    await expect(inspector.getByRole("heading", { name: "Ledger & Credit Wallet" })).toBeVisible({ timeout: 15_000 });

    // About: what it's for, its maturity with the reason, its version, what it provides and requires.
    await inspector.getByRole("tab", { name: "About" }).click();
    await expect(page).toHaveURL(/[?&]panel=about\b/);
    const about = page.getByTestId("brick-about");
    await expect(about).toBeVisible();
    const maturity = page.getByTestId("brick-about-maturity");
    await expect(maturity.getByText(TIER_WORD[WALLET_TIER.tier], { exact: true })).toBeVisible();
    await expect(page.getByTestId("inspector-brick-maturity-reason")).toHaveText(WALLET_TIER.reason!);
    await expect(page.getByTestId("brick-about-version")).toHaveText(/^Version \d+\.\d+\.\d+/);
    await expect(about.getByRole("list", { name: "Provides" })).toBeVisible();
    await checkInspector(page);

    // Upgrades: the class and notes in Preview (the fixture), Production not deployed (the real server's answer), a way to
    // the deploy plan and no apply action.
    await inspector.getByRole("tab", { name: "Upgrades" }).click();
    await expect(page).toHaveURL(/[?&]panel=upgrades\b/);
    const preview = page.getByTestId("brick-upgrade-preview");
    await expect(preview.locator("[data-upgrade-kind=major]")).toBeVisible();
    await expect(preview).toContainText("Major upgrade");
    await expect(page.getByTestId("brick-upgrade-notes-preview")).toContainText(INSPECTOR_MAJOR_NOTES);
    await expect(page.getByTestId("brick-upgrade-production")).toContainText("Not deployed to Production yet.");
    await expect(page.getByTestId("brick-upgrade-open-deploy-preview")).toBeVisible();
    await expect(inspector.getByRole("button", { name: /apply/i })).toHaveCount(0);
    await checkInspector(page);

    // A reload keeps the open tab: it is in the URL.
    await page.reload();
    await expect(inspector.getByRole("tab", { name: "Upgrades" })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect(page).toHaveURL(/[?&]panel=upgrades\b/);
    await expect(page.getByTestId("brick-upgrade-preview")).toContainText("Major upgrade");

    // The footer's Turn off opens the turn-off sheet; Cancel keeps the brick on.
    await inspector.getByTestId("brick-inspector-turn-off").click();
    const sheet = page.getByRole("dialog", { name: "Turn off Ledger & Credit Wallet" });
    await expect(sheet).toBeVisible();
    await sheet.getByTestId("brick-disable-cancel").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");
  });
});
