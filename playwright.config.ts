import { defineConfig } from "@playwright/test";
import { WEB } from "./apps/studio-web/e2e/addresses.ts";

/** Specs that measure frame times and load times: CI runs them with nothing beside them (ci.yml, "timing"). */
const TIMING = /(canvas-200-nodes|r45-performance)\.spec\.ts$/;

export default defineConfig({
  testDir: "./apps/studio-web/e2e",
  // e2e/ runs against the Studio each worker starts for itself (e2e/studio-test.ts, story 15.6), serving the page
  // global-setup builds once; e2e-live/ (story 7.1) only against a deployed Studio named
  // by STUDIO_LIVE_URL (`STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live`), and skips itself otherwise.
  projects: [
    {
      name: "e2e",
      testIgnore: TIMING,
      use: {
        // Requests made from test code (page.request) carry the session cookie but, unlike a browser,
        // no Origin header; cookie-authenticated mutating routes refuse those (CSRF check, story 0.14).
        // Send the app's own origin, exactly what the browser sends for the same request.
        // The local stack's only: every context a live spec makes inherits its project's options, even
        // chromium.launchPersistentContext, and Chrome refuses a CORS-mode request (module script, crossorigin
        // stylesheet, manifest) carrying another origin with net::ERR_INVALID_ARGUMENT, so a deployed Studio never boots.
        extraHTTPHeaders: { origin: WEB },
      },
    },
    // Story 13.5 (audit P2-29): the phone suite again in mobile WebKit (Safari's engine) at 390px, with touch and a mobile
    // viewport, so `viewport-fit=cover`, the safe-area insets and WebKit's layout are exercised, not only Chromium resized.
    {
      name: "phone-webkit",
      testMatch: /phone-[^/]*\.spec\.ts$/,
      use: {
        browserName: "webkit",
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        extraHTTPHeaders: { origin: WEB },
      },
    },
    { name: "timing", testMatch: TIMING, use: { extraHTTPHeaders: { origin: WEB } } },
    { name: "live", testDir: "./apps/studio-web/e2e-live" },
  ],
  timeout: 60_000,
  // A spec file's tests run in order in one worker, unless the file says its tests may be spread (mode "parallel").
  fullyParallel: false,
  // A CI machine has 4 processors; with 4 workers the canvas specs ran at half speed. Elsewhere one worker, about 1 GB with
  // its browser; ask for more with --workers=<n>.
  workers: process.env.CI ? 3 : 1,
  reporter: [["list"], ["json", { outputFile: "test-results/playwright-report.json" }]],
  globalSetup: "./apps/studio-web/e2e/global-setup.ts",
  use: {
    baseURL: WEB,
    viewport: { width: 1440, height: 900 },
    headless: true,
  },
});
