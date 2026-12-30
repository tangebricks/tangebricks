import { expect, studioTest } from "./studio-test.ts";
import { pickProject, pickTemplate } from "./shell-helpers.ts";

const test = studioTest();

// A starter template applied to an empty project keeps its layout. Story 8.9: the template goes in the way a person
// applies it, from the empty project's Overview ("What are you building?"), which applies it through the import
// endpoint as one revision; it shows up in What's in your app, and its pre-laid-out workflow renders on the canvas.
test.describe("A starter template applied from the empty project's Overview, with its layout kept", () => {
  test("an empty project shows the template picker; stripe-discord-ops applied at rev 1 fills What's in your app and the canvas", async ({ page }) => {
    await page.goto("/");

    // Sign in as owner
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    const emptyProjectSlug = `onboarding-tpl-${Date.now().toString(36).slice(-5)}`;
    const createRes = await page.request.post("/api/projects", {
      data: {
        slug: emptyProjectSlug,
        name: "Onboarding Template Test",
      },
    });
    expect(createRes.ok()).toBeTruthy();

    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, emptyProjectSlug);

    // 1. The empty project's Overview asks what you are building, with the starter templates
    await expect(page.getByRole("heading", { level: 1, name: "What are you building?" })).toBeVisible({ timeout: 15_000 });

    // 2. Apply stripe-discord-ops from its card: What's in your app lists its bricks and data table
    await pickTemplate(page, "Stripe + Discord Ops & Google Calendar Sync");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1", { timeout: 15_000 });
    // A reload reads the project from the server: what follows proves the template and its layout were stored there.
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");
    await expect(page.getByTestId("overview-contents")).toBeVisible();
    // seven bricks, five of them named, and a link to all of them
    await expect(page.getByTestId("overview-contents-bricks")).toHaveAttribute("data-count", "7");
    await expect(page.getByTestId("overview-contents-bricks").getByRole("link", { name: "View all 7 bricks" })).toBeVisible();
    await expect(page.getByTestId("overview-tables-payment_events")).toBeVisible();

    // 3. Navigate to Workflows view and verify pre-laid-out nodes render on React Flow canvas
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId("workflow-reactflow-canvas")).toBeVisible();
    await expect(page.getByTestId("canvas-node-n_stripe_webhook")).toBeVisible();
    await expect(page.getByTestId("canvas-node-n_discord_notify")).toBeVisible();

    // 4. Story 16: the operator funnel report (/api/admin/*) is for platform operators only; a signed-in project owner
    // is refused. The funnel aggregation itself is covered by apps/studio-api/test/templates-and-funnel.test.ts.
    const funnelRes = await page.request.get("/api/admin/onboarding-funnel");
    expect(funnelRes.status()).toBe(403);
  });
});
