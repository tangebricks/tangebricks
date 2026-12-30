// Story 7.10 (AD-10): no screen shows a raw error or readiness code without a sentence. A fresh project is seeded with
// readiness needs (a brick missing the brick it needs, an empty workflow), an API refusal is seeded on the import dialog (a known
// code and an unknown one), and every page is walked: no visible text shows a code (bare-code.ts), the needs read as sentences
// in the environment chip's menu, on Overview and in the issues list, and axe passes on each page.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { ERROR_COPY } from "../src/copy/errors.ts";
import { knownReadinessCodes } from "../src/copy/readiness.ts";
import { bareCodesIn, visibleTextSegments } from "./bare-code.ts";
import { e2eAgentOpsWithReview } from "./project-token.ts";
import { closeMenu, currentProject, newProject, openEnvironmentMenu } from "./shell-helpers.ts";

const test = studioTest();

const KNOWN = new Set([...Object.keys(ERROR_COPY), ...knownReadinessCodes()]);

/** The codes the page shows as copy (bare-code.ts): any code-shaped word in visible text outside a collapsed Details. */
async function bareCodes(page: Page): Promise<string[]> {
  const segments = await page.locator("body").evaluate(visibleTextSegments, true);
  return bareCodesIn(segments, KNOWN);
}

async function expectNoBareCodes(page: Page, where: string): Promise<void> {
  expect(await bareCodes(page), `bare codes on ${where}`).toEqual([]);
}

async function expectAxeClean(page: Page, where: string): Promise<void> {
  // Resting state: no control under the pointer (a hover colour is not what axe should judge).
  await page.mouse.move(0, 0);
  await page.addStyleTag({ content: `*, *::before, *::after { transition: none !important; animation: none !important; }` });
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })),
    `axe on ${where}`,
  ).toEqual([]);
}

const PAGES: Array<{ item: string; view: string }> = [
  { item: "overview", view: "view-overview" },
  { item: "bricks", view: "view-bricks" },
  { item: "data", view: "view-data" },
  { item: "workflows", view: "view-workflows" },
  { item: "history", view: "view-history" },
  { item: "connections", view: "view-connections" },
  { item: "connected-apps", view: "view-connected" },
];

test("Story 7.10: errors and readiness needs read as sentences on every page; no raw code shows on its own", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible();

  // The check itself catches the shape it replaced: a code as a prefix of a sentence, and a code inside one.
  await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.id = "bare-code-probe";
    probe.innerHTML = "<p>FORBIDDEN_ROLE: Caller lacks the role for this.</p><p>The request failed with NOT_FOUND_IN_ORG today.</p>";
    document.body.append(probe);
  });
  const probed = await bareCodes(page);
  expect(probed.some((f) => f.startsWith("FORBIDDEN_ROLE in"))).toBe(true);
  expect(probed.some((f) => f.startsWith("NOT_FOUND_IN_ORG in"))).toBe(true);
  await page.evaluate(() => document.getElementById("bare-code-probe")?.remove());

  // A fresh project with readiness needs: a payment brick without the brick it needs, and an empty workflow.
  await newProject(page);
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
  const project = await currentProject(page);
  const seeded = await e2eAgentOpsWithReview(project, {
    author: { type: "human", id: "alice" },
    summary: "Seed readiness needs (story 7.10)",
    ops: [
      { opId: "e2e-710-brick", type: "enable_brick", brickId: "checkout-gateway", config: {} },
      { opId: "e2e-710-wf", type: "add_workflow", workflow: { id: "wf_empty", name: "Empty", nodes: [], edges: [] } },
    ],
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

  // The environment chip's readiness section lists the needs as sentences, each jumping to its field.
  await openEnvironmentMenu(page);
  await expect(page.getByTestId("env-menu-readiness")).toContainText(/\d+ issues?/);
  const firstNeed = page.getByTestId("env-menu-need-0");
  await expect(firstNeed).toBeVisible();
  await expect(firstNeed).toContainText(/^[A-Z][^_]*\./);
  await expectNoBareCodes(page, "the environment menu");
  await closeMenu(page);

  // Overview's Needs attention (story 8.8): sentences with one Fix each, the code only under Details (its data-testid
  // keeps the code).
  await page.getByTestId("sidebar-item-overview").click();
  await expect(page.getByTestId("view-overview")).toBeVisible();
  const brickNeed = page.getByTestId("readiness-need-MISSING_CAPABILITY_PROVIDER").first();
  await expect(brickNeed).toContainText("The checkout-gateway brick needs another brick.");
  await expect(brickNeed.getByRole("button", { name: "Fix" })).toBeVisible();
  await expect(brickNeed.locator("details")).not.toHaveAttribute("open", "");
  await expect(page.getByTestId("readiness-need-no_trigger")).toContainText('The workflow "Empty" has no trigger.');

  // The issues list, opened from the chip.
  await openEnvironmentMenu(page);
  await page.getByTestId("env-menu-readiness").click();
  await expect(page.getByTestId("studio-issues-drawer")).toBeVisible();
  await expectNoBareCodes(page, "the issues list");
  // Story 13.1: the issues list is the shared (modal) sheet; close it before going on to the pages.
  await page.getByTestId("close-issues-drawer").click();
  await expect(page.getByTestId("studio-issues-drawer")).toBeHidden();

  // Every page, with the needs seeded.
  for (const { item, view } of PAGES) {
    await page.getByTestId(`sidebar-item-${item}`).click();
    await expect(page.getByTestId(view)).toBeVisible();
    await expectNoBareCodes(page, item);
    await expectAxeClean(page, item);
  }

  // A seeded API refusal: a known code reads as its sentence, an unknown one as the generic sentence; both keep the code
  // under a collapsed Details.
  const refusals = ["IMPORT_URL_FORBIDDEN", "SOMETHING_BRAND_NEW"];
  await page.route("**/api/projects/*/integrations/**", async (route) => {
    const code = refusals.shift() ?? "SOMETHING_BRAND_NEW";
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code, message: "refused" } }) });
  });
  await page.getByTestId("sidebar-item-bricks").click();
  await page.getByTestId("import-api-open").click();
  await page.getByTestId("import-api-url").fill("https://169.254.169.254/spec.json");
  await page.getByTestId("import-api-app").fill("meta");
  await page.getByTestId("import-api-preview").click();
  const error = page.getByTestId("import-api-error");
  await expect(error).toContainText("That address isn't a public https address");
  await expect(error.locator("details")).not.toHaveAttribute("open", "");
  await expectNoBareCodes(page, "the import dialog (known code)");
  await page.getByTestId("import-api-preview").click();
  await expect(error).toContainText("Studio couldn't finish that.");
  await expect(error.locator("details code")).toContainText("SOMETHING_BRAND_NEW", { useInnerText: false });
  await expectNoBareCodes(page, "the import dialog (unknown code)");
  await expectAxeClean(page, "the import dialog");
});
