import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect } from "@playwright/test";
import type { Page, Request } from "@playwright/test";
import { ORIGIN, startBackend } from "../../trial-api/test/support/harness.ts";

export const PAGE = "http://127.0.0.1:4190";
export const API = "http://127.0.0.1:4191";

type Backend = Awaited<ReturnType<typeof startBackend>>;
export interface Trial extends Backend {
  /** Requests for which this answers true get no answer. */
  drop: ((method: string, path: string) => boolean) | null;
  /** Every request the page (or anything in it) made. */
  requests: Request[];
  /** Settings of the backend, set before the page is opened. */
  vars: Record<string, string>;
}

/** Turnstile's stand-in: same API, passes at once, and draws a box of the real size. */
const BOT_CHECK = `
let n = 0;
window.turnstile = {
  render(box, options) {
    const el = document.createElement("div");
    el.className = "stand-in";
    el.textContent = "Bot check (stand-in)";
    el.style.cssText = "height:65px;display:grid;place-items:center;border:1px solid #777;font-size:13px";
    box.append(el);
    window.botCheck = { options, pass: () => options.callback("good-" + Date.now() + "-" + n++), fail: () => options["error-callback"]("300010") };
    if (!window.holdBotCheck) setTimeout(window.botCheck.pass, 50);
    return "w";
  },
  remove() { document.querySelector(".stand-in")?.remove(); },
};`;

/** The backend in workerd behind a real HTTP address, so the browser's own cross-origin checks apply. */
export const test = base.extend<{ vars: Record<string, string>; trial: Trial }>({
  vars: [{}, { option: true }],
  trial: async ({ page, vars }, use) => {
    const backend = await startBackend({ ALLOWED_ORIGINS: `${PAGE},${ORIGIN}`, ...vars });
    backend.cloudflare.options.turnstile = { success: true, hostname: "127.0.0.1", action: "start-trial" };
    const trial: Trial = Object.assign(backend, { drop: null, requests: [] as Request[], vars });
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          if (request.method !== "OPTIONS" && trial.drop?.(request.method!, request.url!)) return request.socket.destroy();
          const { host: _host, connection: _connection, "content-length": _length, ...headers } = request.headers;
          const body = Buffer.concat(chunks);
          const answer = (await backend.mf.dispatchFetch(API + request.url!, {
            method: request.method,
            headers: { ...headers, "cf-connecting-ip": "203.0.113.7", ...(body.length ? { "content-length": String(body.length) } : {}) },
            ...(body.length ? { body } : {}),
          } as never)) as unknown as Response;
          response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
        })().catch(() => response.destroy());
      });
    });
    await new Promise<void>((resolve) => server.listen(Number(new URL(API).port), "127.0.0.1", resolve));
    const context = page.context();
    context.on("request", (request) => trial.requests.push(request));
    // Anything but the page and the backend is answered here, never by the internet.
    await context.route(
      (url) => ![PAGE, API].includes(url.origin),
      (route) => {
        const url = new URL(route.request().url());
        if (url.origin === "https://challenges.cloudflare.com") return route.fulfill({ contentType: "text/javascript", body: BOT_CHECK });
        return route.fulfill({ contentType: "text/html", body: `<title>elsewhere</title><h1>${url.hostname}</h1>` });
      },
    );
    await use(trial);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await backend.dispose();
  },
});
export { expect };

/** The start screen, filled in and sent. */
export async function start(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("checkbox").check();
  await page.locator(".stand-in").waitFor();
  await page.waitForTimeout(100);
  await page.getByRole("button", { name: "Start my app" }).click();
}

export const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { level: 1, name });

/** The key this tab holds. */
export const keyOf = (page: Page): Promise<string> => page.evaluate(() => (JSON.parse(sessionStorage.getItem("tangebricks-trial")!) as { key: string }).key);

/** No axe finding of any weight, no sideways scrolling, and a picture when TRIAL_SHOTS names a folder. */
export async function inspect(page: Page, name: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  const folder = process.env.TRIAL_SHOTS;
  if (!folder) return;
  mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: join(folder, `${name}-${page.viewportSize()!.width}.png`), fullPage: true, animations: "disabled" });
}
