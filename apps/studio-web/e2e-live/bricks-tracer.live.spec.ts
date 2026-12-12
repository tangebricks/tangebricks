// Story 10.1, live: on a deployed Studio, /p/<project>/bricks?tab=catalog&category=billing shows that category's cards
// with their state words, turning a brick on from its card still works through the turn-on sheet (one revision),
// selecting a card puts it in the URL and a reload keeps it, and a viewer of the project sees the lock and the reason
// with no turn-on action. Axe and the tells check run on the page. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live/bricks-tracer.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { measureTells } from "../e2e/tells.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });

async function signUp(page: Page, name: string, email: string, query = "") {
  retryWhenUnreachable(page);
  await page.goto(`/${query}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
}

async function revision(page: Page): Promise<number> {
  return Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
}

async function pageChecks(page: Page): Promise<{ axeSerious: string[]; tells: number }> {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-bricks]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const axeSerious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id);
  expect(axeSerious).toEqual([]);
  const tells = await measureTells(page, "[data-testid=view-bricks]");
  expect(tells).toEqual([]);
  return { axeSerious, tells: tells.length };
}

test("the bricks page on the deployed Studio: tab and category by URL, state words, legacy turn-on, selection in the URL, viewer lock", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `bricks-tracer-${suffix}`;

  await signUp(page, "Owner", `bricks-owner-${suffix}@example.com`, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 30_000 });

  // The URL names the tab and the category; a reload is answered by the host.
  await page.goto(`/p/${project}/bricks?tab=catalog&category=billing`);
  const opened = await page.reload();
  const openStatus = opened?.status() ?? null;
  expect(openStatus).toBe(200);
  await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", { timeout: 30_000 });
  await expect(page.getByTestId("bricks-category-billing")).toHaveAttribute("aria-pressed", "true");
  const wallet = page.getByTestId("catalog-brick-card-credit-wallet");
  await expect(wallet).toHaveAttribute("data-state", "off");
  const groups = await page.locator("[data-testid^=bricks-group-]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
  expect(groups).toEqual(["bricks-group-billing"]);
  const cards = await page.locator("[data-slot=brick-card]").evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute("data-testid"),
      state: el.getAttribute("data-state"),
      word: el.querySelector("[data-slot=brick-state]")?.textContent ?? null,
    })),
  );
  expect(cards.length).toBeGreaterThan(1);
  expect(cards.every((c) => c.word === "Off")).toBe(true);
  const before = await pageChecks(page);

  // Turn on from the card: the turn-on sheet (story 10.2), one revision, and the card's state word changes.
  const revisionBefore = await revision(page);
  await page.getByTestId("catalog-brick-enable-credit-wallet").click();
  await expect(page.getByTestId("brick-enable-sheet")).toBeVisible();
  await page.getByTestId("brick-enable-confirm").click();
  await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${revisionBefore + 1}`, { timeout: 30_000 });
  await expect(wallet).not.toHaveAttribute("data-state", "off", { timeout: 30_000 });
  await page.waitForTimeout(2_000);
  const revisionAfter = await revision(page);
  expect(revisionAfter).toBe(revisionBefore + 1);
  const walletWord = (await wallet.locator("[data-slot=brick-state]").textContent())?.trim() ?? null;
  expect(["On", "Needs setup"]).toContain(walletWord);

  // Selecting a card puts it in the path, keeping the view; a reload keeps both.
  await page.getByTestId("catalog-brick-card-subscription-plans").click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/bricks/subscription-plans`);
  const selectedUrl = new URL(page.url());
  expect(selectedUrl.searchParams.get("tab")).toBe("catalog");
  expect(selectedUrl.searchParams.get("category")).toBe("billing");
  await expect(page.getByTestId("catalog-brick-card-subscription-plans")).toHaveAttribute("data-selected", "true");
  const litShadow = await page.getByTestId("catalog-brick-card-subscription-plans").evaluate((el) => getComputedStyle(el).boxShadow);
  expect(litShadow).toContain("rgb(211, 215, 220)");
  await page.reload();
  await expect(page.getByTestId("catalog-brick-card-subscription-plans")).toHaveAttribute("data-selected", "true", { timeout: 30_000 });
  await expect(page.getByTestId("bricks-category-billing")).toHaveAttribute("aria-pressed", "true");
  const afterReload = new URL(page.url());
  const after = await pageChecks(page);

  // A viewer of the project: the lock and the reason, and no turn-on or turn-off action.
  const viewerContext = await browser.newContext({ baseURL: liveUrl, extraHTTPHeaders: {}, viewport: { width: 1440, height: 900 } });
  const viewer = await viewerContext.newPage();
  const viewerEmail = `bricks-viewer-${suffix}@example.com`;
  await signUp(viewer, "Viewer", viewerEmail);
  const added = await page.evaluate(
    async ({ email }) => {
      const orgs = (await (await fetch("/api/orgs")).json()) as { orgs?: Array<{ id: string }> };
      const orgId = orgs.orgs?.[0]?.id;
      const res = await fetch(`/api/orgs/${encodeURIComponent(orgId ?? "")}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, role: "viewer" }),
      });
      // Story 11.16: a non-member is invited (202) and joins by accepting.
      const body = (await res.json()) as { invite?: { id: string } };
      return { status: res.status, inviteId: body.invite?.id ?? "" };
    },
    { email: viewerEmail },
  );
  expect(added.status).toBe(202);
  const accepted = await viewer.evaluate(
    async (inviteId) =>
      (
        await fetch(`/api/me/invites/${encodeURIComponent(inviteId)}/accept`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRole: "viewer" }),
        })
      ).status,
    added.inviteId,
  );
  expect(accepted).toBe(200);
  await viewer.goto(`/p/${project}/bricks?tab=catalog&category=billing`);
  await expect(viewer.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", { timeout: 30_000 });
  const lock = viewer.getByTestId("bricks-read-only");
  await expect(lock).toContainText("Viewers can't change this project.");
  const lockText = (await lock.textContent())?.trim() ?? null;
  await expect(viewer.getByTestId("catalog-brick-card-credit-wallet")).toBeVisible();
  const viewerActions = await viewer.locator("[data-testid^=catalog-brick-enable-], [data-testid^=catalog-brick-disable-]").count();
  expect(viewerActions).toBe(0);
  const viewerChecks = await pageChecks(viewer);
  await viewerContext.close();

  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          project,
          catalogUrl: { path: `/p/${project}/bricks?tab=catalog&category=billing`, reloadStatus: openStatus, groups, cards },
          turnOn: {
            brick: "credit-wallet",
            through: "turn-on sheet",
            revisionBefore,
            revisionAfter,
            revisions: revisionAfter - revisionBefore,
            stateWord: walletWord,
          },
          selection: {
            brick: "subscription-plans",
            path: selectedUrl.pathname,
            search: selectedUrl.search,
            litShadowHasPlatinum: true,
            pathAfterReload: afterReload.pathname,
            searchAfterReload: afterReload.search,
          },
          viewer: { memberAdded: added, lock: lockText, turnOnOrOffActions: viewerActions },
          axe: { scope: "view-bricks", seriousOrCritical: [...before.axeSerious, ...after.axeSerious, ...viewerChecks.axeSerious] },
          tells: { scope: "view-bricks", findings: before.tells + after.tells + viewerChecks.tells, runs: 3 },
        },
        null,
        2,
      )}\n`,
    );
  }
});
