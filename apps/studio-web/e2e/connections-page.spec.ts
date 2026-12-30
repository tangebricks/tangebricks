// Story 11.10: the Connections page on the new shell, against the e2e backend. A new project with core-auth opens at
// /p/$project/connections on its three sections: the Cloudflare account, the secrets and the app connections, with no
// "Case B" widget, environment cards or deploy history (Deploys has those). A secret is added through the sheet and
// bound to core-auth (its used-by chip opens the brick), then rotated. Slack is connected with OAuth: the sheet waits
// ("Check again" says it is not connected yet) until the OAuth callback fixture (`studio_local_code_*`) runs and the
// connections API lists it; it is then tested and deleted. A viewer sees the lock and the reason and nothing that changes
// anything. Axe and the tells check run on the page.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Browser, Page } from "@playwright/test";
import { e2eOwnerApi } from "./project-token.ts";
import { currentProject, newProject } from "./shell-helpers.ts";
import { ownOAuthClient } from "./oauth-client.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const CANARY = "sk_live_e2e_connections_page_4417";
const ROTATED = "sk_live_e2e_connections_rotated_9902";

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-connections]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-connections]")).toEqual([]);
}

async function asViewer(browser: Browser, path: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const viewer = await context.newPage();
  await signIn(viewer, "viewer@example.com", "viewerpass123");
  await viewer.goto(path);
  return { viewer, close: () => context.close() };
}

test.describe("Connections page (story 11.10)", () => {
  test("adds and rotates a secret, connects Slack only once the API lists it, and shows a viewer the lock", async ({ page, browser }) => {
    test.setTimeout(180_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);
    const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Core auth for the Connections page",
      ops: [{ opId: "c-auth", type: "enable_brick", brickId: "core-auth", config: {} }],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);

    await page.goto(`/p/${project}/connections`);
    const view = page.getByTestId("view-connections");
    await expect(view).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("sidebar-item-connections")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("cloudflare-account")).toBeVisible();
    await expect(page.getByTestId("secrets-section")).toBeVisible();
    await expect(page.getByTestId("app-connections")).toBeVisible();
    // Case B, the environment cards and the deploy history are gone from Connections.
    expect(
      await page.locator("[data-testid^=case-b-], [data-testid^=env-drift-card-], [data-testid^=deployment-row-], [data-testid^=open-deploy-plan-]").count(),
    ).toBe(0);

    // Add a secret, bound to core-auth's BETTER_AUTH_SECRET
    await page.getByTestId("add-secret-button").click();
    await expect(page.getByTestId("secret-sheet")).toBeAttached();
    await page.getByTestId("secret-label-input").fill("Core auth secret");
    await expect(page.getByTestId("secret-handle-input")).toHaveValue("sec_core_auth_secret");
    await page.getByTestId("secret-app-input").fill("core-auth");
    await page.getByTestId("secret-value-input").fill(CANARY);
    await page.getByRole("combobox", { name: "Use it in" }).click();
    await page.getByRole("option", { name: "Brick core-auth: BETTER_AUTH_SECRET" }).click();
    await page.getByTestId("secret-sheet-submit").click();
    await expect(page.getByTestId("secret-sheet")).toHaveCount(0);

    const row = page.getByTestId("secret-row-sec_core_auth_secret");
    await expect(row).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_core_auth_secret")).toHaveText("••••4417");
    // A typed secret is "Saved": Studio holds it, nothing has signed in with it
    await expect(page.getByTestId("secret-status-sec_core_auth_secret")).toHaveText("Saved");
    await expect(page.getByTestId("secret-used-by-target-sec_core_auth_secret-core-auth")).toHaveText("Brick core-auth");

    // Rotate: the handle stays, the key hint follows the new value
    await page.getByTestId("secret-rotate-sec_core_auth_secret").click();
    await expect(page.getByTestId("secret-handle-input")).toBeDisabled();
    await page.getByTestId("secret-value-input").fill(ROTATED);
    await page.getByTestId("secret-sheet-submit").click();
    await expect(page.getByTestId("secret-key-hint-sec_core_auth_secret")).toHaveText("••••9902");

    // Check the saved value: Studio reads it back; the status stays "Saved", never "Connected"
    await expect(page.getByTestId("secret-test-sec_core_auth_secret")).toHaveText("Check the saved value");
    await page.getByTestId("secret-test-sec_core_auth_secret").click();
    await expect(row).toContainText("Saved value read just now");
    await expect(page.getByTestId("secret-status-sec_core_auth_secret")).toHaveText("Saved");
    await expect(row).not.toContainText("Connected");

    // Connect Slack with OAuth: the sheet waits until the API lists the connection
    await ownOAuthClient(page, project, "slack", "PUT");
    await page.getByTestId("connect-app-button").click();
    await page.getByTestId("connect-app-slack").click();
    const link = page.getByTestId("oauth-continue-link");
    await expect(link).toHaveText(/Continue to Slack/);
    await expect(link).toHaveAttribute("target", "_blank");
    const authorizeUrl = new URL((await link.getAttribute("href")) ?? "");
    const state = authorizeUrl.searchParams.get("state") ?? "";
    expect(state).toMatch(/^st_/);

    await page.getByTestId("oauth-check-again").click();
    await expect(page.getByTestId("oauth-still-waiting")).toContainText("Slack isn't connected yet");
    await expect(page.getByTestId("app-connection-row-sec_slack_oauth")).toHaveCount(0);

    // Slack stands in as a page of another site that sends the browser back, so only a real return trip carries the session.
    await page.context().route("https://slack.com/**", (route) => {
      const asked = new URL(route.request().url());
      const back = new URL(asked.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("state", asked.searchParams.get("state") ?? "");
      back.searchParams.set("code", "studio_local_code_e2e_1110");
      return route.fulfill({ contentType: "text/html", body: `<script>location.href = ${JSON.stringify(back.toString())}</script>` });
    });
    const opened = page.context().waitForEvent("page");
    await link.click();
    const tab = await opened;
    await expect(tab.getByRole("heading")).toHaveText("Slack is connected");
    await tab.close();

    await page.getByTestId("oauth-check-again").click();
    await expect(page.getByTestId("oauth-connected")).toContainText("Slack is connected");
    // The callback alone recorded the sign-in, after the start
    const listed = await page.evaluate(async (slug) => {
      const res = await fetch(`/api/projects/${slug}/connections`, { credentials: "include" });
      const body = (await res.json()) as { connections: Array<{ ref: string; authorizedAt: string | null }> };
      return body.connections.find((c) => c.ref === "sec_slack_oauth")?.authorizedAt ?? null;
    }, project);
    expect(listed).toBeTruthy();
    await page.getByTestId("oauth-done").click();
    await expect(page.getByTestId("connect-app-sheet")).toHaveCount(0);
    await expect(page.getByTestId("app-connection-status-sec_slack_oauth")).toHaveText("Connected");
    // An app connection, not a secret
    await expect(page.getByTestId("secret-row-sec_slack_oauth")).toHaveCount(0);

    await page.getByTestId("app-connection-test-sec_slack_oauth").click();
    await expect(page.getByTestId("app-connection-status-sec_slack_oauth")).toHaveText("Connected");
    await expect(page.getByTestId("app-connection-row-sec_slack_oauth")).toContainText("Checked just now");

    await checkPage(page);

    // A viewer of the project: the lock and the reason, the lists, and no action that changes anything.
    const { viewer, close } = await asViewer(browser, `/p/${project}/connections`);
    await expect(viewer.getByTestId("view-connections")).toBeVisible({ timeout: 15_000 });
    await expect(viewer.getByTestId("connections-read-only")).toHaveText("Viewers can't change secrets. Ask an owner, admin or builder.");
    await expect(viewer.getByTestId("secret-row-sec_core_auth_secret")).toBeVisible();
    await expect(viewer.getByTestId("app-connection-row-sec_slack_oauth")).toBeVisible();
    expect(
      await viewer
        .locator(
          [
            "add-secret-button",
            "connect-app-button",
            "connect-cloudflare-button",
            "cloudflare-recheck-button",
            "cloudflare-replace-token-button",
            "cloudflare-disconnect-button",
          ]
            .map((id) => `[data-testid=${id}]`)
            .concat(["[data-testid^=secret-test-]", "[data-testid^=secret-rotate-]", "[data-testid^=secret-delete-]", "[data-testid^=app-connection-test-]"])
            .concat(["[data-testid^=app-connection-reauthorize-]", "[data-testid^=app-connection-delete-]", "[data-testid^=connection-request-connect-]"])
            .join(", "),
        )
        .count(),
    ).toBe(0);
    await checkPage(viewer);
    await close();

    // Delete the connection: a dialog first, then the row is gone once the API answers
    await page.getByTestId("app-connection-delete-sec_slack_oauth").click();
    await expect(page.getByTestId("confirm-delete-connection")).toBeVisible();
    await page.getByTestId("confirm-delete-connection").click();
    await expect(page.getByTestId("app-connection-row-sec_slack_oauth")).toHaveCount(0);

    // The used-by chip opens the brick
    await page.getByTestId("secret-used-by-target-sec_core_auth_secret-core-auth").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/bricks/core-auth`));

    // Nothing typed is in the page
    const html = await page.content();
    expect(html).not.toContain(CANARY);
    expect(html).not.toContain(ROTATED);
  });
});
