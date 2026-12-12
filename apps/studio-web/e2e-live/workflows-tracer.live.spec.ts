// Story 9.1, live: on a deployed Studio, /p/<project>/workflows/<id> opens that workflow on the new page, a step's card
// lights when selected and ?step= survives a reload, a rename on the card is one revision, the switcher moves between
// workflows, and a viewer of the project sees the lock and no rename. Axe and the tells check run on the header and the
// step cards. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live/workflows-tracer.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newWorkflow } from "../e2e/canvas-helpers.ts";
import { newProject, pickWorkflow } from "../e2e/shell-helpers.ts";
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

test("the workflows page on the deployed Studio: URL, lit selection, one-revision rename, switcher, viewer lock", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `wf-tracer-${suffix}`;

  await signUp(page, "Owner", `wf-owner-${suffix}@example.com`, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 30_000 });

  await page.getByTestId("sidebar-item-workflows").click();
  await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-state", "empty", { timeout: 30_000 });
  await newWorkflow(page, "Order Intake");
  await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake", { timeout: 30_000 });
  await page.getByTestId("palette-search-input").fill("webhook");
  await page.getByTestId("palette-add-node-core.webhook").click();
  await expect(page.getByTestId("canvas-node-node-webhook-1")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("palette-search-input").fill("");
  await page.getByTestId("palette-add-node-core.math").click();
  await expect(page.getByTestId("canvas-node-node-math-2")).toBeVisible({ timeout: 30_000 });
  await newWorkflow(page, "Refunds");
  await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-refunds", { timeout: 30_000 });

  // The workflow's own URL, reloaded, is answered by the host and opens that workflow.
  await page.goto(`/p/${project}/workflows/wf-order-intake`);
  const opened = await page.reload();
  const openStatus = opened?.status() ?? null;
  expect(openStatus).toBe(200);
  await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf-order-intake", { timeout: 30_000 });
  await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
  // The tag follows the workflow's trigger step (a webhook), not the record new workflows start with (manual).
  await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Webhook trigger");
  const triggerTag = (await page.getByTestId("workflow-trigger-tag").textContent())?.trim() ?? null;
  const cards = await page.locator("[aria-roledescription=step]").evaluateAll((els) => els.map((el) => el.getAttribute("data-node-id")));
  expect(cards).toEqual(expect.arrayContaining(["node-webhook-1", "node-math-2"]));

  // Selection lights the card and is ?step=; a reload keeps it.
  const math = page.getByTestId("canvas-node-node-math-2");
  await math.click();
  await expect(math).toHaveAttribute("data-selected", "true");
  await expect(math.locator("[data-slot=light-pool]")).toHaveCount(1);
  await expect.poll(() => new URL(page.url()).searchParams.get("step")).toBe("node-math-2");
  const litShadow = await math.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(litShadow).toContain("rgb(211, 215, 220)");
  await page.reload();
  await expect(page.getByTestId("canvas-node-node-math-2")).toHaveAttribute("data-selected", "true", { timeout: 30_000 });
  const reloadedStep = new URL(page.url()).searchParams.get("step");

  // A rename on the card is one revision.
  const before = await revision(page);
  await page.getByTestId("canvas-node-node-math-2").locator("[data-slot=step-name]").dblclick();
  const field = page.getByRole("textbox", { name: "Step name" });
  await expect(field).toBeFocused();
  await field.fill("Total the order");
  await field.press("Enter");
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`, { timeout: 30_000 });
  await expect(page.getByTestId("canvas-node-node-math-2")).toContainText("Total the order");
  await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  // Held a moment: a second revision would show up here.
  await page.waitForTimeout(2_000);
  const after = await revision(page);
  expect(after).toBe(before + 1);

  // Axe and the tells check, on the header and the cards.
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page })
    .include("[data-testid=workflow-bar]")
    .include("[aria-roledescription=step]")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const axeSerious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id);
  expect(axeSerious).toEqual([]);
  const tells = [
    ...(await measureTells(page, "[data-testid=workflow-bar]")),
    ...(await measureTells(page, "[data-testid=canvas-node-node-math-2]")),
    ...(await measureTells(page, "[data-testid=canvas-node-node-webhook-1]")),
  ];
  expect(tells).toEqual([]);

  // The switcher moves between workflows and the URL follows.
  await pickWorkflow(page, "wf-refunds");
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/workflows/wf-refunds`);
  const switchedPath = new URL(page.url()).pathname;
  await pickWorkflow(page, "wf-order-intake");

  // A viewer of the project: the lock, and no rename.
  const viewerContext = await browser.newContext({ baseURL: liveUrl, extraHTTPHeaders: {}, viewport: { width: 1440, height: 900 } });
  const viewer = await viewerContext.newPage();
  const viewerEmail = `wf-viewer-${suffix}@example.com`;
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
  await viewer.goto(`/p/${project}/workflows/wf-order-intake`);
  await expect(viewer.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf-order-intake", { timeout: 30_000 });
  const lock = viewer.getByTestId("workflow-read-only");
  await expect(lock).toContainText("Viewers can't change this project.");
  const lockText = (await lock.textContent())?.trim() ?? null;
  const viewerCard = viewer.getByTestId("canvas-node-node-math-2");
  await expect(viewerCard).toContainText("Total the order");
  await viewerCard.locator("[data-slot=step-name]").dblclick();
  await viewerCard.press("F2");
  const viewerRenameFields = await viewer.getByRole("textbox", { name: "Step name" }).count();
  expect(viewerRenameFields).toBe(0);
  await viewerContext.close();

  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          project,
          workflowUrl: { path: `/p/${project}/workflows/wf-order-intake`, reloadStatus: openStatus, cards, triggerTag },
          selection: { step: "node-math-2", lit: true, lightPool: true, litShadowHasPlatinum: true, stepAfterReload: reloadedStep },
          rename: { step: "node-math-2", to: "Total the order", revisionBefore: before, revisionAfter: after, revisions: after - before },
          switcher: { switchedTo: "wf-refunds", path: switchedPath },
          viewer: { memberAdded: added, lock: lockText, renameFields: viewerRenameFields },
          axe: { scope: ["workflow-bar", "step cards"], seriousOrCritical: axeSerious },
          tells: { scope: ["workflow-bar", "node-math-2", "node-webhook-1"], findings: tells.length },
        },
        null,
        2,
      )}\n`,
    );
  }
});
