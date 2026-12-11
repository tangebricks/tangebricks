import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    name: "studio-web",
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    // *.node.test.ts files need Node itself and run in the root node projects (vitest.node*.config.ts).
    exclude: ["**/node_modules/**", "**/*.node.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 30_000,
  },
});
