import { defineConfig } from "@playwright/test";
import { PAGE } from "./e2e/addresses.ts";

// The built page, served with its own headers, against the real trial backend in workerd and that Worker's fake of
// Cloudflare's API. Nothing outside this machine is called.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/trial-web",
  globalSetup: "./e2e/global-setup.ts",
  use: { baseURL: PAGE, headless: true },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
  ],
});
