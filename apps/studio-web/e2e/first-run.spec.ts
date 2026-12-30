// Story 13.2 (audit P0-1, P0-2, P0-3, P1-26): a brand-new user's first run, through the UI against the local stack
// (real Better Auth and STUDIO_DB; deploys go to the local fake deploy client). Sign up; the first screen says there is
// no project yet, with one next step and no placeholder slug; name the project (its address previewed, a taken name
// refused in words); the project opens on its empty Overview with the templates; the first Deploy, with no Cloudflare
// account (once a template is in: story 13.7 keeps Deploy disabled on an empty project), opens the redesigned sandbox sheet (no old modal, no unmeasured claims), Esc closes it, and Connect Cloudflare
// leads to the Connect Cloudflare sheet. Axe, the tells and no sideways scroll at 1440 and at 390 (where the phone first
// says to use a computer, then the desktop view runs the same path).
import { randomBytes } from "node:crypto";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const OLD_MODAL_WORDS = ["Deploy Your Backend", "in seconds", "lock-in", "BYOC", "sandbox.projectx.dev", "unselected-project", "still loading"];

async function signUp(page: Page, tag: string): Promise<string> {
  const id = `${tag}-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 15_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Nina Newcomer");
  await page.getByTestId("auth-email-input").fill(`first-run-${id}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(10).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  return id;
}

async function expectNoTells(page: Page, scope: string, label: string) {
  const findings = await measureTells(page, scope);
  expect(countTells(findings), `${label}: ${findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")}`).toEqual({});
}

/**
 * No sideways scroll. At 1440 and on the phone screen, for the whole page. In the desktop view chosen at 390 the
 * desktop top bar is wider than the window (its controls have minimum widths; a later story), so there the layer this
 * story adds (the dialog, the sheet) must fit the window and not scroll sideways itself.
 */
async function expectNoOverflow(page: Page, label: string, layer: string | null) {
  if (!layer || (page.viewportSize()?.width ?? 0) >= 1024) {
    await expectNoHorizontalOverflow(page, label);
    return;
  }
  const box = await page
    .locator(layer)
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, scroll: el.scrollWidth, client: el.clientWidth, width: window.innerWidth };
    });
  expect(box.left, `${label}: the layer starts off-screen`).toBeGreaterThanOrEqual(0);
  expect(box.right, `${label}: the layer ends off-screen (${box.right}px in ${box.width}px)`).toBeLessThanOrEqual(box.width);
  expect(box.scroll, `${label}: the layer scrolls sideways`).toBeLessThanOrEqual(box.client);
}

async function expectClean(page: Page, label: string, scope = "body") {
  await expectAxeClean(page, label);
  await expectNoOverflow(page, label, scope === "body" ? null : scope);
  await expectNoTells(page, scope, label);
  const text = (await page.locator("body").textContent()) ?? "";
  for (const words of OLD_MODAL_WORDS) expect(text, `${label}: "${words}"`).not.toContain(words);
}

/** From the no-project shell: name the project, then the first Deploy up to the Connect Cloudflare sheet. */
async function nameProjectAndDeploy(page: Page, id: string, label: string) {
  const shell = page.getByTestId("studio-shell");
  await expect(shell).toBeVisible({ timeout: 15_000 });

  // 1. The first screen: no project, said plainly, with one next step.
  await expect(page.getByTestId("project-switcher-name")).toHaveText("No project yet");
  await expect(page.getByTestId("env-chip")).toHaveCount(0);
  await expect(page.getByTestId("deploy-button")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("studio-topbar")).toContainText("Name a project first to deploy it.");
  const view = page.getByTestId("view-overview");
  await expect(view).toHaveAttribute("data-state", "no-project");
  await expect(view).toContainText("Name your first project");
  await expectAxeClean(page, `${label}: no project`);
  if ((page.viewportSize()?.width ?? 0) >= 1024) await expectClean(page, `${label}: no project`);

  // 2. Name the project: the address follows the name; a name that can't be used says why; Create project makes it.
  await view.getByRole("button", { name: "Name your project" }).click();
  const dialog = page.getByRole("dialog", { name: "Name your project" });
  await expect(dialog).toBeVisible();
  const input = page.getByTestId("new-project-name-input");
  await expect(input).toBeFocused();
  await page.getByTestId("new-project-create").click();
  await expect(dialog).toContainText("Type a name for the project.");
  await input.fill("Default");
  await expect(dialog).toContainText("The address default is reserved. Choose another name.");
  const name = `Invoice tool ${id}`;
  const slug = `invoice-tool-${id}`.toLowerCase();
  await input.fill(name);
  await expect(page.getByTestId("new-project-slug")).toHaveText(`/p/${slug}`);
  await expectClean(page, `${label}: name step`, '[data-slot="dialog"]');
  await page.getByTestId("new-project-create").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  // 3. The project opens on its empty Overview, under its name, with the templates.
  await expect(page).toHaveURL(new RegExp(`/p/${slug}/overview`), { timeout: 30_000 });
  await expect(page.getByTestId("project-switcher-name")).toHaveText(name);
  // (At 390 the desktop view squeezes the main area to nothing beside the sidebar, so there it is only present.)
  const templates = page.getByTestId("overview-templates");
  if ((page.viewportSize()?.width ?? 0) >= 1024) await expect(templates).toBeVisible({ timeout: 15_000 });
  else await expect(templates).toBeAttached({ timeout: 15_000 });

  // Story 13.7 (audit P2-21): an empty project has nothing to deploy, so Deploy is disabled and says what to do.
  await expect(page.getByTestId("deploy-button")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("studio-topbar")).toContainText("Start from a template or turn on a brick to deploy.");
  // A template goes in; then Deploy can run.
  // (At 390 the squeezed main area hides the cards, so there the card's button is pressed without a pointer.)
  const firstTemplate = templates.locator('[data-slot="card-open"]').first();
  if ((page.viewportSize()?.width ?? 0) >= 1024) await firstTemplate.click();
  else await firstTemplate.dispatchEvent("click");
  await expect(page.getByTestId("deploy-button")).not.toHaveAttribute("aria-disabled", "true", { timeout: 30_000 });

  // 4. The first Deploy: no Cloudflare account, so the redesigned sandbox sheet, which says why. Esc closes it.
  await page.getByTestId("deploy-button").click();
  const sheet = page.getByTestId("deploy-plan-sheet");
  await expect(sheet).toHaveAttribute("data-env", "sandbox", { timeout: 15_000 });
  await expect(page.getByTestId("deploy-plan-no-account")).toContainText("No Cloudflare account is connected");
  await expect(page.getByTestId("zero-credential-deploy-modal")).toHaveCount(0);
  await expectClean(page, `${label}: first deploy`, '[data-slot="sheet"]');
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("deploy-button")).toBeFocused();

  // 5. Deploy again, then Connect Cloudflare: Connections, with the Connect Cloudflare sheet open.
  await page.getByTestId("deploy-button").click();
  await expect(sheet).toHaveAttribute("data-env", "sandbox", { timeout: 15_000 });
  await page.getByTestId("deploy-plan-connect-cloudflare").click();
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/p/${slug}/connections`));
  const connect = page.getByRole("dialog", { name: "Connect Cloudflare" });
  await expect(connect).toBeVisible({ timeout: 15_000 });
  await expect(connect.getByText("1. Create a token")).toBeVisible();
  await expectAxeClean(page, `${label}: connect Cloudflare`);
  await expectNoOverflow(page, `${label}: connect Cloudflare`, '[data-slot="sheet"]');
}

test.describe("Story 13.2: first project and first deploy", () => {
  test("at 1440: sign up, the honest no-project screen, name the project, first Deploy to Connect Cloudflare", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const id = await signUp(page, "d");
    await nameProjectAndDeploy(page, id, "1440");
  });

  test("at 390: the phone says to use a computer; the desktop view then runs the same first run", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const id = await signUp(page, "p");
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-header-title")).toHaveText("No project yet");
    await expect(page.locator("body")).toContainText("Open Studio on a computer to start your first project.");
    await expectClean(page, "390: phone, no project");
    await page.getByTestId("phone-use-desktop").click();
    await nameProjectAndDeploy(page, id, "390");
  });
});
