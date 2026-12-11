// Runs without a deployed Studio. A context a live spec makes for itself, even chromium.launchPersistentContext (the
// 12.12 push spec's real Chrome), inherits the live project's use options. When the config's local-stack Origin
// (http://127.0.0.1:4173, sent for the CSRF check on page.request) reached the live project, Chrome refused every
// CORS-mode request carrying it: the module script, the modulepreload, the crossorigin stylesheet and the manifest all
// failed with net::ERR_INVALID_ARGUMENT before being sent, so a deployed Studio's SPA never booted (diagnosed on a
// temporary Studio, 2026-12-11; the asset responses themselves were well-formed). This page has the same four
// subresources as Studio's built index.html, served from a port other than 4173.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test } from "@playwright/test";

const PAGE = `<!doctype html>
<html><head>
<link rel="manifest" href="/manifest.webmanifest" />
<script type="module" crossorigin src="/assets/index.js"></script>
<link rel="modulepreload" crossorigin href="/assets/runtime.js">
<link rel="stylesheet" crossorigin href="/assets/index.css">
</head><body><div id="root"></div></body></html>`;
const FILES: Record<string, [string, string]> = {
  "/": ["text/html", PAGE],
  "/assets/index.js": ["text/javascript", `import { mark } from "./runtime.js"; mark();`],
  "/assets/runtime.js": ["text/javascript", `export const mark = () => { document.getElementById("root").textContent = "booted"; };`],
  "/assets/index.css": ["text/css", "#root { color: rgb(1, 2, 3); }"],
  "/manifest.webmanifest": ["application/manifest+json", `{"name":"check","start_url":"/"}`],
};

test("a live spec's own persistent context sends no local-stack Origin, so crossorigin assets load", async () => {
  expect.soft(test.info().project.use.extraHTTPHeaders ?? {}).not.toHaveProperty("origin");
  const origins: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.headers.origin) origins.push(`${path} ${req.headers.origin}`);
    const file = FILES[path];
    res.writeHead(file ? 200 : 404, { "content-type": file?.[0] ?? "text/plain" });
    res.end(file?.[1] ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profile = mkdtempSync(join(tmpdir(), "live-context-origin-"));
  const context = await chromium.launchPersistentContext(profile, { headless: true });
  try {
    const page = await context.newPage();
    const failed: string[] = [];
    page.on("requestfailed", (r) => failed.push(`${new URL(r.url()).pathname} ${r.failure()?.errorText ?? ""}`));
    await page.goto(`${base}/`);
    await expect.soft(page.locator("#root")).toHaveText("booted", { timeout: 10_000 });
    await expect.soft(page.locator("#root")).toHaveCSS("color", "rgb(1, 2, 3)");
    await expect.poll(() => failed).toEqual([]);
    expect(origins.filter((o) => !o.endsWith(base))).toEqual([]);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    server.close();
  }
});
