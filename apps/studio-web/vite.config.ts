import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig } from "vite";
import { routerPluginOptions } from "./scripts/route-tree.ts";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  // The router plugin generates src/routeTree.gen.ts from src/routes (AD-1); it runs before Tailwind.
  plugins: [tanstackRouter(routerPluginOptions), tailwindcss()],
  // `@/` is src/, as tsconfig.json's paths say; components.json's aliases (the shadcn CLI, AD-5) are written with it.
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
      "/mcp": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
});
