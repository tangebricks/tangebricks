import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./apps/studio-web/e2e",
  // e2e/ runs against the local servers global-setup starts; e2e-live/ (story 7.1) only against a deployed Studio named
  // by STUDIO_LIVE_URL (`STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live`), and skips itself otherwise.
  projects: [
    {
      name: "e2e",
      use: {
        // Requests made from test code (page.request) carry the session cookie but, unlike a browser,
        // no Origin header; cookie-authenticated mutating routes refuse those (CSRF check, story 0.14).
        // Send the app's own origin, exactly what the browser sends for the same request.
        // The local stack's only: every context a live spec makes inherits its project's options, even
        // chromium.launchPersistentContext, and Chrome refuses a CORS-mode request (module script, crossorigin
        // stylesheet, manifest) carrying another origin with net::ERR_INVALID_ARGUMENT, so a deployed Studio never boots.
        extraHTTPHeaders: { origin: "http://127.0.0.1:4173" },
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
        extraHTTPHeaders: { origin: "http://127.0.0.1:4173" },
      },
    },
    { name: "live", testDir: "./apps/studio-web/e2e-live" },
  ],
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["json", { outputFile: "test-results/playwright-report.json" }]],
  globalSetup: "./apps/studio-web/e2e/global-setup.ts",
  use: {
    baseURL: "http://127.0.0.1:4173",
    viewport: { width: 1440, height: 900 },
    headless: true,
  },
});
