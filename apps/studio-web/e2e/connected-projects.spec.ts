import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { E2E_CONNECTED_ROTATED_STATUS_KEY, E2E_CONNECTED_STATUS_KEY } from "./connected-project-stubs.ts";
import { e2eOwnerApi } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

// Story 2.14: the owner connects a made-up app (https://shop.example) whose stubbed status says auth: brick and
// wallet: shadow, and whose stubbed Analytics Engine traffic counts each group's handlers. The Connected apps page shows
// auth on bricks since its first brick hour with brick and app error rates, wallet as shadow, and the bricks linked to
// the catalog. The status key never reaches the browser. (Runs after connect-cloudflare.spec.ts, which expects no
// token; the token added here is revoked at the end.) Story 11.19: the page is rebuilt from ui components at
// /o/$org/connected, the selected app and its window in the URL, and adding, the analytics token and replacing a key in
// sheets; the behaviour is the same.
const CF_TOKEN = "cf_e2e_connected_projects_token_4410";
const ACCOUNT_ID = "c0ffee0123456789abcdef0123456789";

async function signIn(page: Page, email = "alice@example.com", password = "password12345") {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

/** WCAG 2.1 AA on the page (and an open sheet, which sits outside it), with no serious or critical finding. */
async function checkAxe(page: Page) {
  await page.addStyleTag({ content: `*, *::before, *::after { transition: none !important; animation: none !important; }` });
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious,
    JSON.stringify(
      serious.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })),
      null,
      2,
    ),
  ).toEqual([]);
}

async function acmeOrg(): Promise<{ id: string }> {
  const orgs = (await e2eOwnerApi("/api/orgs")).body.orgs as Array<{ id: string; slug?: string }>;
  return orgs.find((o) => o.slug === "acme") ?? orgs[0]!;
}

async function saveAnalyticsToken(orgId: string): Promise<string> {
  const token = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens`, {
    accountId: ACCOUNT_ID,
    accountName: "E2E Analytics",
    token: CF_TOKEN,
    // As the Connected apps page saves it (saveAnalyticsToken): analytics only, so it never becomes a deploy token for
    // another spec's new project while this one runs.
    scopes: ["analytics:read"],
  });
  expect(token.status).toBe(201);
  return String(token.body.tokenRef);
}

/** Picks the option named `name` in the ui Select inside `testId`. */
async function pick(page: Page, testId: string, name: RegExp) {
  await page.getByTestId(testId).getByRole("combobox").click();
  // A token left by an earlier failed run has the same label; either reads the same account.
  await page.getByRole("option", { name }).first().click();
}

/** Fills the add sheet and sends it with Enter, the keyboard way. */
async function addApp(page: Page, name: string) {
  await page.getByTestId("connected-add").click();
  await page.getByTestId("connected-input-name").fill(name);
  await page.getByTestId("connected-input-base-url").fill("https://shop.example");
  await page.getByTestId("connected-input-status-key").fill(E2E_CONNECTED_STATUS_KEY);
  await page.getByTestId("connected-input-dataset").fill("shop_route_handlers");
  await pick(page, "connected-input-token", /^E2E Analytics \(…4410\)/);
  await page.getByTestId("connected-input-dataset").press("Enter");
  await expect(page.getByTestId("connected-input-status-key")).toHaveCount(0, { timeout: 15_000 });
}

/** Removes every connected app of the org through the page: Remove, then the confirm naming it. */
async function removeAll(page: Page, orgId: string) {
  const list = (await e2eOwnerApi(`/api/orgs/${encodeURIComponent(orgId)}/connected-projects`)).body.projects as Array<{ id: string; name: string }>;
  for (const p of list) {
    await page
      .getByTestId("connected-list")
      .getByRole("option", { name: new RegExp(`^${p.name}`) })
      .click();
    await page.getByTestId(`connected-remove-${p.id}`).click();
    await page.getByRole("button", { name: `Remove ${p.name}` }).click();
    await expect(page.getByTestId(`connected-remove-${p.id}`)).toHaveCount(0, { timeout: 15_000 });
  }
  await expect(page.getByTestId("view-connected")).toHaveAttribute("data-state", "empty", { timeout: 15_000 });
}

test.describe("Story 2.14: Connected projects", () => {
  test("the owner connects an app and reads its migration timeline; the key never reaches the browser", async ({ page }) => {
    const acme = await acmeOrg();
    const tokenRef = await saveAnalyticsToken(acme.id);

    const browserBodies: string[] = [];
    page.on("response", async (res) => {
      if (!res.url().includes("/api/")) return;
      browserBodies.push(await res.text().catch(() => ""));
    });
    const appRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("shop.example")) appRequests.push(req.url());
    });

    await signIn(page);
    await page.getByTestId("sidebar-item-connected-apps").click();
    await expect(page.getByTestId("view-connected")).toBeVisible();

    // Add the app with the keyboard-reachable sheet.
    await addApp(page, "Shop");

    // The new app opens on its timeline.
    await expect(page.getByTestId("connected-state-auth")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("connected-since-auth")).toHaveText("On bricks since 09:00 UTC on 20 Nov 2026");
    await expect(page.getByTestId("connected-errors-brick-auth")).toHaveText("brick 1.0%");
    await expect(page.getByTestId("connected-errors-app-auth")).toHaveText("app 10%");
    await expect(page.getByTestId("connected-state-wallet")).toHaveText("Shadow");
    await expect(page.getByTestId("connected-shadow-wallet")).toContainText("exact over 40 compared");
    await expect(page.getByTestId("connected-brick-link-core-auth")).toHaveText("core-auth@1.0.0");
    await expect(page.getByTestId("connected-brick-link-credit-wallet")).toHaveText("credit-wallet@1.2.0");

    // WCAG 2.1 AA on the timeline.
    await checkAxe(page);

    // The refresh button and the window switch are reachable with the keyboard.
    await page.getByTestId("connected-refresh").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("connected-state-auth")).toBeVisible();
    await page.getByTestId("connected-window-24h").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("connected-window-24h")).toHaveAttribute("aria-pressed", "true");

    // A bricks link opens the catalog.
    await page.getByTestId("connected-brick-link-core-auth").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();

    // The browser never called the app and never received the key or the Cloudflare token.
    expect(appRequests).toEqual([]);
    for (const body of browserBodies) {
      expect(body).not.toContain(E2E_CONNECTED_STATUS_KEY);
      expect(body).not.toContain(CF_TOKEN);
    }

    // Clean up: remove the app and revoke the token, so later specs see the org as before.
    await page.getByTestId("sidebar-item-connected-apps").click();
    await removeAll(page, acme.id);
    const revoked = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/cloudflare-tokens/${encodeURIComponent(tokenRef)}`, undefined, "DELETE");
    expect(revoked.status).toBe(200);
  });

  // Story 3.10: the app's status key was rotated, so Studio's stored one is stale. The owner replaces it in place; the
  // project and its flip dates stay, and the timeline reads again. Neither key reaches the browser.
  test("the owner replaces a stale status key in place; the timeline reads again with its flip dates", async ({ page }) => {
    const staleKey = "e2e-made-up-stale-status-key-77aa";
    const acme = await acmeOrg();
    const tokenRef = await saveAnalyticsToken(acme.id);
    const created = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/connected-projects`, {
      name: "Shop rotated",
      baseUrl: "https://shop.example",
      statusKey: staleKey,
      tokenRef,
      dataset: "shop_route_handlers",
    });
    expect(created.status).toBe(201);
    const id = String(created.body.id);

    const browserBodies: string[] = [];
    page.on("response", async (res) => {
      if (!res.url().includes("/api/")) return;
      browserBodies.push(await res.text().catch(() => ""));
    });

    await signIn(page);
    await page.getByTestId("sidebar-item-connected-apps").click();

    // With the stale key, the status cannot be read; traffic and flip dates still come from Analytics Engine.
    await page
      .getByTestId("connected-list")
      .getByRole("option", { name: /^Shop rotated/ })
      .click();
    await expect(page.getByTestId("connected-status-error")).toBeVisible({ timeout: 15_000 });

    // Replace the key with the keyboard.
    await page.getByTestId(`connected-replace-${id}`).focus();
    await page.keyboard.press("Enter");
    const keyInput = page.getByTestId(`connected-replace-status-key-${id}`);
    await expect(keyInput).toBeVisible();
    await expect(keyInput).toHaveValue("");
    await keyInput.fill(E2E_CONNECTED_ROTATED_STATUS_KEY);

    await checkAxe(page);

    await keyInput.press("Enter");
    await expect(page.getByTestId(`connected-replace-saved-${id}`)).toHaveText(`Replaced. Key on file: ••••${E2E_CONNECTED_ROTATED_STATUS_KEY.slice(-4)}.`);
    await expect(keyInput).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(keyInput).toHaveCount(0);

    // The same app now reads its status, with the flip date saved before the rotation.
    await page.getByTestId("connected-refresh").click();
    await expect(page.getByTestId("connected-since-auth")).toHaveText("On bricks since 09:00 UTC on 20 Nov 2026", { timeout: 15_000 });
    await expect(page.getByTestId("connected-status-error")).toHaveCount(0);
    const list = (await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/connected-projects`)).body.projects as Array<{ id: string }>;
    expect(list.map((p) => p.id)).toContain(id);

    for (const body of browserBodies) {
      expect(body).not.toContain(staleKey);
      expect(body).not.toContain(E2E_CONNECTED_ROTATED_STATUS_KEY);
      expect(body).not.toContain(CF_TOKEN);
    }

    // Clean up, as the first test does.
    expect((await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/connected-projects/${encodeURIComponent(id)}`, undefined, "DELETE")).status).toBe(200);
    const revoked = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/cloudflare-tokens/${encodeURIComponent(tokenRef)}`, undefined, "DELETE");
    expect(revoked.status).toBe(200);
  });
});

test.describe("Story 11.19: Connected apps on the new shell", () => {
  test("adds an app, keeps the selection and window in the URL across a reload, replaces its key; a viewer gets the reason and no write actions", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const acme = await acmeOrg();
    const tokenRef = await saveAnalyticsToken(acme.id);
    const browserBodies: string[] = [];
    page.on("response", async (res) => {
      if (!res.url().includes("/api/")) return;
      browserBodies.push(await res.text().catch(() => ""));
    });

    await signIn(page);
    await page.goto(`/o/${encodeURIComponent(acme.id)}/connected`);
    await expect(page.locator('[data-testid="view-connected"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    await addApp(page, "Shop URL");
    const id = ((await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/connected-projects`)).body.projects as Array<{ id: string; name: string }>).find(
      (p) => p.name === "Shop URL",
    )!.id;

    // Select it from the list; the URL names it, and a reload opens it again.
    await page
      .getByTestId("connected-list")
      .getByRole("option", { name: /^Shop URL/ })
      .click();
    await expect.poll(() => new URL(page.url()).searchParams.get("app")).toBe(id);
    await page.reload();
    await expect(page.getByTestId("connected-detail")).toHaveAttribute("data-app", id, { timeout: 15_000 });
    await expect(page.getByTestId("connected-list").getByRole("option", { name: /^Shop URL/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("connected-state-auth")).toBeVisible({ timeout: 15_000 });

    // Switch the window: the URL keeps it too, and the timeline reads that window.
    await page.getByTestId("connected-window-30d").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("window")).toBe("30d");
    await page.reload();
    await expect(page.getByTestId("connected-window-30d")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(page.getByTestId("connected-state-auth")).toBeVisible({ timeout: 15_000 });

    // Axe and the tells on the page with the app open.
    await checkAxe(page);
    expect(await measureTells(page, "[data-testid=view-connected]")).toEqual([]);

    // Replace its key in the sheet, which says the key on file stops being used.
    await page.getByTestId(`connected-replace-${id}`).click();
    await expect(page.getByTestId(`connected-replace-warning-${id}`)).toContainText("stops using the key on file at once");
    await page.getByTestId(`connected-replace-status-key-${id}`).fill(E2E_CONNECTED_ROTATED_STATUS_KEY);
    await checkAxe(page);
    await page.getByTestId(`connected-replace-submit-${id}`).click();
    await expect(page.getByTestId(`connected-replace-saved-${id}`)).toHaveText(`Replaced. Key on file: ••••${E2E_CONNECTED_ROTATED_STATUS_KEY.slice(-4)}.`);
    await expect(page.getByTestId(`connected-replace-status-key-${id}`)).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(`connected-replace-status-key-${id}`)).toHaveCount(0);
    await expect(page.getByTestId("connected-list").getByRole("option", { name: /^Shop URL/ })).toContainText(
      `key ••••${E2E_CONNECTED_ROTATED_STATUS_KEY.slice(-4)}`,
    );

    // A viewer of Acme: the reason, the list, and no write actions and no overview.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const viewer = await context.newPage();
    const viewerOverviews: string[] = [];
    viewer.on("request", (req) => {
      if (req.url().includes("/api/") && req.url().includes("/overview")) viewerOverviews.push(req.url());
    });
    await signIn(viewer, "viewer@example.com", "viewerpass123");
    await viewer.goto(`/o/${encodeURIComponent(acme.id)}/connected?app=${encodeURIComponent(id)}`);
    await expect(viewer.getByTestId("connected-readonly-reason")).toBeVisible({ timeout: 15_000 });
    await expect(viewer.getByTestId("connected-readonly-reason")).toContainText(/\w/);
    await expect(viewer.getByTestId("connected-overview-forbidden")).toBeVisible();
    await expect(viewer.getByTestId("connected-list").getByRole("option", { name: /^Shop URL/ })).toBeVisible();
    for (const testId of ["connected-add", "connected-add-token", `connected-replace-${id}`, `connected-remove-${id}`, "connected-refresh"]) {
      await expect(viewer.getByTestId(testId)).toHaveCount(0);
    }
    await checkAxe(viewer);
    expect(await measureTells(viewer, "[data-testid=view-connected]")).toEqual([]);
    expect(viewerOverviews).toEqual([]);
    await context.close();

    for (const body of browserBodies) {
      expect(body).not.toContain(E2E_CONNECTED_STATUS_KEY);
      expect(body).not.toContain(E2E_CONNECTED_ROTATED_STATUS_KEY);
      expect(body).not.toContain(CF_TOKEN);
    }

    // Clean up: remove the app through the page and revoke the token.
    await removeAll(page, acme.id);
    const revoked = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/cloudflare-tokens/${encodeURIComponent(tokenRef)}`, undefined, "DELETE");
    expect(revoked.status).toBe(200);
  });
});
