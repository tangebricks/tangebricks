import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";
import type { Plugin } from "vite";
import { contentSecurityPolicy, headersFile, siteConfig } from "./site-config.ts";
import type { SiteConfig } from "./site-config.ts";

const root = fileURLToPath(new URL(".", import.meta.url));

/** Checks the settings, gives them to the page, and writes the policy into the built page and `_headers`. */
function site(): Plugin {
  let config: SiteConfig;
  let build = false;
  return {
    name: "site",
    config(_, { mode, command }) {
      config = siteConfig(loadEnv(mode, root));
      build = command === "build";
      if (!config.termsUrl) console.warn("VITE_TRIAL_TERMS_URL is not set: the page links no tangebricks terms.");
      return { define: { __SITE__: JSON.stringify(config) } };
    },
    // Not in `vite dev`, whose reloading needs inline scripts.
    transformIndexHtml: () =>
      build ? [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy(config.api) }, injectTo: "head-prepend" }] : [],
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: headersFile(config.api) });
    },
  };
}

export default defineConfig({
  root,
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [tailwindcss(), site()],
  // Every file is served as a file: the policy allows no data: address.
  build: { assetsInlineLimit: 0 },
});
