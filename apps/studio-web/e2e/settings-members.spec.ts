// Story 11.16: the Settings page's Members section, against the e2e backend. An admin of Acme opens it from the account
// menu's Members, invites an existing user by email, and that user accepts the invite from their own account menu.
// The admin then changes their role to viewer and removes them. The owner rows are off for the admin, with the reason,
// and the last owner's are off for the owner, with theirs. A builder sees the table read-only, with the reason. Axe and
// the tells check pass.
import AxeBuilder from "@axe-core/playwright";
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eJoinOrg, e2eOwnerApi } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = "acme-saas";

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-settings]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-settings]")).toEqual([]);
}

const rowMenu = (page: Page, label: string) => page.getByRole("button", { name: `More actions for ${label}` });

test.describe("Settings, Members (story 11.16)", () => {
  test("an admin invites an existing user, who accepts; then changes their role and removes them; owners and builders see why not", async ({
    page,
    browser,
  }) => {
    test.setTimeout(240_000);
    const suffix = crypto.randomUUID().slice(0, 8);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    const admin = { email: `admin-${suffix}@example.com`, password: "adminpass123", name: "Ada Admin" };
    const builder = { email: `builder-${suffix}@example.com`, password: "builderpass123", name: "Bea Builder" };
    const joiner = { email: `joiner-${suffix}@example.com`, password: "joinerpass123", name: "Jo Joiner" };
    await e2eJoinOrg(acme!.id, admin, "admin");
    await e2eJoinOrg(acme!.id, builder, "builder");
    // The person the admin adds already has an account (their own personal org).
    const signedUp = await fetch(`${API}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: API },
      body: JSON.stringify(joiner),
    });
    expect(signedUp.ok, await signedUp.text()).toBe(true);

    // The admin opens Members from the account menu.
    await signIn(page, admin.email, admin.password);
    await page.goto(`/p/${PROJECT}/overview`);
    await page.getByTestId("account-menu-trigger").click();
    await page.getByRole("menu").getByTestId("account-members").click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${PROJECT}/settings`);
    const members = page.getByTestId("settings-members");
    await expect(members).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("sidebar-item-settings")).toHaveAttribute("aria-current", "page");

    // An owner's row is off for an admin, with the reason.
    await rowMenu(page, "member Alice Owner").click();
    for (const name of ["Change role", "Remove"]) {
      const item = page.getByRole("menuitem", { name: new RegExp(`^${name}`) });
      await expect(item).toHaveAttribute("aria-disabled", "true");
      await expect(item).toContainText("Only an owner can change or remove an owner.");
    }
    await page.keyboard.press("Escape");
    await checkPage(page);

    // Add member: an invite by email; the sheet says Studio sends no email.
    await page.getByRole("button", { name: "Add member" }).click();
    const sheet = page.getByTestId("add-member-sheet");
    await expect(sheet).toContainText("Studio doesn't send email");
    await sheet.getByTestId("add-member-email").fill(joiner.email);
    await page.getByTestId("add-member-send").click();
    await expect(sheet).toHaveCount(0, { timeout: 15_000 });
    const inviteRow = page.locator("[data-slot=table-row]").filter({ hasText: joiner.email });
    await expect(inviteRow).toContainText("Invited");
    await expect(inviteRow).not.toContainText(joiner.name);

    // The person signs in, sees the invite in their account menu, and accepts it.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const second = await context.newPage();
    await signIn(second, joiner.email, joiner.password);
    await expect(second.getByRole("button", { name: `Account: ${joiner.name}, 1 invite` })).toBeVisible({ timeout: 15_000 });
    await second.getByTestId("account-menu-trigger").click();
    await second
      .getByRole("menu")
      .getByText(/^Join /)
      .click();
    const invite = second.getByRole("dialog", { name: /^Join .*\?$/ });
    await expect(invite).toContainText("Ada Admin invited you");
    await invite.getByTestId("invite-accept").click();
    await expect(invite).toHaveCount(0, { timeout: 15_000 });
    await expect(second.locator('[data-slot="toast"]').filter({ hasText: "You joined" })).toBeVisible();
    await context.close();

    // Back with the admin: a member now, with their name. Change their role to viewer, then remove them.
    await page.reload();
    await expect(members).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    const memberRow = page.locator("[data-slot=table-row]").filter({ hasText: joiner.name });
    await expect(memberRow).toContainText("Builder");
    await rowMenu(page, `member ${joiner.name}`).click();
    await page.getByRole("menuitem", { name: /^Change role/ }).click();
    const roleDialog = page.getByRole("dialog", { name: `Change ${joiner.name}'s role` });
    await roleDialog.getByRole("combobox").click();
    await page.getByRole("option", { name: /^Viewer/ }).click();
    await roleDialog.getByTestId("role-dialog-save").click();
    await expect(memberRow).toContainText("Viewer", { timeout: 15_000 });
    await rowMenu(page, `member ${joiner.name}`).click();
    await page.getByRole("menuitem", { name: /^Remove/ }).click();
    const remove = page.getByRole("dialog", { name: new RegExp(`^Remove ${joiner.name} from `) });
    await remove.getByRole("button", { name: "Remove member" }).click();
    await expect(memberRow).toHaveCount(0, { timeout: 15_000 });
    await checkPage(page);

    // The owner: the last owner's Change role and Remove are off, with the reason.
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const owner = await ownerContext.newPage();
    await signIn(owner, "alice@example.com", "password12345");
    await owner.goto(`/p/${PROJECT}/settings?section=members`);
    await expect(owner.getByTestId("settings-members")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await rowMenu(owner, "member Alice Owner").click();
    for (const name of ["Change role", "Remove"]) {
      const item = owner.getByRole("menuitem", { name: new RegExp(`^${name}`) });
      await expect(item).toHaveAttribute("aria-disabled", "true");
      await expect(item).toContainText("An organization needs at least one owner. Make another member an owner first.");
    }
    await ownerContext.close();

    // A builder: the table read-only, with the reason, and no emails.
    const builderContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const asBuilder = await builderContext.newPage();
    await signIn(asBuilder, builder.email, builder.password);
    await asBuilder.goto(`/p/${PROJECT}/settings`);
    await expect(asBuilder.getByTestId("settings-members")).toHaveAttribute("data-state", "read-only", { timeout: 15_000 });
    await expect(asBuilder.getByTestId("settings-members-read-only")).toContainText("Builders can't manage members. Ask an owner or admin.");
    await expect(asBuilder.getByTestId("settings-members")).not.toContainText(admin.email);
    await expect(asBuilder.getByRole("button", { name: "Add member" })).toBeDisabled();
    await checkPage(asBuilder);
    await builderContext.close();
  });
});
