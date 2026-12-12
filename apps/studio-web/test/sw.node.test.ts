// Story 12.6: Studio's service worker (public/sw.js) and how a deployed Studio serves it.
//
// The worker runs in a sandbox with a fake service-worker global: a push shows only the payload's title, keeps only its
// deep link and uses one tag per project; any other payload shape, a link to another origin or path, or a payload that
// is not JSON is ignored; a click opens only a same-origin Studio deep link (an open Studio tab is moved there, else a
// window opens). Then public/ is served the way the deployed Studio Worker serves studio-web's build (Workers static
// assets with the single-page-application fallback, in workerd through Miniflare): /sw.js answers JavaScript and the
// manifest answers application/manifest+json, both with Cache-Control: no-cache, and never index.html; a page URL still
// gets index.html.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { describe, expect, test } from "vitest";

const PUBLIC_DIR = resolve(import.meta.dirname, "../public");
const SW_SOURCE = readFileSync(join(PUBLIC_DIR, "sw.js"), "utf8");
const ORIGIN = "https://studio.example";

type Listener = (event: Record<string, unknown>) => void;

function loadWorker(windows: Array<{ url: string; navigable?: boolean }> = []) {
  const listeners = new Map<string, Listener>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const opened: string[] = [];
  const focused: string[] = [];
  const navigated: string[] = [];
  const clientsOf = windows.map((w) => {
    const client: Record<string, unknown> = {
      url: w.url,
      focus: async () => {
        focused.push(client.url as string);
        return client;
      },
    };
    if (w.navigable !== false) {
      client.navigate = async (href: string) => {
        navigated.push(href);
        client.url = href;
        return client;
      };
    }
    return client;
  });
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: () => undefined,
    clients: {
      claim: async () => undefined,
      matchAll: async () => clientsOf,
      openWindow: async (href: string) => {
        opened.push(href);
        return null;
      },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        shown.push({ title, options });
      },
    },
  };
  runInNewContext(SW_SOURCE, { self, URL, console });
  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Array<Promise<unknown>> = [];
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  const push = (payload: unknown) =>
    fire("push", {
      data:
        payload === undefined
          ? null
          : {
              json: () => (typeof payload === "string" ? JSON.parse(payload) : payload),
            },
    });
  const click = (url: unknown) => fire("notificationclick", { notification: { data: { url }, close: () => undefined } });
  return { listeners, shown, opened, focused, navigated, push, click };
}

describe("Story 12.6: the service worker", () => {
  test("has no fetch handler (it caches nothing) and takes over at once", () => {
    const sw = loadWorker();
    expect([...sw.listeners.keys()].sort()).toEqual(["activate", "install", "notificationclick", "push", "pushsubscriptionchange"]);
    expect(SW_SOURCE).not.toMatch(/caches\.|CacheStorage/);
  });

  test("a push shows only the payload's title, keeps only the deep link, and tags by project", async () => {
    const sw = loadWorker();
    await sw.push({ title: "An agent suggested a change", url: "/p/acme-saas/inbox/prop_123" });
    await sw.push({ title: "An agent asks to deploy", url: `${ORIGIN}/p/acme-saas/inbox/apr_9` });
    expect(sw.shown).toEqual([
      { title: "An agent suggested a change", options: { tag: "studio-project:acme-saas", data: { url: `${ORIGIN}/p/acme-saas/inbox/prop_123` } } },
      { title: "An agent asks to deploy", options: { tag: "studio-project:acme-saas", data: { url: `${ORIGIN}/p/acme-saas/inbox/apr_9` } } },
    ]);
  });

  test("ignores any other payload", async () => {
    const sw = loadWorker();
    const bad: unknown[] = [
      undefined,
      "not json {",
      null,
      [],
      "a string",
      { title: "Hi" },
      { url: "/p/a/inbox/b" },
      { title: "Hi", url: "/p/a/inbox/b", body: "SELECT * FROM users" },
      { title: "", url: "/p/a/inbox/b" },
      { title: "x".repeat(121), url: "/p/a/inbox/b" },
      { title: 7, url: "/p/a/inbox/b" },
      { title: "Hi", url: "https://evil.example/p/a/inbox/b" },
      { title: "Hi", url: "//evil.example/p/a/inbox/b" },
      { title: "Hi", url: "javascript:alert(1)" },
      { title: "Hi", url: "/settings" },
      { title: "Hi", url: "/p/a/inbox/b/../../../../logout" },
      { title: "Hi", url: "/p/a/data" },
      { title: "Hi", url: `/p/a/inbox/${"b".repeat(600)}` },
    ];
    for (const payload of bad) await sw.push(payload);
    expect(sw.shown).toEqual([]);
  });

  test("a click opens the deep link: a Studio tab on an Inbox page is moved there, else a new window", async () => {
    const withTab = loadWorker([{ url: "https://other.example/" }, { url: `${ORIGIN}/p/acme-saas/overview` }, { url: `${ORIGIN}/p/beta/inbox` }]);
    await withTab.click(`${ORIGIN}/p/acme-saas/inbox/prop_1`);
    expect(withTab.navigated).toEqual([`${ORIGIN}/p/acme-saas/inbox/prop_1`]);
    expect(withTab.focused).toEqual([`${ORIGIN}/p/acme-saas/inbox/prop_1`]);
    expect(withTab.opened).toEqual([]);

    // A tab elsewhere in Studio may hold unsaved edits: it is left alone and a new window opens.
    const editing = loadWorker([{ url: `${ORIGIN}/p/acme-saas/overview` }, { url: `${ORIGIN}/p/acme-saas/workflows/w1` }]);
    await editing.click(`${ORIGIN}/p/acme-saas/inbox/prop_1`);
    expect(editing.navigated).toEqual([]);
    expect(editing.opened).toEqual([`${ORIGIN}/p/acme-saas/inbox/prop_1`]);

    const already = loadWorker([{ url: `${ORIGIN}/p/acme-saas/inbox/prop_1` }]);
    await already.click(`${ORIGIN}/p/acme-saas/inbox/prop_1`);
    expect(already.focused).toEqual([`${ORIGIN}/p/acme-saas/inbox/prop_1`]);
    expect(already.navigated).toEqual([]);

    const none = loadWorker([{ url: "https://other.example/p/acme-saas/inbox/prop_1" }]);
    await none.click(`${ORIGIN}/p/acme-saas/inbox/prop_1`);
    expect(none.opened).toEqual([`${ORIGIN}/p/acme-saas/inbox/prop_1`]);
    expect(none.navigated).toEqual([]);
  });

  test("a click never opens another origin or a path that is not a Studio deep link", async () => {
    const sw = loadWorker([{ url: `${ORIGIN}/p/acme-saas/overview` }]);
    for (const url of ["https://evil.example/p/a/inbox/b", "javascript:alert(1)", "/logout", null, 42]) await sw.click(url);
    expect(sw.opened).toEqual([]);
    expect(sw.navigated).toEqual([]);
    expect(sw.focused).toEqual([]);
  });
});

describe("Story 12.6: a deployed Studio serves /sw.js and the manifest as files, never the SPA fallback", () => {
  test("Workers static assets with the single-page-application fallback, in workerd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-web-assets-"));
    cpSync(PUBLIC_DIR, dir, { recursive: true });
    const indexHtml = '<!doctype html><html><head><link rel="manifest" href="/manifest.webmanifest" /></head><body><div id="root"></div></body></html>';
    writeFileSync(join(dir, "index.html"), indexHtml);
    const served = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default { fetch() { return new Response("api", { status: 404 }); } };',
        compatibilityDate: "2026-10-01",
        assets: {
          directory: dir,
          binding: "ASSETS",
          // As the deployed Studio Worker (evidence/deployed/studio-*-result.json): the API first, everything else assets.
          run_worker_first: ["/api/*", "/mcp/*", "/mcp"],
          routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: "single-page-application", html_handling: "auto-trailing-slash" },
        },
      } as never),
    );
    try {
      const get = async (path: string, navigate = false) =>
        (await served.dispatchFetch(`https://studio.example${path}`, {
          headers: navigate ? { accept: "text/html", "sec-fetch-mode": "navigate" } : { accept: "*/*" },
        })) as unknown as Response;
      // Even as a navigation (someone opens it in a tab), the file is served, not the fallback.
      expect(await (await get("/sw.js", true)).text()).toBe(SW_SOURCE);
      const sw = await get("/sw.js");
      expect(sw.status).toBe(200);
      expect(sw.headers.get("content-type")).toMatch(/javascript/);
      expect(sw.headers.get("cache-control")).toBe("no-cache");
      expect(sw.headers.get("service-worker-allowed")).toBeNull();
      expect(await sw.text()).toBe(SW_SOURCE);

      const manifest = await get("/manifest.webmanifest");
      expect(manifest.status).toBe(200);
      expect(manifest.headers.get("content-type")).toMatch(/^application\/manifest\+json/);
      expect(manifest.headers.get("cache-control")).toBe("no-cache");
      const parsed = (await manifest.json()) as { display: string; start_url: string; icons: Array<{ src: string }> };
      expect(parsed).toMatchObject({ display: "standalone", start_url: "/", scope: "/" });
      for (const icon of parsed.icons) {
        const res = await get(icon.src);
        expect(res.status, icon.src).toBe(200);
        expect(res.headers.get("content-type"), icon.src).toBe("image/png");
        await res.arrayBuffer();
      }
      const touch = await get("/apple-touch-icon.png");
      expect(touch.headers.get("content-type")).toBe("image/png");
      await touch.arrayBuffer();

      // A page URL (a navigation, as a reload or a deep link is) gets index.html.
      const page = await get("/p/acme-saas/inbox/prop_1", true);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await page.text()).toBe(indexHtml);
      // The headers file itself is never served.
      const headersFile = await get("/_headers", true);
      expect(await headersFile.text()).toBe(indexHtml);
    } finally {
      await served.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
