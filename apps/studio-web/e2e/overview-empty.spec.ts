// Story 8.9: Overview for an empty project. Every row of the plan's I/O matrix through the UI: "What are you building?"
// with the server's 5 starter templates, "Connect your coding agent" and "Start empty"; picking a template creates
// exactly one revision, its bricks show in What's in your app with "Try your app" next, and the toast's Undo goes back
// to the empty picker; once a newer revision lands the toast offers History instead of Undo; Start empty leads to
// Bricks and lasts the session; a template list that fails and an import that is refused stay inline; a viewer sees the
// cards disabled with the reason. Axe and the tells run on the picker. Review fixes: a project with only an imported
// integration gets no picker and keeps the integration; Connect your coding agent opens the Agents page's connect sheet; focus follows the page;
// the template's toast stays until dismissed.
import AxeBuilder from "@axe-core/playwright";
import { WEB } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page, Route } from "@playwright/test";
import { IMPORTED_RECORD } from "./import-api-stubs.ts";
import { e2eAgentOpsWithReview, e2eProjectToken } from "./project-token.ts";
import { pickTemplate } from "./shell-helpers.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const VIEW = '[data-testid="view-overview"]';
const RUN = Date.now().toString(36);
let projects = 0;

const path = (page: Page) => new URL(page.url()).pathname;

/** A new empty project in Acme (so the seeded viewer sees it too). */
async function emptyProject(): Promise<string> {
  projects += 1;
  const slug = `ov-empty-${RUN}-${projects}`;
  await e2eProjectToken(slug);
  return slug;
}

async function signIn(page: Page, url: string, who: { email: string; password: string } = { email: "alice@example.com", password: "password12345" }) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page) {
  const findings = await measureTells(page, VIEW);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

async function serverRevisions(page: Page, project: string): Promise<number[]> {
  const res = await page.request.get(`/api/projects/${project}/revisions?limit=50`);
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { revisions?: Array<{ revision: number }> };
  return (body.revisions ?? []).map((r) => r.revision);
}

test.describe("Story 8.9: Overview for an empty project", () => {
  test("pick a template: one revision, its bricks in What's in your app, Try your app next; Undo goes back to the picker", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    await signIn(page, `/p/${project}/overview`);

    // The picker: the heading, the server's five templates, and the two smaller ways on.
    const view = page.locator(VIEW);
    await expect(view).toHaveAttribute("data-state", "picker", { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1, name: "What are you building?" })).toBeVisible();
    const cards = page.getByTestId("overview-templates").locator("li[data-testid^='overview-template-']");
    await expect(cards).toHaveCount(5, { timeout: 15_000 });
    await expect(page.getByTestId("overview-template-ai-credits-saas")).toContainText("Sign-in, workspaces, credits, plans and usage metering");
    await expect(page.getByTestId("overview-template-ai-credits-saas").getByTestId("overview-template-bricks").getByRole("listitem")).toHaveCount(10);
    await expect(page.getByRole("button", { name: "Connect your coding agent" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start empty" })).toBeVisible();
    // Keyboard: the cards are buttons in tab order.
    await page.getByRole("button", { name: "AI Credits SaaS" }).focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "B2B Workspace App" })).toBeFocused();
    await expectAxeClean(page);
    await expectNoTells(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    // Pick AI credits SaaS: exactly one revision; the content Overview shows its bricks, with Try your app next.
    await pickTemplate(page, "AI Credits SaaS");
    const toast = page.locator('[data-slot="toast"]').filter({ hasText: "Added AI Credits SaaS" });
    await expect(toast).toBeVisible({ timeout: 15_000 });
    await expect(view).toHaveAttribute("data-state", "content");
    // Focus moves to the content Overview's title.
    await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeFocused();
    // The toast stays until dismissed (well past the usual 5s).
    await page.waitForTimeout(6_000);
    await expect(toast).toBeVisible();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");
    expect(await serverRevisions(page, project)).toEqual([1]);
    await expect(page.getByTestId("overview-contents-bricks")).toHaveAttribute("data-count", "10");
    await expect(page.getByTestId("overview-bricks-credit-wallet")).toBeVisible();
    await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 15_000 });
    await expect(page.getByTestId("overview-next-action")).toHaveText("Try your app");

    // Undo: back to the revision before, and to the empty picker.
    await toast.getByRole("button", { name: "Undo" }).click();
    await expect(view).toHaveAttribute("data-state", "picker", { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1, name: "What are you building?" })).toBeFocused();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r2");
    expect(await serverRevisions(page, project)).toEqual([2, 1]);
    await expect(toast).toHaveCount(0);
    await expectNoTells(page);
  });

  test("once a newer revision lands, the toast offers History instead of Undo", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    await signIn(page, `/p/${project}/overview`);
    await pickTemplate(page, "B2B Workspace App");
    const toast = page.locator('[data-slot="toast"]').filter({ hasText: "Added B2B Workspace App" });
    await expect(toast).toBeVisible({ timeout: 15_000 });
    await expect(toast.getByRole("button", { name: "Undo" })).toBeVisible();

    // An agent changes the project: the template's revision is no longer the latest.
    const res = await e2eAgentOpsWithReview(project, {
      summary: "Add a notes table",
      ops: [
        {
          opId: `ov-empty-later-${RUN}`,
          type: "add_entity",
          entity: { name: "notes", workspaceScoped: true, fields: [{ name: "body", type: "text", required: true, maxLength: 200 }] },
        },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r2", { timeout: 15_000 });
    const history = toast.getByRole("link", { name: "Open History" });
    await expect(history).toBeVisible();
    await expect(toast.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await history.click();
    await expect.poll(() => path(page)).toBe(`/p/${project}/history`);
    expect(await serverRevisions(page, project)).toEqual([2, 1]);
  });

  test("Start empty leads to Bricks and lasts the session; Connect your coding agent opens the Connect an agent sheet", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    await signIn(page, `/p/${project}/overview`);
    await expect(page.locator(VIEW)).toHaveAttribute("data-state", "picker", { timeout: 15_000 });

    // Connect your coding agent (story 11.14): the Agents page's Connect an agent sheet, the one way to connect.
    await page.getByRole("button", { name: "Connect your coding agent" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/agents`);
    await expect.poll(() => new URL(page.url()).searchParams.get("connect")).toBe("1");
    const sheet = page.getByRole("dialog", { name: "Connect an agent" });
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(sheet.getByTestId("connect-agent-sheet")).toHaveAttribute("data-step", "choose");
    // Closing it leaves the Agents page without the sheet; Back returns to the picker.
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.has("connect")).toBe(false);
    await page.goto(`/p/${project}/overview`);
    await expect(page.locator(VIEW)).toHaveAttribute("data-state", "picker", { timeout: 15_000 });

    // Start empty: the empty Overview that points to Bricks, kept across a reload in this session; focus on its title.
    await page.getByRole("button", { name: "Start empty" }).click();
    const empty = page.getByTestId("overview-empty-state");
    await expect(empty).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeFocused();
    await expect(page.getByTestId("overview-templates")).toHaveCount(0);
    await expectAxeClean(page);
    await expectNoTells(page);
    await page.reload();
    await expect(empty).toBeVisible({ timeout: 15_000 });
    await empty.getByRole("button", { name: "Open Bricks" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${project}/bricks`);
  });

  test("a template list that fails and an import that is refused stay on the picker, in plain words with Details", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    let failTemplates = true;
    await page.route("**/api/templates", (route: Route) =>
      failTemplates
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "boom" } }) })
        : route.continue(),
    );
    await signIn(page, `/p/${project}/overview`);

    // The templates fail: an inline error with Try again; Start empty is still there.
    const listError = page.getByTestId("overview-templates-error");
    await expect(listError).toBeVisible({ timeout: 15_000 });
    await expect(listError).toContainText("The templates didn't load.");
    await expect(listError.getByText("Details", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start empty" })).toBeEnabled();
    await expectAxeClean(page);
    failTemplates = false;
    await listError.getByRole("button", { name: /Try again/ }).click();
    await expect(page.getByTestId("overview-templates").locator("li[data-testid^='overview-template-']")).toHaveCount(5, { timeout: 15_000 });

    // The import is refused: plain copy with Details; still the picker, and nothing was made.
    await page.route(`**/api/projects/${project}/import`, (route: Route) =>
      route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "VALIDATION_FAILED", issues: [{ code: "INVALID_REQUEST", path: "bundle", message: "The bundle is broken" }] } }),
      }),
    );
    await pickTemplate(page, "Multi-Vendor Marketplace");
    const refused = page.getByTestId("overview-template-error");
    await expect(refused).toBeVisible({ timeout: 15_000 });
    await expect(refused).toContainText("Studio didn't add Multi-Vendor Marketplace.");
    await expect(refused).toContainText("The change would leave the project broken.");
    await expect(refused.locator("details")).not.toHaveAttribute("open", "");
    await expect(refused.locator("details code")).toContainText("VALIDATION_FAILED");
    await expect(page.locator(VIEW)).toHaveAttribute("data-state", "picker");
    await expectAxeClean(page);
    await expectNoTells(page);
    expect(await serverRevisions(page, project)).toEqual([]);
  });

  test("a project with only an imported integration gets no template picker and keeps the integration", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    const res = await e2eAgentOpsWithReview(project, {
      summary: "Import API petstore",
      ops: [{ opId: `ov-empty-int-${RUN}`, type: "set_integration", app: "petstore", integration: IMPORTED_RECORD }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await signIn(page, `/p/${project}/overview`);
    await expect(page.locator(VIEW)).toHaveAttribute("data-state", "empty", { timeout: 15_000 });
    await expect(page.getByTestId("overview-empty-state")).toBeVisible();
    await expect(page.getByTestId("overview-templates")).toHaveCount(0);
    const detail = await page.request.get(`/api/projects/${project}`);
    const body = (await detail.json()) as { revision: number; state: { integrations?: Record<string, unknown> } };
    expect(Object.keys(body.state.integrations ?? {})).toEqual(["petstore"]);
    expect(body.revision).toBe(1);
  });

  test("a viewer sees the template cards disabled with the reason", async ({ browser }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    const context = await browser.newContext({ baseURL: WEB, extraHTTPHeaders: { origin: WEB } });
    const viewer = await context.newPage();
    await signIn(viewer, `/p/${project}/overview`, { email: "viewer@example.com", password: "viewerpass123" });
    const card = viewer.getByRole("button", { name: "AI Credits SaaS" });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveAttribute("aria-disabled", "true");
    const ids = ((await card.getAttribute("aria-describedby")) ?? "").split(" ");
    await expect(viewer.locator(`[id="${ids[ids.length - 1]}"]`)).toHaveText("Viewers can't apply templates. Ask an owner, admin or builder.");
    await card.click({ force: true });
    await expect(viewer.locator(VIEW)).toHaveAttribute("data-state", "picker");
    await expectNoTells(viewer);
    await context.close();
  });
});
