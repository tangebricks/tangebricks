import { expect, studioTest } from "./studio-test.ts";
import { newProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Brick Catalog Enable/Disable & JSON-Schema Settings Inspector (Real Backend)", () => {
  test("enables bricks with transitive requires, blocks conflicts, gates experimental bricks, configures 3 distinct settings shapes in Right Dock Inspector, persists across F5 reload, and disables bricks", async ({
    page,
  }) => {
    await page.goto("/");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create a dedicated empty project for brick editing E2E. Its name is the next free "project-N": other specs add
    // projects to Acme too, so the spec reads the name it was given instead of assuming how many came before.
    const switcher = page.getByTestId("project-switcher");
    const before = (await switcher.getAttribute("data-project")) ?? "";
    await newProject(page);
    await expect(switcher).not.toHaveAttribute("data-project", before);
    await expect(switcher).toHaveAttribute("data-project", /^project-\d+$/);
    const project = (await switcher.getAttribute("data-project")) ?? "";
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    // Navigate to Bricks view
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    // Story 10.1: the catalog is its own tab; a brick turned on there shows its state on its card.
    await page.getByRole("tab", { name: /^Catalog/ }).click();
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog");

    // Verify experimental bricks are hidden by default (AD-S8)
    await expect(page.getByTestId("catalog-brick-card-scripting-sandbox")).toHaveCount(0);

    // 1. Click Turn on on credit-wallet -> the turn-on sheet (story 10.2) shows multi-workspace turning on too
    await page.getByTestId("catalog-brick-enable-credit-wallet").click();
    const enableModal = page.getByTestId("brick-enable-sheet");
    await expect(enableModal).toBeVisible();
    await expect(page.getByTestId("brick-enable-requires")).toContainText("This will also turn on: Multi-Tenant Hierarchy.");
    await expect(page.getByTestId("brick-enable-req-multi-workspace")).toContainText("Provides workspace-context");
    await expect(page.getByTestId("brick-enable-adds")).toContainText("credit_wallets");
    await expect(page.getByTestId("brick-enable-adds")).toContainText("/api/wallet");
    await expect(page.getByTestId("brick-enable-adds")).toContainText("Debit Credits");

    // The sheet is a fixed side panel over the page.
    const sheetPosition = await page.locator("[data-slot=sheet]").evaluate((el) => window.getComputedStyle(el).position);
    expect(sheetPosition).toBe("fixed");
    expect(await page.getByTestId("catalog-brick-card-credit-wallet").evaluate((el) => window.getComputedStyle(el).display)).toBe("flex");

    // Confirm enabling credit-wallet (+ multi-workspace in one atomic batch)
    await page.getByTestId("brick-enable-confirm").click();
    await expect(enableModal).toHaveCount(0);
    await expect(page.getByTestId("catalog-brick-card-multi-workspace")).not.toHaveAttribute("data-state", "off");
    await expect(page.getByTestId("catalog-brick-card-credit-wallet")).not.toHaveAttribute("data-state", "off");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

    // 2. Turn on subscription-plans, then verify conflict blocking on outbound-webhooks
    await page.getByTestId("catalog-brick-enable-subscription-plans").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-subscription-plans")).not.toHaveAttribute("data-state", "off");

    await page.getByTestId("catalog-brick-enable-outbound-webhooks").click();
    await expect(page.getByTestId("brick-enable-conflicts")).toContainText("Both mount routes under the /api/subscriptions prefix");
    await expect(page.getByTestId("brick-enable-confirm")).toBeDisabled();
    await page.getByTestId("brick-enable-cancel").click();

    // 3. Toggle Include experimental and verify explicit checkbox required for scripting-sandbox
    await page.getByTestId("bricks-experimental-toggle").click();
    await expect(page.getByTestId("catalog-brick-card-scripting-sandbox")).toBeVisible();
    await page.getByTestId("catalog-brick-enable-scripting-sandbox").click();
    await expect(page.getByTestId("brick-enable-confirm")).toBeDisabled();
    await expect(page.getByTestId("experimental-confirm-box")).toContainText("I understand this brick is experimental");
    await page.getByRole("checkbox", { name: "I understand this brick is experimental" }).click();
    await expect(page.getByTestId("brick-enable-confirm")).toBeEnabled();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-scripting-sandbox")).not.toHaveAttribute("data-state", "off");

    // 4. Turn on omnichannel-outbound and rbac-policy so we have 3 distinct settings shapes enabled
    await page.getByTestId("catalog-brick-enable-omnichannel-outbound").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-omnichannel-outbound")).not.toHaveAttribute("data-state", "off");

    await page.getByTestId("catalog-brick-enable-rbac-policy").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-rbac-policy")).not.toHaveAttribute("data-state", "off");

    // Story 10.1: the project's bricks are the In your app tab.
    await page.getByRole("tab", { name: /^In your app/ }).click();

    // 5. Configure Brick 1 (credit-wallet: integer slider with its number input + a number field with live validation).
    // Story 10.4: the brick inspector is the src/ui Inspector; edits are counted in its footer until Save.
    const inspector = page.locator("[data-slot=inspector]");
    const save = inspector.getByRole("button", { name: "Save", exact: true });
    await page.getByTestId("enabled-brick-card-credit-wallet").click();
    await expect(page.getByTestId("inspector-brick-detail")).toBeVisible();

    const creditsInput = page.getByTestId("inspector-setting-creditsPerUnit").getByRole("textbox");
    const creditsSlider = page.getByTestId("inspector-setting-creditsPerUnit").getByRole("slider");
    const minOrderInput = page.getByTestId("inspector-setting-minOrderAmount").getByRole("textbox");
    await expect(creditsInput).toBeVisible();
    await expect(creditsSlider).toBeVisible();
    expect((await minOrderInput.boundingBox())!.width).toBeGreaterThan(100);

    // Out-of-range value (0 < min 1) displays the field error after blur and keeps Save off with the reason
    await minOrderInput.fill("0");
    await minOrderInput.blur();
    await expect(page.getByTestId("inspector-setting-minOrderAmount")).toContainText("Enter a whole number from 1 to 1000000000.");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await expect(inspector).toContainText("Fix the 1 error above to save");

    // Valid values enable Save, which commits configure_brick to BlueprintDO as one revision
    await minOrderInput.fill("1");
    await creditsInput.fill("25");
    await creditsInput.press("Enter");
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");
    await save.click();
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);

    // 6. Configure Brick 2 (omnichannel-outbound: enum select)
    await page.getByTestId("enabled-brick-card-omnichannel-outbound").click();
    const channelSelect = page.getByTestId("inspector-setting-defaultChannel").getByRole("combobox");
    await expect(channelSelect).toContainText("email");
    await channelSelect.click();
    await page.getByRole("option", { name: "slack" }).click();
    await save.click();
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);

    // 7. Configure Brick 3 (rbac-policy: boolean switch)
    await page.getByTestId("enabled-brick-card-rbac-policy").click();
    const roleToggle = page.getByTestId("inspector-setting-allowCustomRoles").getByRole("switch");
    await expect(roleToggle).toHaveAttribute("aria-checked", "true");
    await roleToggle.click();
    await expect(roleToggle).toHaveAttribute("aria-checked", "false");
    await save.click();
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);

    // 8. Reload page (F5) and verify all enabled bricks and configured settings persist from BlueprintDO
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project);

    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("enabled-brick-card-credit-wallet")).toBeVisible();
    await expect(page.getByTestId("enabled-brick-card-omnichannel-outbound")).toBeVisible();
    await expect(page.getByTestId("enabled-brick-card-rbac-policy")).toBeVisible();
    await expect(page.getByTestId("enabled-brick-card-scripting-sandbox")).toBeVisible();

    // Verify persisted settings on all 3 bricks after reload
    await page.getByTestId("enabled-brick-card-credit-wallet").click();
    await expect(page.getByTestId("inspector-setting-creditsPerUnit").getByRole("textbox")).toHaveValue("25");

    await page.getByTestId("enabled-brick-card-omnichannel-outbound").click();
    await expect(page.getByTestId("inspector-setting-defaultChannel").getByRole("combobox")).toContainText("slack");

    await page.getByTestId("enabled-brick-card-rbac-policy").click();
    await expect(page.getByTestId("inspector-setting-allowCustomRoles").getByRole("switch")).toHaveAttribute("aria-checked", "false");

    // 9. Turn off scripting-sandbox via the turn-off sheet (story 10.3) and its inline confirm step, and verify removal
    await page.getByTestId("enabled-brick-disable-scripting-sandbox").click();
    await expect(page.getByRole("dialog", { name: /^Turn off/ })).toBeVisible();
    await page.getByTestId("brick-disable-confirm").click();
    await page
      .locator("[data-slot=sheet-confirm]")
      .getByRole("button", { name: /^Turn off/ })
      .click();
    await expect(page.getByTestId("enabled-brick-card-scripting-sandbox")).toHaveCount(0);
  });
});
