import { defineConfig } from "@playwright/test";

// Story 15.12: the account screens `tangebricks account` adds to an app, in a real browser: a made app in workerd, its
// pages served as Cloudflare serves them. Nothing outside this machine is called.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/account-e2e",
  use: { headless: true },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, colorScheme: "light" } },
    { name: "phone-dark", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" } },
  ],
});
