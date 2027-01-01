import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";
import type { Plugin } from "vite";
import { contentSecurityPolicy, headersFile, siteConfig } from "./site-config.ts";
import type { SiteConfig } from "./site-config.ts";
import { legalHtml } from "./src/legal.ts";

const root = fileURLToPath(new URL(".", import.meta.url));

/** Checks the settings, gives them to the page, and writes the policy into the built pages and `_headers`. */
function site(): Plugin {
  let config: SiteConfig;
  let build = false;
  return {
    name: "site",
    config(_, { mode, command }) {
      config = siteConfig(loadEnv(mode, root), mode === "live");
      build = command === "build";
      return { define: { __SITE__: JSON.stringify(config) } };
    },
    transformIndexHtml: (html) => ({
      html: html.replace(/<!-- (terms|privacy) -->/, (_, page: "terms" | "privacy") => legalHtml(page, config.operator)),
      tags: [
        ...(config.search ? [] : [{ tag: "meta", attrs: { name: "robots", content: "noindex, nofollow" }, injectTo: "head" as const }]),
        // Not in `vite dev`, whose reloading needs inline scripts.
        ...(build
          ? [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy(config.api) }, injectTo: "head-prepend" as const }]
          : []),
      ],
    }),
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: headersFile(config) });
    },
  };
}

export default defineConfig({
  root,
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [tailwindcss(), site()],
  // Every file is served as a file: the policy allows no data: address.
  build: { assetsInlineLimit: 0, rolldownOptions: { input: ["index.html", "terms.html", "privacy.html"].map((page) => `${root}${page}`) } },
});
