// Story 7.7: the top bar. It holds exactly the brand, the project switcher, the environment chip, search, Deploy and the
// account menu, 52px tall. Every signal the old top bar showed as a badge (sandbox, upgrades, drift, revision,
// readiness) is reachable from the chip's menu, by pointer and by keyboard. The chosen environment is `?env=` in the
// URL (AD-2), and Preview leaves it out. The old bar's other controls sit in the legacy page toolbar, whose list is
// closed. Axe passes and the tells are zero on the bar and on the gallery's shell states, and nothing overflows at 1024px.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { closeMenu, openEnvironmentMenu, pickProject } from "./shell-helpers.ts";
import { countTells, measureTells } from "./tells.ts";

const BAR = '[data-testid="studio-topbar"]';
const CONTROLS = ["project-switcher", "env-chip", "topbar-search", "deploy-button", "account-menu-trigger"];
const SIGNALS = ["env-menu-sandbox", "env-menu-upgrades", "env-menu-drift", "env-menu-revision", "env-menu-readiness"];
const ENVIRONMENTS = ["environment-option-preview", "environment-option-production", "environment-option-sandbox"];
// Story 7.9: sync status left the strip for the environment chip.
const TOOLBAR = ["undo-button", "redo-button", "follow-ai-toggle", "presence-indicator"];

// Every state the gallery shows for the shell (src/pages/gallery/shell.tsx).
const SHELL_STATES: Record<string, string[]> = {
  topbar: ["default", "viewer", "loading"],
  environment: ["changes", "up-to-date", "not-deployed", "truncated", "signals", "calm"],
};

async function signInAsAlice(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });
  if (await authScreen.isVisible()) {
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
  }
  await expect(shell).toBeVisible({ timeout: 15_000 });
  await pickProject(page, "acme-saas");
  await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
}

async function expectAxeClean(page: Page, include?: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  if (include) builder = builder.include(include);
  const axe = await builder.analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page, scope: string) {
  const findings = await measureTells(page, scope);
  expect(countTells(findings), `${scope}: ${findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")}`).toEqual({});
}

/** The test ids of the bar's focusable controls, in order. */
async function barControls(page: Page): Promise<string[]> {
  return page
    .locator(BAR)
    .evaluate((bar) =>
      Array.from(bar.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, [tabindex]:not([tabindex='-1'])")).map(
        (el) => el.dataset.testid ?? el.outerHTML.slice(0, 80),
      ),
    );
}

test.describe("Story 7.7: the top bar and the environment chip", () => {
  test("the bar holds exactly its six parts, 52px tall, and the legacy page toolbar holds its closed list", async ({ page }) => {
    await signInAsAlice(page);
    const bar = page.locator(BAR);
    await expect(bar).toBeVisible();
    expect(await bar.evaluate((el) => el.getBoundingClientRect().height)).toBe(52);
    expect(await bar.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain("blur");
    await expect(bar.getByTestId("topbar-brand")).toContainText("tangebricks");
    expect(await barControls(page)).toEqual(CONTROLS);
    await expect(page.getByTestId("deploy-button")).toHaveAttribute("data-variant", "primary");

    // the current project is checked in the switcher, with "New project" below the list
    await page.getByTestId("project-switcher").click();
    await expect(page.getByTestId("project-switcher-item-acme-saas")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("new-project-button")).toBeVisible();
    await closeMenu(page);

    // the legacy page toolbar: exactly undo, redo, Follow AI and presence
    const toolbar = page.getByTestId("legacy-page-toolbar");
    await expect(toolbar).toBeVisible();
    const items = await toolbar.evaluate((el) => Array.from(el.querySelectorAll<HTMLElement>("[data-testid]")).map((item) => item.dataset.testid));
    expect([...items].sort()).toEqual([...TOOLBAR].sort());
  });

  test("every moved signal is reachable from the environment chip, by pointer and by keyboard", async ({ page }) => {
    await signInAsAlice(page);
    const chip = page.getByTestId("env-chip");
    await expect(chip).toContainText(/Preview · (r\d+ · \d+ changes? not live yet|r\d+ · Up to date|Not deployed)/);

    await openEnvironmentMenu(page);
    for (const id of [...ENVIRONMENTS, ...SIGNALS]) await expect(page.getByTestId(id)).toBeVisible();
    await expect(page.getByTestId("environment-option-preview")).toHaveAttribute("aria-checked", "true");
    await expectAxeClean(page);
    await closeMenu(page);
    await expect(chip).toBeFocused();

    // keyboard only: Enter opens the menu, ArrowDown visits every item
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    const visited = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const id = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? "");
      if (id) visited.add(id);
      await page.keyboard.press("ArrowDown");
    }
    for (const id of [...ENVIRONMENTS, ...SIGNALS]) expect(visited, id).toContain(id);
    await closeMenu(page);

    // revision opens History; readiness toggles the issues drawer
    await openEnvironmentMenu(page);
    await page.getByTestId("env-menu-revision").click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    await openEnvironmentMenu(page);
    await page.getByTestId("env-menu-readiness").click();
    await expect(page.getByTestId("studio-issues-drawer")).toBeVisible();
  });

  test("choosing an environment sets ?env= and Preview leaves it out", async ({ page }) => {
    await signInAsAlice(page);
    const chip = page.getByTestId("env-chip");
    await openEnvironmentMenu(page);
    await page.getByTestId("environment-option-production").click();
    await expect(chip).toHaveAttribute("data-env", "production");
    await expect(page).toHaveURL(/[?&]env=production\b/);
    await expect(chip).toContainText("Production · ");

    await page.reload();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-env", "production", { timeout: 15_000 });

    await openEnvironmentMenu(page);
    await page.getByTestId("environment-option-preview").click();
    await expect(chip).toHaveAttribute("data-env", "preview");
    await expect(page).not.toHaveURL(/[?&]env=/);
  });

  test("the data browser's environment and the chip are one value, Sandbox included", async ({ page }) => {
    await signInAsAlice(page);
    const chip = page.getByTestId("env-chip");
    const env = () => new URL(page.url()).searchParams.get("env");
    for (const picked of ["production", "sandbox"] as const) {
      await openEnvironmentMenu(page);
      await page.getByTestId(`environment-option-${picked}`).click();
      await expect(chip).toHaveAttribute("data-env", picked);
      await page.getByTestId("sidebar-item-data").click();
      // Story 10.8: Records (the default tab) has the environment well
      await page.getByTestId("entity-list-item-invoices").click();
      // the well shows the chip's environment
      await expect(page.getByTestId("records-env")).toHaveAttribute("data-env", picked);
      await expect.poll(env).toBe(picked);
      // choosing Preview in the well moves the chip, and Preview leaves env out of the URL
      await page.getByTestId("records-env").getByRole("combobox").click();
      await page.getByRole("option", { name: "Preview" }).click();
      await expect(chip).toHaveAttribute("data-env", "preview");
      await expect(page.getByTestId("records-env")).toHaveAttribute("data-env", "preview");
      await expect.poll(env).toBeNull();
      await page.getByTestId("sidebar-item-overview").click();
    }
  });

  test("the palette has the revisions, Toggle Outline View and, when empty, what was opened through it", async ({ page }) => {
    await signInAsAlice(page);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByRole("combobox");
    await page.keyboard.press("Control+k");
    await expect(palette).toBeVisible();
    await input.fill("Revision #1");
    await expect(palette.getByRole("option", { name: /^Revision #1(?!\d)/ }).first()).toBeVisible();
    await palette
      .getByRole("option", { name: /^Revision #1(?!\d)/ })
      .first()
      .click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/p/acme-saas/history/1");

    await page.keyboard.press("Control+k");
    await expect(palette.getByText("Recent")).toBeVisible();
    await expect(palette.getByRole("option", { name: /^Revision #1(?!\d)/ })).toBeVisible();
    await input.fill("Toggle Outline");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("view-workflows")).toBeVisible();
  });

  test("Ctrl+K does not open the palette over the deploy plan sheet", async ({ page }) => {
    await signInAsAlice(page);
    await page.getByTestId("deploy-button").click();
    // Story 11.3: the top bar's Deploy opens the deploy plan sheet (story 13.2: its sandbox path without a Cloudflare account).
    await expect(page.getByTestId("deploy-plan-sheet")).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
  });

  test("undo and redo say which step in their tooltips", async ({ page }) => {
    await signInAsAlice(page);
    const undo = page.getByTestId("undo-button");
    await expect(undo).toBeEnabled();
    await undo.hover();
    await expect(page.locator("[data-slot=tooltip]")).toHaveText(/^Undo(: .+| last revision) \(Ctrl\+Z\)$/);
  });

  test("search and Ctrl+K open the command palette; Deploy opens the deploy plan", async ({ page }) => {
    await signInAsAlice(page);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await page.getByTestId("topbar-search").click();
    await expect(palette).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await page.keyboard.press("Control+k");
    await expect(palette).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByTestId("deploy-button").click();
    await expect(page.getByTestId("deploy-plan-sheet")).toBeVisible({ timeout: 15_000 });
  });

  test("Deploy opens the plan sheet, not the connect-your-account choice, when the environments can't be read", async ({ page }) => {
    await signInAsAlice(page);
    // Story 11.22 (live): a failed read of the environments (a 503) is not "no Cloudflare account".
    await page.route(/\/api\/projects\/[^/]+\/environments(\?|$)/, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "try again" } }) })
        : route.continue(),
    );
    await page.getByTestId("deploy-button").click();
    await expect(page.getByTestId("deploy-plan-sheet")).not.toHaveAttribute("data-env", "sandbox", { timeout: 15_000 });
  });

  test("at 1024px nothing overflows, search keeps 150px, axe passes and the bar has no tells", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await signInAsAlice(page);
    const bar = page.locator(BAR);
    const metrics = await bar.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const controls = Array.from(el.querySelectorAll<HTMLElement>("[data-testid]")).map((c) => {
        const r = c.getBoundingClientRect();
        return { id: c.dataset.testid, left: r.left, right: r.right, height: r.height, wraps: c.scrollWidth > c.clientWidth + 1 && c.tagName !== "BUTTON" };
      });
      return { width: rect.width, scroll: el.scrollWidth, client: el.clientWidth, controls };
    });
    expect(metrics.width).toBe(1024);
    expect(metrics.scroll).toBeLessThanOrEqual(metrics.client);
    for (const c of metrics.controls) {
      expect(c.left, c.id).toBeGreaterThanOrEqual(0);
      expect(c.right, c.id).toBeLessThanOrEqual(1024);
    }
    const searchWidth = await page.getByTestId("topbar-search").evaluate((el) => el.getBoundingClientRect().width);
    expect(searchWidth).toBeGreaterThanOrEqual(150);
    // every control stays on one line
    for (const id of CONTROLS) {
      expect(await page.getByTestId(id).evaluate((el) => el.getBoundingClientRect().height), id).toBeLessThanOrEqual(36);
    }

    await expectAxeClean(page, BAR);
    await expectNoTells(page, BAR);
  });
});

test.describe("Story 7.7: the shell in the gallery", () => {
  test("shows every state of the top bar and the environment switcher, with axe passing and no tells", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    for (const [component, states] of Object.entries(SHELL_STATES)) {
      for (const state of states) await expect(page.getByTestId(`gallery-shell-${component}-${state}`), `${component} ${state}`).toBeVisible();
    }
    // the chip reads its three forms
    await expect(page.getByTestId("gallery-shell-environment-changes")).toContainText("Preview · r9 · 3 changes not live yet");
    await expect(page.getByTestId("gallery-shell-environment-up-to-date")).toContainText("Production · r12 · Up to date");
    await expect(page.getByTestId("gallery-shell-environment-not-deployed")).toContainText("Sandbox · Not deployed");

    // the calm chip's menu says so for each signal
    await page.getByTestId("gallery-shell-environment-calm").getByTestId("env-chip").click();
    const menu = page.getByRole("menu");
    await expect(menu.getByTestId("env-menu-sandbox")).toContainText("No sandbox running");
    await expect(menu.getByTestId("env-menu-upgrades")).toContainText("No upgrades available");
    await expect(menu.getByTestId("env-menu-drift")).toContainText("No drift");
    await expect(menu.getByTestId("env-menu-readiness")).toContainText("Ready");
    await closeMenu(page);

    // the viewer's Deploy says why, as text beside it
    const viewerDeploy = page.getByTestId("gallery-shell-topbar-viewer").getByTestId("deploy-button");
    await expect(viewerDeploy).toBeDisabled();
    await expect(page.getByTestId("gallery-shell-topbar-viewer")).toContainText("Viewers can't deploy");

    await expectAxeClean(page, '[data-testid="gallery-shell-topbar"]');
    await expectAxeClean(page, '[data-testid="gallery-shell-environment"]');
    await expectNoTells(page, '[data-testid="gallery-shell-topbar"]');
    await expectNoTells(page, '[data-testid="gallery-shell-environment"]');
  });
});
