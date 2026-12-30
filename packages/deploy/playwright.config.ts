import { defineConfig } from "@playwright/test";

// Story 14.10: pages an assembled app serves itself, bundled as a deploy bundles them and run in workerd, in a real browser.
// Nothing outside this machine is called.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/deploy-e2e",
  use: { headless: true },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, colorScheme: "light" } },
    { name: "phone-dark", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" } },
  ],
});
