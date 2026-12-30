// Story 13.6: errors, session expiry and focus, in the browser against the e2e backend. A session that ends mid-use
// sends the person to sign-in and, once signed in, back to the page they were on; a route that keeps answering 401
// while the session is fine never loops through sign-in. A failed role change keeps its toast until dismissed and
// Retry sends it again. After the Change role dialog and the Remove confirm close, focus is back on the row's menu
// button, and after a confirmed Remove takes the row away it stays in the table. A viewer opens the Inbox from
// Overview's Review.
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eJoinOrg, e2eOwnerApi } from "./project-token.ts";

const test = studioTest();

const ALICE = { email: "alice@example.com", password: "password12345" };
const VIEWER = { email: "viewer@example.com", password: "viewerpass123" };
const PROJECT = "acme-saas";

async function signInHere(page: Page, who: { email: string; password: string }) {
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
}

async function signInThrough(page: Page, url: string, who = ALICE) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 15_000 });
  await signInHere(page, who);
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

const rowMenu = (page: Page, label: string) => page.getByRole("button", { name: `More actions for ${label}` });

test.describe("Errors, session expiry and focus (story 13.6)", () => {
  test("a session that ends mid-use goes to sign-in, says why, and comes back to the page", async ({ page }) => {
    await signInThrough(page, `/p/${PROJECT}/history`);
    // The session ends (the server no longer knows the cookie): the next request answers 401. A background poll may
    // get there before the click, while the page is still History; either way the person returns to where they were.
    await page.context().clearCookies();
    await page
      .getByTestId("sidebar-item-overview")
      .click({ timeout: 5_000 })
      .catch(() => {});
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe("/sign-in");
    const redirect = new URL(page.url()).searchParams.get("redirect") ?? "";
    expect(redirect).toMatch(new RegExp(`^/p/${PROJECT}/(overview|history)`));
    await expect(page.getByTestId("session-ended")).toContainText("Your session ended.");

    await signInHere(page, ALICE);
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(new URL(redirect, page.url()).pathname);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("session-ended")).toHaveCount(0);
  });

  test("a route that answers 401 while the session is fine stays on the page (no loop through sign-in)", async ({ page }) => {
    await signInThrough(page, `/p/${PROJECT}/overview`);
    let refused = 0;
    await page.route(new RegExp(`/api/projects/${PROJECT}/.+`), (route) => {
      refused += 1;
      return route.fulfill({ status: 401, contentType: "application/json", body: '{"error":{"code":"UNAUTHORIZED","message":"no"}}' });
    });
    await page.getByTestId("sidebar-item-history").click();
    await expect.poll(() => refused, { timeout: 15_000 }).toBeGreaterThan(0);
    // Long enough for a check and a redirect to have happened, were there going to be one.
    await page.waitForTimeout(2_000);
    expect(new URL(page.url()).pathname).toBe(`/p/${PROJECT}/history`);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
  });

  test("a failed role change keeps its toast with Retry; focus returns to the row's menu after each dialog", async ({ page }) => {
    test.setTimeout(120_000);
    const suffix = crypto.randomUUID().slice(0, 8);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    const member = { email: `focus-${suffix}@example.com`, password: "focuspass123", name: `Fay Focus ${suffix}` };
    await e2eJoinOrg(acme!.id, member, "builder");

    await signInThrough(page, `/p/${PROJECT}/settings`);
    const members = page.getByTestId("settings-members");
    await expect(members).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    const memberRow = page.locator("[data-slot=table-row]").filter({ hasText: member.name });
    const menu = rowMenu(page, `member ${member.name}`);

    // The role change fails once with a 503: the dialog closes, focus is back on the row's menu, the toast stays.
    let failNext = true;
    await page.route(/\/api\/orgs\/[^/]+\/members\/[^/]+$/, (route) => {
      if (route.request().method() !== "GET" && failNext) {
        failNext = false;
        return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"code":"INTERNAL","message":"down"}}' });
      }
      return route.continue();
    });
    await menu.click();
    await page.getByRole("menuitem", { name: /^Change role/ }).click();
    const roleDialog = page.getByRole("dialog", { name: `Change ${member.name}'s role` });
    await roleDialog.getByRole("combobox").click();
    await page.getByRole("option", { name: /^Viewer/ }).click();
    await roleDialog.getByTestId("role-dialog-save").click();
    await expect(roleDialog).toHaveCount(0, { timeout: 15_000 });
    await expect(menu).toBeFocused();
    const toast = page.locator('[data-slot="toast"]').filter({ has: page.getByRole("button", { name: "Retry" }) });
    await expect(toast).toBeVisible();
    // Past the 5s a success toast lasts: still there.
    await page.waitForTimeout(7_000);
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: "Retry" }).click();
    await expect(memberRow).toContainText("Viewer", { timeout: 15_000 });
    await expect(toast).toHaveCount(0);

    // The Remove confirm, cancelled: focus is back on the row's menu.
    await menu.click();
    await page.getByRole("menuitem", { name: /^Remove/ }).click();
    const remove = page.getByRole("dialog", { name: new RegExp(`^Remove ${member.name} from `) });
    await remove.getByRole("button", { name: "Cancel" }).click();
    await expect(remove).toHaveCount(0);
    await expect(menu).toBeFocused();

    // Remove, confirmed: the row (and its menu) goes once the server agrees; focus stays in the table, not on <body>.
    await menu.click();
    await page.getByRole("menuitem", { name: /^Remove/ }).click();
    await remove.getByRole("button", { name: "Remove member" }).click();
    await expect(memberRow).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-testid=settings-members]") !== null), { timeout: 5_000 }).toBe(true);
  });

  test("a viewer opens the Inbox from Overview's Review", async ({ page }) => {
    await page.route(`**/api/projects/${PROJECT}/proposals*`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: {
              proposals: [
                {
                  proposalId: "prop_viewer_review",
                  project: PROJECT,
                  baseRev: 0,
                  actor: { type: "agent", id: "claude-viewer", client: "Claude Desktop" },
                  ops: [],
                  summary: "Rename a step",
                  status: "pending",
                  diff: null,
                  proposedState: null,
                  proposedReadiness: { ready: true, needs: [] },
                  createdAt: new Date().toISOString(),
                },
              ],
            },
          })
        : route.continue(),
    );
    await signInThrough(page, `/p/${PROJECT}/overview`, VIEWER);
    const review = page.getByTestId("overview-next-action");
    await expect(review).toHaveText(/^Review 1 item/, { timeout: 15_000 });
    await expect(review).toBeEnabled();
    await review.click();
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(`/p/${PROJECT}/inbox`);
  });
});
