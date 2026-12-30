// Story 14.10: a person connects an MCP client in a real browser. The assembled mcp-oauth app is put
// together from the deploy kit, as a hosted deploy is, and served by workerd, with a real core-auth session; the client is two small servers on this machine,
// because a hosted client's callback often sends the person on to yet another address.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { MCP_OAUTH_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { OUT_DIR } from "../../../test/support/emitted.ts";
import { buildKit, writeKit } from "../src/kit/build-kit.ts";
import { compose } from "../src/kit/compose.ts";
import { createFsKitSource } from "../src/kit/fs-source.ts";
import { loadKit } from "../src/kit/source.ts";

const PASSWORD = "correct-horse-battery-staple-9";
const NAME = "A Client With Quite A Long Name For A Small Screen";
let mf: Miniflare;
let db: D1Like;
let app = "";
let client: Server;
let home: Server;
let callback = "";
let finish = "";
/** What the client's callback and the page after it were asked, with the referrer each was given. */
const seen: Array<{ at: "callback" | "finish"; url: URL; referrer: string | undefined }> = [];

const listen = (server: Server, host: string) =>
  new Promise<number>((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const assembled = assemble(MCP_OAUTH_BLUEPRINT, catalog);
  if (!assembled.ok) throw new Error(assembled.errors.join("; "));
  const kits = join(OUT_DIR, "e2e-mcp-oauth", "kits");
  mkdirSync(kits, { recursive: true });
  const built = await buildKit();
  writeKit(kits, built);
  const kit = await loadKit(createFsKitSource(kits), { catalogVersion: built.manifest.catalogVersion, kitHash: built.kitHash }, { verifyModules: true });
  const composed = await compose({ files: assembled.files, kit, environment: "staging" });
  rmSync(join(OUT_DIR, "e2e-mcp-oauth"), { recursive: true, force: true });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [...composed.modules]
        .sort((a, b) => Number(b.name === composed.mainModule) - Number(a.name === composed.mainModule))
        .map((m) => ({ type: "ESModule", path: m.name, contents: m.content })),
      compatibilityDate: "2026-10-01",
      ...(composed.compatibilityFlags.length > 0 ? { compatibilityFlags: composed.compatibilityFlags } : {}),
      d1Databases: ["DB"],
      host: "127.0.0.1",
      port: 0,
      bindings: {
        POC_ACCESS_KEY: "e2e-only-access-key-0123456789",
        BETTER_AUTH_SECRET: "e2e-only-better-auth-secret-0123456789abcdef",
        MCP_OAUTH_SECRET: "e2e-only-mcp-oauth-secret-0123456789abcdef",
        // Every person here signs up from one address.
        PX_RATE_LIMITS: JSON.stringify({ "auth-signup-ip": { limit: 1000 }, "auth-login-ip": { limit: 1000 } }),
      },
    } as never),
  );
  app = new URL((await mf.ready).href).origin;
  db = (await mf.getD1Database("DB")) as unknown as D1Like;
  for (const path of Object.keys(assembled.files)
    .filter((p) => p.startsWith("migrations/"))
    .sort())
    await applyMigration(db, assembled.files[path]!);

  home = createServer((request, response) => {
    if (request.url!.startsWith("/favicon")) return response.writeHead(404).end();
    seen.push({ at: "finish", url: new URL(request.url!, finish), referrer: request.headers.referer });
    response.writeHead(200, { "content-type": "text/html" }).end("<title>Client</title><h1>You are connected</h1>");
  });
  finish = `http://localhost:${await listen(home, "localhost")}`;
  client = createServer((request, response) => {
    if (!request.url!.startsWith("/callback")) return response.writeHead(404).end();
    seen.push({ at: "callback", url: new URL(request.url!, callback), referrer: request.headers.referer });
    response.writeHead(302, { location: `${finish}/done` }).end();
  });
  callback = `http://127.0.0.1:${await listen(client, "127.0.0.1")}/callback`;
});
test.afterAll(async () => {
  await mf?.dispose();
  client?.close();
  home?.close();
});
test.beforeEach(() => {
  seen.length = 0;
});

/** Signs a new person up and in, in this browser, and gives them a workspace. */
async function signedIn(page: Page): Promise<string> {
  const email = `p${randomBytes(6).toString("hex")}@example.test`;
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(`${app}${path}`, { data, headers: { origin: app } });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return res;
  };
  await post("/api/auth/signup", { email, password: PASSWORD, name: "Pat" });
  await db.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?').bind(email).run();
  await post("/api/auth/login", { email, password: PASSWORD });
  await post("/api/workspaces", { name: "Pat's workspace" });
  return email;
}

/** What a client does before it opens the browser: it finds the server, registers and makes a verifier. It has no cookie. */
async function authorizeUrl(request: APIRequestContext): Promise<{ url: string; verifier: string; clientId: string; tokenEndpoint: string }> {
  const resource = (await (await request.get(`${app}/.well-known/oauth-protected-resource/mcp`)).json()) as { authorization_servers: string[] };
  const server = (await (await request.get(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
  const registered = await request.post(server.registration_endpoint!, { data: { client_name: NAME, redirect_uris: [callback] } });
  expect(registered.status(), await registered.text()).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: callback,
    scope: "read write",
    state: "a state & more",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${app}/mcp`,
  });
  return { url: `${server.authorization_endpoint}?${query}`, verifier, clientId, tokenEndpoint: server.token_endpoint! };
}

/** Nothing sticks out sideways, and axe finds nothing serious (contrast included). */
async function looksRight(page: Page, name: string): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
}

test("a person allows a client whose callback goes on to a third address, and the client gets its tokens", async ({ page, request }) => {
  const blocked: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") blocked.push(message.text());
  });
  const email = await signedIn(page);
  const { url, verifier, clientId, tokenEndpoint } = await authorizeUrl(request);
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Connect an app to your account?" })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await expect(page.getByText(NAME)).toBeVisible();
  await expect(page.getByLabel("Read only")).toBeChecked();
  await looksRight(page, "consent");
  await page.getByLabel(/Read, and make changes/).check();
  await page.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByRole("heading", { name: "You are connected" })).toBeVisible();
  expect(blocked).toEqual([]);
  expect(new URL(page.url()).origin).toBe(finish);

  expect(seen.map((s) => s.at)).toEqual(["callback", "finish"]);
  const [back] = seen;
  expect(back!.referrer).toBeUndefined();
  expect([back!.url.searchParams.get("state"), back!.url.searchParams.get("iss")]).toEqual(["a state & more", app]);
  const answer = await request.post(tokenEndpoint, {
    form: { grant_type: "authorization_code", client_id: clientId, code: back!.url.searchParams.get("code")!, code_verifier: verifier, redirect_uri: callback },
  });
  expect(answer.status(), await answer.text()).toBe(200);
  const { access_token: bearer } = (await answer.json()) as { access_token: string };
  const tools = await request.post(`${app}/mcp`, {
    headers: { authorization: `Bearer ${bearer}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(await tools.text()).toContain("create_notes");

  await page.goto(`${app}/api/mcp-oauth/connected`);
  await expect(page.getByText(NAME)).toBeVisible();
  await looksRight(page, "connected");
  await page.getByRole("button", { name: "End this connection" }).click();
  await expect(page.getByText("No app is connected.")).toBeVisible();
});

test("a browser that does not move on by itself still has the link", async ({ page, request }) => {
  await signedIn(page);
  await page.goto((await authorizeUrl(request)).url);
  // The page as it is sent, without the part that moves on.
  await page.route("**/api/mcp-oauth/authorize", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, body: (await answer.text()).replace(/<meta http-equiv="refresh"[^>]*>/, "") });
  });
  await page.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByRole("heading", { name: "Going back to the app" })).toBeVisible();
  // Not at once: used while the page is already leaving, it would send the code twice.
  await expect(page.getByRole("link", { name: "Continue" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Continue" })).toBeVisible({ timeout: 10_000 });
  await looksRight(page, "going-back");
  expect(seen).toEqual([]);
  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "You are connected" })).toBeVisible();
  expect(seen[0]!.referrer).toBeUndefined();
  expect(seen[0]!.url.searchParams.get("code")).toMatch(/^mcpac_/);
});

test("a person who says no stays in the app, and one who is signed out is asked to sign in", async ({ page, request, browser }) => {
  await signedIn(page);
  const { url } = await authorizeUrl(request);
  await page.goto(url);
  await page.getByRole("button", { name: "Do not connect" }).click();
  await expect(page.getByText("Nothing was connected.")).toBeVisible();
  expect(seen).toEqual([]);
  const context = await browser.newContext();
  const stranger = await context.newPage();
  await stranger.goto(url);
  await expect(stranger.getByRole("heading", { name: "Sign in first" })).toBeVisible();
  await looksRight(stranger, "sign-in-first");
  await context.close();
});
