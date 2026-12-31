import { defineConfig } from "vitest/config";
import { h12RehearsalRegister } from "./test/support/h12-rehearsal-register.ts";

// Client-side tests: React components mounted in a DOM (jsdom) and run by Node, not by workerd. They exist because a
// brick's client layer is browser code. Anything that must prove a server-side claim stays in vitest.workers.config.ts.
// The server routes these tests call run in Node on Node's built-in SQLite behind a D1-shaped adapter; see
// bricks/credit-wallet/client/test/support/sqlite-d1.ts for what that does and does not show.
export default defineConfig({
  plugins: [h12RehearsalRegister()],
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    name: "dom",
    environment: "jsdom",
    include: ["packages/*/client/test/**/*.test.{ts,tsx}", "bricks/*/client/test/**/*.test.{ts,tsx}", "apps/studio-web/test/**/*.test.{ts,tsx}"],
    // *.node.test.ts files need Node itself (file system, child processes); the node projects run them.
    exclude: ["**/node_modules/**", "**/*.node.test.ts"],
    globalSetup: ["./test/support/dom-global-setup.ts"],
    // apps/studio-web/test/setup.ts: what Studio's tests need now the Workflows page loads lazily (story 12.10). It only
    // installs a no-op ResizeObserver and mocks a Studio module, so the brick client tests are unaffected.
    setupFiles: ["./test/support/dom-setup.ts", "./test/support/assertion-counter.ts", "./apps/studio-web/test/setup.ts"],
    testTimeout: 60_000,
  },
});
