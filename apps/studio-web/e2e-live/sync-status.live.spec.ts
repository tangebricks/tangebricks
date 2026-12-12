// Story 7.9, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), the
// project WebSocket is routed through Playwright to the real server. Dropping it (and refusing the reconnects) shows the
// environment chip's Offline marker and the offline banner within 5 seconds (the API is failed at the network level at the
// same time: under the review's model a socket drop alone is not offline while the server still answers HTTP); letting it through again clears both. A
// blip (closed and reopened at once) shows nothing. Axe passes on the bar and the banner. Runs only when STUDIO_LIVE_URL
// is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/sync-status.live.spec.ts
//
// Set STUDIO_LIVE_SYNC_RESULT to a file path to have the run's observations written there as JSON (the host is not in
// it). The production build has no store hook, so every check reads the page, as a visitor would. studio-api's known
// intermittent 5xx answers are answers, not offline, so they never show the banner; a session check that fails shows
// Retry (story 7.14 review), which this spec clicks and counts.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page, WebSocketRoute } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });

interface Row {
  row: string;
  result: string;
}

async function axeViolations(page: Page, include: string): Promise<string[]> {
  const axe = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

test("the sync status on the deployed Studio: a dropped project socket shows Offline and the banner, the reconnect clears them", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `sync-${suffix}`;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });
  const retries = retryWhenUnreachable(page);
  let seen5xx = 0;
  page.on("response", (res) => {
    if (res.url().includes("/api/") && res.status() >= 500) seen5xx += 1;
  });

  // The project socket goes through Playwright to the real server; `refuse` closes each new one before it opens.
  const socket = { mode: "through" as "through" | "refuse", open: [] as WebSocketRoute[], attempts: 0 };
  await page.routeWebSocket(/\/api\/projects\/[^/]+\/ws/, (ws) => {
    socket.attempts += 1;
    if (socket.mode === "refuse") {
      ws.close({ code: 1011, reason: "live test: refused" });
      return;
    }
    ws.connectToServer();
    socket.open.push(ws);
  });
  // An outage also fails the API at the network level: a dropped socket alone is not offline while the server answers.
  const OUTAGE = /\/api\/(?!auth\/)/;
  const drop = async () => {
    for (const ws of socket.open.splice(0)) await ws.close({ code: 1006, reason: "live test: dropped" });
  };

  // Sign up and create a project.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Sync Status");
  await page.getByTestId("auth-email-input").fill(`sync-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expect
    .poll(
      retrying(page, () => new URL(page.url()).pathname),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/overview`);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project);

  // Connected and saved: the chip says nothing more, no banner, no sync item in the legacy page toolbar.
  const chip = page.getByTestId("env-chip");
  const banner = page.getByTestId("offline-banner");
  await expect.poll(() => socket.open.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(chip).toHaveAttribute("data-sync", "saved");
  await expect(page.getByTestId("sync-status-marker")).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId("sync-status-chip")).toHaveCount(0);
  record("connected", 'project socket open through the route; chip data-sync="saved", no marker, no banner, no sync item in the legacy page toolbar');

  // A blip: the server side closes the socket, the reconnect goes through; nothing shows.
  await page.evaluate(() => {
    const w = window as unknown as { __offlineSeen?: boolean };
    w.__offlineSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="offline-banner"], [data-sync="offline"]')) w.__offlineSeen = true;
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-sync"] });
  });
  const blipAttempts = socket.attempts;
  await drop();
  await expect.poll(() => socket.open.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(6_000);
  const blipSeen = await page.evaluate(() => Boolean((window as unknown as { __offlineSeen?: boolean }).__offlineSeen));
  expect(blipSeen).toBe(false);
  record(
    "blip",
    `socket closed by the server side and reopened (${socket.attempts - blipAttempts} reconnect); over 6s neither the Offline marker nor the banner appeared`,
  );

  // A drop: closed, every reconnect refused. Offline marker and banner within 5s.
  socket.mode = "refuse";
  await page.route(OUTAGE, (route) => route.abort("internetdisconnected"));
  const dropAttempts = socket.attempts;
  const started = Date.now();
  await drop();
  await expect(chip).toHaveAttribute("data-sync", "offline", { timeout: 5_000 });
  await expect(banner).toBeVisible({ timeout: 1_000 });
  const offlineAfterMs = Date.now() - started;
  expect(offlineAfterMs).toBeLessThanOrEqual(5_000);
  await expect(page.getByTestId("sync-status-marker")).toHaveText("·Offline");
  await expect(page.getByTestId("offline-banner-region")).toHaveAttribute("role", "status");
  await expect(banner).toHaveText("You're offline.Changes you make now won't be saved until Studio reconnects.");
  await expect(banner.getByRole("button")).toHaveCount(0);
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axeBar = await axeViolations(page, '[data-testid="studio-topbar"]');
  const axeBanner = await axeViolations(page, '[data-testid="offline-banner-region"]');
  expect(axeBar).toEqual([]);
  expect(axeBanner).toEqual([]);
  record(
    "drop",
    `socket closed, reconnects refused (${socket.attempts - dropAttempts} attempts so far): chip "Offline" marker and banner "You're offline. Changes you make now won't be saved until Studio reconnects." (role=status, no dismiss) after ${offlineAfterMs} ms (limit 5000); axe 0 violations on the bar and the banner`,
  );

  // Reconnect: let the next attempt through. Both go.
  socket.mode = "through";
  await page.unroute(OUTAGE);
  const reconnectStarted = Date.now();
  await expect(chip).toHaveAttribute("data-sync", "saved", { timeout: 10_000 });
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId("sync-status-marker")).toHaveCount(0);
  const clearedAfterMs = Date.now() - reconnectStarted;
  // The first HTTP answer may clear Offline before the socket's next attempt (the model: an answer ends it); the socket follows.
  await expect.poll(() => socket.open.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(chip).toHaveAttribute("data-sync", "saved");
  record("reconnect", `outage ended: the marker and banner were gone after ${clearedAfterMs} ms, and the project socket reopened through the route`);

  record(
    "server answers",
    `studio-api answered 5xx ${seen5xx} time(s) during this run (answers, never offline); "Studio couldn't reach the server" Retry clicked ${retries()} time(s)`,
  );
  const resultPath = process.env.STUDIO_LIVE_SYNC_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "7.9", passed: true, offlineAfterMs, clearedAfterMs, rows }, null, 2)}\n`);
});
