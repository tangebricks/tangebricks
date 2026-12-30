// Story 7.1's tracer, updated in 7.8: TanStack Router serves the Overview at /p/$project/overview, now inside today's
// legacy shell (the bare token frame is retired). Every page has a URL of its own; real-urls.spec.ts covers the rest.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";

const test = studioTest();

async function signInOnAuthScreen(page: Page) {
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
}

async function signInAsAlice(page: Page) {
  await page.goto("/");
  await signInOnAuthScreen(page);
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

test.describe("Overview route", () => {
  test("a reload of /p/<project>/overview shows the Overview in the shell", async ({ page }) => {
    await signInAsAlice(page);
    await page.goto("/p/acme-saas/overview");
    await page.reload();

    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("sidebar-item-overview")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas");
    expect(new URL(page.url()).pathname).toBe("/p/acme-saas/overview");

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
  });

  test("a signed-out deep link shows sign-in, then that project's Overview", async ({ page }) => {
    await page.goto("/p/acme-saas/overview");
    await expect(page).toHaveURL(/\/sign-in\?redirect=/);
    await signInOnAuthScreen(page);

    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
    expect(new URL(page.url()).pathname).toBe("/p/acme-saas/overview");
    await expect.poll(() => page.evaluate(() => window.__STUDIO_STORE__?.getState().activeProjectId)).toBe("acme-saas");
  });

  test("an unknown project shows a plain message and fetches nothing in a loop", async ({ page }) => {
    await signInAsAlice(page);
    const requests: string[] = [];
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith("/api/")) requests.push(req.url());
    });

    await page.goto("/p/nope/overview");
    await expect(page.getByTestId("not-found-page")).toHaveAttribute("data-not-found", "project");
    await expect(page.getByTestId("not-found-page")).toContainText("Project not found");
    await expect(page.getByTestId("view-overview")).toHaveCount(0);
    await expect(page.getByTestId("not-found-home-link")).toBeVisible();

    await page.waitForTimeout(1_500);
    const settled = requests.length;
    await page.waitForTimeout(2_000);
    expect(requests.length).toBe(settled);
    expect(requests.filter((url) => url.includes("/api/projects/nope"))).toEqual([]);
  });

  test("an Overview link to another page opens that page's own URL", async ({ page }) => {
    await signInAsAlice(page);
    await page.goto("/p/acme-saas/overview");
    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });

    // Story 8.8: What's in your app links each brick to its own page.
    const brick = page.getByTestId("overview-contents-bricks").locator('a[href*="/bricks/"]').first();
    const brickId = decodeURIComponent(((await brick.getAttribute("href")) ?? "").split("/bricks/")[1] ?? "");
    await brick.click();
    await expect(page.getByTestId("sidebar-item-bricks")).toHaveAttribute("aria-current", "page");
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/acme-saas/bricks/${brickId}`);
  });

  test("a failed project load shows a plain error with a retry that loads it", async ({ page }) => {
    await signInAsAlice(page);
    let failing = true;
    await page.route(
      (url) => url.pathname === "/api/projects/acme-saas",
      async (route) => {
        if (failing && route.request().method() === "GET") {
          await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "BOOM", message: "boom" } }) });
        } else {
          await route.continue();
        }
      },
    );
    // The project WebSocket's catch-up also rebuilds the state; keep it silent so only the HTTP load decides.
    await page.routeWebSocket(/\/api\/projects\/acme-saas\/ws/, () => {});
    await page.goto("/p/acme-saas/overview");

    const error = page.getByTestId("project-load-error");
    await expect(error).toBeVisible({ timeout: 15_000 });
    // Story 13.1: the load failure is the shared ErrorState with a plain sentence.
    await expect(error).toContainText("Studio couldn't load acme-saas.");

    failing = false;
    await page.getByTestId("project-load-retry").click();
    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
  });

  test("an old /?nav=data link redirects to the data page's URL", async ({ page }) => {
    await signInAsAlice(page);
    const topbarHeight = await page.getByTestId("studio-topbar").evaluate((el) => el.getBoundingClientRect().height);
    expect(topbarHeight).toBe(52);

    await page.goto("/?nav=data");
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("sidebar-item-data")).toHaveAttribute("aria-current", "page");
    await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/p\/[^/]+\/data/);
    expect(new URL(page.url()).searchParams.get("nav")).toBeNull();
  });
});
