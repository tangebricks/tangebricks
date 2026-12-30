// Story 10.3: the turn-off sheet on the Bricks page. Turning off a brick a workflow uses and another brick needs lists
// both before confirming; Turn off opens the sheet's inline confirm step; confirming makes one revision, and one Ctrl+Z
// brings both bricks back with their settings; axe and the tells check pass with the sheet and its confirm step open;
// focus goes back to the control that opened the sheet.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function checkSheet(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);
}

/** The project's bricks and their settings, as the server holds them. */
async function serverBricks(page: Page, project: string): Promise<Array<{ id: string; config: Record<string, unknown> }>> {
  const res = await page.request.get(`/api/projects/${project}`);
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { state?: { bricks?: Array<{ id: string; config: Record<string, unknown> }> } };
  return [...(body.state?.bricks ?? [])].sort((a, b) => a.id.localeCompare(b.id));
}

test.describe("Turn-off sheet (story 10.3)", () => {
  test("turns off a brick a workflow uses and another brick needs in one revision, undone with one Ctrl+Z", async ({ page }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // The wallet (with a setting), Marketplace splits that needs it, and a workflow with its Debit step.
    const seeded = await page.request.post(`/api/projects/${project}/ops`, {
      data: {
        summary: "Seed the wallet",
        ops: [
          { opId: "s-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "s-2", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 25 } },
          { opId: "s-3", type: "enable_brick", brickId: "marketplace-splits", config: {} },
          {
            opId: "s-4",
            type: "add_workflow",
            workflow: {
              id: "wf-charge",
              name: "Charge Customer",
              nodes: [
                { id: "n-start", type: "trigger.manual", label: "Start", data: {} },
                { id: "n-debit", type: "credit-wallet.debit", label: "Debit Credits", data: { amount: 5 } },
              ],
              edges: [{ id: "e-1", source: "n-start", target: "n-debit", sourceHandle: "out", targetHandle: "in" }],
            },
          },
        ],
      },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const seededBricks = await serverBricks(page, project);

    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "app", { timeout: 15_000 });
    await expect(page.getByTestId("enabled-brick-card-credit-wallet")).toBeVisible();

    // The sheet lists the brick that needs it and the workflow that uses it, before anything is confirmed.
    await page.getByTestId("enabled-brick-disable-credit-wallet").click();
    const sheet = page.getByRole("dialog", { name: "Turn off Ledger & Credit Wallet" });
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("brick-disable-dep-marketplace-splits")).toBeVisible();
    await expect(page.getByTestId("brick-disable-wf-wf-charge")).toContainText("Charge Customer");
    await expect(page.getByTestId("brick-disable-wf-wf-charge")).toContainText("Debit Credits");
    await expect(sheet.getByRole("list", { name: "Routes" })).toContainText("/api/wallet");
    await expect(page.getByTestId("brick-disable-money")).toContainText("Ledger & Credit Wallet and Charge Customer move money.");
    await checkSheet(page);

    // Turn off asks inline, in the sheet; the confirm step passes axe and the tells too.
    const before = await revision(page);
    await page.getByTestId("brick-disable-confirm").click();
    const step = page.locator("[data-slot=sheet-confirm]");
    await expect(step).toContainText("Ctrl+Z brings it all back.");
    await checkSheet(page);
    await step.getByRole("button", { name: "Turn off 2 bricks" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(page.getByTestId("enabled-brick-card-credit-wallet")).toHaveCount(0);
    await expect(page.getByTestId("enabled-brick-card-marketplace-splits")).toHaveCount(0);
    await expect(page.getByTestId("enabled-brick-card-multi-workspace")).toBeVisible();
    // The card that opened it left In your app: focus goes to the selected tab.
    await expect(page.getByRole("tab", { name: /In your app/ })).toBeFocused();

    // One Ctrl+Z brings both back, the wallet with its setting.
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
    await expect(page.getByTestId("enabled-brick-card-credit-wallet")).toBeVisible();
    await expect(page.getByTestId("enabled-brick-card-marketplace-splits")).toBeVisible();
    expect(await serverBricks(page, project)).toEqual(seededBricks);

    // Escape leaves the confirm step first, then closes the sheet; focus goes back to the Turn off that opened it.
    await page.getByTestId("enabled-brick-disable-marketplace-splits").click();
    await page.getByTestId("brick-disable-confirm").click();
    await expect(step).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(step).toHaveCount(0);
    await expect(page.locator("[data-slot=sheet]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=sheet]")).toHaveCount(0);
    await expect(page.getByTestId("enabled-brick-disable-marketplace-splits")).toBeFocused();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
  });

  test("turning off the sign-in brick says sign-in goes back to the test sign-in; one Ctrl+Z brings the brick and sign-in back", async ({ page }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);
    const seeded = await page.request.post(`/api/projects/${project}/ops`, {
      data: {
        summary: "Seed sign-in",
        ops: [
          { opId: "i-1", type: "enable_brick", brickId: "core-auth", config: {} },
          { opId: "i-2", type: "enable_brick", brickId: "user-profile", config: {} },
          { opId: "i-3", type: "set_identity", identity: "core-auth" },
        ],
      },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const identity = async () => ((await (await page.request.get(`/api/projects/${project}`)).json()) as { state: { identity: string } }).state.identity;

    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("enabled-brick-card-core-auth")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("enabled-brick-disable-core-auth").click();
    await expect(page.getByTestId("brick-disable-identity")).toContainText("Sign-in goes back to the test sign-in.");
    await expect(page.getByTestId("brick-disable-dep-user-profile")).toBeVisible();
    const before = await revision(page);
    await page.getByTestId("brick-disable-confirm").click();
    const step = page.locator("[data-slot=sheet-confirm]");
    await expect(step).toContainText("Sign-in goes back to the test sign-in.");
    await step.getByRole("button", { name: "Turn off 2 bricks" }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    expect(await identity()).toBe("stub");

    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
    await expect(page.getByTestId("enabled-brick-card-core-auth")).toBeVisible();
    expect(await identity()).toBe("core-auth");
  });
});
