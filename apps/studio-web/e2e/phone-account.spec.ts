// Story 12.15 (fixes 3 and 7): on the phone, the header names the project by its name, not its slug, and the account
// menu lists the person's open invites (Join opens 11.16's dialog) and switches between their orgs. Neither edits the
// project: the page area keeps the route-tree guard's rules (no editing surface).
import { randomBytes } from "node:crypto";
import { expect, studioTest } from "./studio-test.ts";
import type { Cookie } from "@playwright/test";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { e2eOwnerApi } from "./project-token.ts";

const test = studioTest();

test.describe("phone account menu and header (story 12.15)", () => {
  let cookies: Cookie[];
  let project: string;
  let otherOrgId: string;
  let otherProject: string;
  let inviteId: string;

  test.beforeAll(async ({ browser }, testInfo) => {
    const { baseURL, extraHTTPHeaders } = testInfo.project.use;
    const context = await browser.newContext({ baseURL, extraHTTPHeaders });
    try {
      const request = context.request;
      const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
      const email = `phone-acct-${id}@example.com`;
      const password = "phonepassword123";
      expect((await request.post("/api/auth/sign-up/email", { data: { name: "Phone Account", email, password } })).ok()).toBe(true);
      expect((await request.post("/api/auth/sign-in/email", { data: { email, password } })).ok()).toBe(true);
      const makeOrg = async (name: string, slug: string) => {
        const res = await request.post("/api/orgs", { data: { name, slug } });
        expect(res.ok(), await res.text()).toBe(true);
        return ((await res.json()) as { org: { id: string } }).org.id;
      };
      const orgId = await makeOrg("Phone Home Org", `pa-home-${id}`);
      otherOrgId = await makeOrg("Phone Other Org", `pa-other-${id}`);
      project = `pa-${id}`;
      otherProject = `pa-other-${id}`;
      expect((await request.post(`/api/orgs/${orgId}/projects`, { data: { project } })).ok()).toBe(true);
      expect((await request.post(`/api/orgs/${otherOrgId}/projects`, { data: { project: otherProject } })).ok()).toBe(true);
      // The project's name lives in its blueprint (as a template's does); no display name is set in Settings.
      const named = await request.post(`/api/projects/${project}/ops`, {
        data: {
          author: { type: "human", id: "phone" },
          summary: "Name the project",
          ops: [{ opId: "n-1", type: "set_metadata", metadata: { displayName: "Invoice Desk" } }],
        },
      });
      expect(named.ok(), await named.text()).toBe(true);
      // The Acme owner invites them to Acme Org.
      const invited = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(await acmeOrgId())}/members`, { email, role: "viewer" });
      expect(invited.status).toBe(202);
      inviteId = String((invited.body.invite as { id: string }).id);
      cookies = (await context.storageState()).cookies;
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.context().addCookies(cookies);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("the header names the project; the menu has the invite and the org switch; Join answers the invite", async ({ page }) => {
    await page.goto(`/p/${project}/overview`);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-header-title")).toHaveText("Invoice Desk");

    await page.getByTestId("phone-account-trigger").click();
    const invite = page.getByTestId(`phone-account-invite-${inviteId}`);
    await expect(invite).toContainText("Join Acme Org");
    await expect(page.getByTestId(`phone-account-org-${otherOrgId}`)).toBeVisible();
    await expectNoHorizontalOverflow(page, "phone account menu");
    await expectAxeClean(page, "phone account menu with invites");

    await invite.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expectAxeClean(page, "invite dialog on the phone");
    await dialog.getByTestId("invite-accept").click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    // The dialog is the shell's, outside the page area: the page itself never shows an editing surface.
    await expectNoEditingSurface(page, "phone page after answering");
    await page.getByTestId("phone-account-trigger").click();
    await expect(page.getByTestId(`phone-account-invite-${inviteId}`)).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("switching org opens that org's project", async ({ page }) => {
    await page.goto(`/p/${project}/overview`);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("phone-account-trigger").click();
    await page.getByTestId(`phone-account-org-${otherOrgId}`).click();
    await expect(page).toHaveURL(new RegExp(`/p/${otherProject}/overview`), { timeout: 15_000 });
    await expect(page.getByTestId("phone-header-title")).toHaveText(otherProject);
  });
});

async function acmeOrgId(): Promise<string> {
  const res = await e2eOwnerApi("/api/orgs", undefined, "GET");
  const orgs = (res.body.orgs ?? []) as Array<{ id: string; name: string }>;
  const acme = orgs.find((o) => o.name === "Acme Org");
  if (!acme) throw new Error("no Acme Org");
  return acme.id;
}
