// Story 7.1, live: against a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), a
// reload of /p/<project>/overview is answered by the host and renders the routed Overview. Since story 7.8 the Overview
// renders in the legacy shell (the bare token-coloured frame is retired); real-urls.live.spec.ts covers every other page.
// Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
// A session check the server fails shows Retry (story 7.14 review); click it, as a visitor would.
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

test("a reload of /p/<project>/overview on the deployed Studio shows the Overview in the shell", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `tracer-${suffix}`;

  await page.goto(`/?newProject=${project}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Tracer");
  await page.getByTestId("auth-email-input").fill(`tracer-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });

  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 30_000 });

  await page.goto(`/p/${project}/overview`);
  const reload = await page.reload();
  const reloadStatus = reload?.status() ?? null;
  const reloadContentType = reload?.headers()["content-type"] ?? null;
  expect(reloadStatus).toBe(200);
  expect(reloadContentType).toContain("text/html");

  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("sidebar-item-overview")).toHaveAttribute("aria-current", "page");
  const pathname = new URL(page.url()).pathname;
  expect(pathname).toBe(`/p/${project}/overview`);

  // A deep link that is not an API path is answered with index.html too (SPA fallback), not a 404.
  const unknown = await page.request.get(`/p/${project}/no-such-page`);
  expect(unknown.status()).toBe(200);
  expect(unknown.headers()["content-type"]).toContain("text/html");

  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          project,
          reload: { path: pathname, status: reloadStatus, contentType: reloadContentType },
          shell: { visible: true, overviewVisible: true, overviewTabCurrent: true },
          spaFallback: { path: `/p/${project}/no-such-page`, status: unknown.status(), contentType: unknown.headers()["content-type"] ?? null },
        },
        null,
        2,
      )}\n`,
    );
  }
});
