import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";
import type { Plugin } from "vite";
import { contentSecurityPolicy, headersFile, siteConfig } from "./site-config.ts";

const root = fileURLToPath(new URL(".", import.meta.url));

/** Puts the policy in the built page and in `_headers`. Not in `vite dev`, whose reloading needs inline scripts. */
const securityHeaders = (api: string): Plugin => ({
  name: "security-headers",
  apply: "build",
  transformIndexHtml: () => [
    { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy(api) }, injectTo: "head-prepend" },
  ],
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "_headers", source: headersFile(api) });
  },
});

export default defineConfig(({ mode }) => {
  const config = siteConfig(loadEnv(mode, root));
  if (!config.termsUrl) console.warn("VITE_TRIAL_TERMS_URL is not set: the page links no tangebricks terms.");
  return {
    root,
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [tailwindcss(), securityHeaders(config.api)],
    define: { __SITE__: JSON.stringify(config) },
    // Every file is served as a file: the policy allows no data: address.
    build: { assetsInlineLimit: 0 },
  };
});
