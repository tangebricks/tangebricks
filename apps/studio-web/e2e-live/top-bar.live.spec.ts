// Story 7.7, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), the top
// bar holds exactly its six parts at 52px, the environment chip names the environment and what is not live yet, its
// menu reaches every environment signal by pointer and keyboard, `?env=` follows the choice and survives a reload,
// search opens the command palette, Deploy opens today's deploy flow, axe passes on the bar and nothing overflows at
// 1024px. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/top-bar.live.spec.ts
//
// Set STUDIO_LIVE_TOP_BAR_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { closeMenu, newProject, openEnvironmentMenu } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
// A session check the server fails shows Retry (story 7.14 review); click it, as a visitor would.
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

const BAR = '[data-testid="studio-topbar"]';
const CONTROLS = ["project-switcher", "env-chip", "topbar-search", "deploy-button", "account-menu-trigger"];
const SIGNALS = ["env-menu-sandbox", "env-menu-upgrades", "env-menu-drift", "env-menu-revision", "env-menu-readiness"];
const ENVIRONMENTS = ["environment-option-preview", "environment-option-production", "environment-option-sandbox"];

interface Row {
  row: string;
  result: string;
}

const barControls = (page: Page) =>
  page
    .locator(BAR)
    .evaluate((bar) =>
      Array.from(bar.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, [tabindex]:not([tabindex='-1'])")).map(
        (el) => el.dataset.testid ?? el.tagName.toLowerCase(),
      ),
    );

const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

test("the top bar and the environment chip on the deployed Studio", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `topbar-${suffix}`;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });

  // Sign up and create a project.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Top Bar");
  await page.getByTestId("auth-email-input").fill(`topbar-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expect
    .poll(
      retrying(page, () => new URL(page.url()).pathname),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/overview`);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project);

  // The bar: 52px, translucent with blur, exactly its parts.
  const bar = page.locator(BAR);
  const height = await bar.evaluate((el) => el.getBoundingClientRect().height);
  expect(height).toBe(52);
  expect(await bar.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain("blur");
  await expect(bar.getByTestId("topbar-brand")).toContainText("tangebricks");
  const controls = await barControls(page);
  expect(controls).toEqual(CONTROLS);
  record("bar", `52px, blur; brand + ${controls.join(", ")}`);

  // The project switcher: the current project checked, "New project" below.
  await page.getByTestId("project-switcher").click();
  await expect(page.getByTestId(`project-switcher-item-${project}`)).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("new-project-button")).toBeVisible();
  await closeMenu(page);
  record("project switcher", "current project checked; New project listed");

  // The chip: a new project is not deployed anywhere.
  const chip = page.getByTestId("env-chip");
  await expect(chip).toContainText("Preview · Not deployed");
  record("environment chip", "Preview · Not deployed");

  // Every signal and environment in the menu, by pointer, with axe passing while it is open.
  await openEnvironmentMenu(page);
  for (const id of [...ENVIRONMENTS, ...SIGNALS]) await expect(page.getByTestId(id)).toBeVisible();
  await expect(page.getByTestId("env-menu-sandbox")).toContainText("No sandbox running");
  await expect(page.getByTestId("env-menu-drift")).toContainText("No drift");
  await expect(page.getByTestId("env-menu-revision")).toContainText(/Current revision r\d+/);
  const lines: Record<string, string> = {};
  for (const id of SIGNALS) lines[id] = ((await page.getByTestId(id).textContent()) ?? "").trim();
  // axe on the open menu and the bar (the legacy page under them is not this story's)
  const menuAxe = await new AxeBuilder({ page }).include('[role="menu"]').include(BAR).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(menuAxe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  // Observed, not asserted: what axe finds on the whole page with the menu open, so the record says where it is.
  const pageAxe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const pageFindings = pageAxe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  record("whole page with the menu open (observed)", pageFindings.length ? pageFindings.join("; ") : "axe 0 violations");
  await closeMenu(page);
  record("environment menu (pointer)", `3 environments + ${SIGNALS.length} signals; axe 0 violations; ${JSON.stringify(lines)}`);

  // The same by keyboard alone.
  await expect(chip).toBeFocused();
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
  record("environment menu (keyboard)", "Enter opens; ArrowDown reaches every environment and signal; Esc closes");

  // Revision opens History; readiness toggles the issues drawer.
  await openEnvironmentMenu(page);
  await page.getByTestId("env-menu-revision").click();
  await expect(page.getByTestId("view-history")).toBeVisible({ timeout: 30_000 });
  await openEnvironmentMenu(page);
  await page.getByTestId("env-menu-readiness").click();
  await expect(page.getByTestId("studio-issues-drawer")).toBeVisible();
  record("menu actions", "revision opens History; readiness opens the issues drawer");

  // ?env= follows the choice, survives a reload, and Preview leaves it out.
  await page.goto(`/p/${project}/overview`);
  await openEnvironmentMenu(page);
  await page.getByTestId("environment-option-production").click();
  await expect(chip).toHaveAttribute("data-env", "production");
  await expect.poll(retrying(page, () => param(page, "env"))).toBe("production");
  await page.reload();
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-env", "production", { timeout: 30_000 });
  await expect(page.getByTestId("env-chip")).toContainText("Production · Not deployed");
  await openEnvironmentMenu(page);
  await page.getByTestId("environment-option-preview").click();
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-env", "preview");
  await expect.poll(retrying(page, () => param(page, "env"))).toBeNull();
  record("?env=", "production sets env=production and survives reload; Preview removes it");

  // The data browser's environment and the chip are one value (AD-2: one `env`), Sandbox included.
  for (const picked of ["production", "sandbox"] as const) {
    await page.goto(`/p/${project}/overview`);
    await openEnvironmentMenu(page);
    await page.getByTestId(`environment-option-${picked}`).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-env", picked);
    await page.getByTestId("sidebar-item-data").click();
    // The project's first data table (any name): its Records tab has the environment well (story 10.8).
    await page.getByTestId("data-table-list").getByRole("group").first().getByRole("option").first().click();
    await expect(page.getByTestId("records-env")).toHaveAttribute("data-env", picked, { timeout: 30_000 });
    await expect.poll(retrying(page, () => param(page, "env"))).toBe(picked);
    await page.getByTestId("records-env").getByRole("combobox").click();
    await page.getByRole("option", { name: "Preview" }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-env", "preview");
    await expect.poll(retrying(page, () => param(page, "env"))).toBeNull();
  }
  record("data browser env", "chip Production/Sandbox -> browser shows it; browser Preview -> chip Preview, env removed");

  // Search and Ctrl+K open the command palette.
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await page.getByTestId("topbar-search").click();
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  record("search", "the search control and Ctrl+K open the command palette");

  // Deploy opens the deploy plan sheet (story 13.2: its sandbox path, saying so, with no Cloudflare account). Nothing is deployed.
  await page.getByTestId("deploy-button").click();
  const deployFlow = page.getByTestId("deploy-plan-sheet");
  await expect(deployFlow).toBeVisible({ timeout: 30_000 });
  const flow = `deploy-plan-sheet (${(await deployFlow.getAttribute("data-env")) ?? "unknown"})`;
  await page.keyboard.press("Escape");
  record("deploy", `Deploy opens ${flow}; closed without deploying`);

  // Axe on the bar, and 1024px: nothing overflows, search keeps 150px.
  await page.goto(`/p/${project}/overview`);
  await expect(bar).toBeVisible({ timeout: 30_000 });
  const barAxe = await new AxeBuilder({ page }).include(BAR).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(barAxe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  await page.setViewportSize({ width: 1024, height: 768 });
  const narrow = await bar.evaluate((el) => ({
    width: el.getBoundingClientRect().width,
    overflow: el.scrollWidth - el.clientWidth,
    outside: Array.from(el.querySelectorAll<HTMLElement>("[data-testid]"))
      .filter((c) => c.getBoundingClientRect().right > 1024 || c.getBoundingClientRect().left < 0)
      .map((c) => c.dataset.testid),
  }));
  expect(narrow.width).toBe(1024);
  expect(narrow.overflow).toBeLessThanOrEqual(0);
  expect(narrow.outside).toEqual([]);
  const searchWidth = await page.getByTestId("topbar-search").evaluate((el) => el.getBoundingClientRect().width);
  expect(searchWidth).toBeGreaterThanOrEqual(150);
  record("axe + 1024px", `bar axe 0 violations; at 1024px bar width ${narrow.width}, overflow ${narrow.overflow}, search ${Math.round(searchWidth)}px`);

  const resultPath = process.env.STUDIO_LIVE_TOP_BAR_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "7.7", passed: true, rows }, null, 2)}\n`);
});
