// Story 12.8 (EXPERIENCE.md Overview; AD-12): the phone Overview at 390px. A project with content shows where the app
// runs, what's in it, what needs attention and its recent activity, with no state-changing action (the phone route
// guard's check); an activity row opens that revision in phone History (story 12.9). An empty
// project says what to do on a computer. axe, the tells and no sideways scroll hold on both.

import { randomBytes } from "node:crypto";
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Cookie, Page } from "@playwright/test";
import { measureTells } from "./tells.ts";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, settlePhone } from "./phone-guard.ts";

const test = studioTest();

/** A user of its own, in a fresh org, with two projects: one with a brick, a table and a workflow, and one empty. */
async function signUpWithProjects(request: APIRequestContext): Promise<{ project: string; empty: string }> {
  const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const email = `phone-ov-${id}@example.com`;
  const password = "phonepassword123";
  expect((await request.post("/api/auth/sign-up/email", { data: { name: "Phone Overview", email, password } })).ok()).toBe(true);
  expect((await request.post("/api/auth/sign-in/email", { data: { email, password } })).ok()).toBe(true);
  const org = await request.post("/api/orgs", { data: { name: "Phone Overview Org", slug: `phone-ov-${id}` } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = ((await org.json()) as { org: { id: string } }).org.id;
  const project = `phone-ov-${id}`;
  const empty = `phone-ov-empty-${id}`;
  for (const name of [project, empty]) {
    const created = await request.post(`/api/orgs/${encodeURIComponent(orgId)}/projects`, { data: { project: name } });
    expect(created.ok(), await created.text()).toBe(true);
  }
  const ops = [
    { opId: "o-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "o-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    {
      opId: "o-3",
      type: "add_entity",
      entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 160 }] },
    },
    {
      opId: "o-4",
      type: "add_workflow",
      workflow: {
        id: "wf-billing",
        name: "Invoice Billing Flow",
        nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
        edges: [],
      },
    },
  ];
  const res = await request.post(`/api/projects/${project}/ops`, { data: { author: { type: "human", id: "phone" }, summary: "Seed the phone Overview", ops } });
  expect(res.ok(), await res.text()).toBe(true);
  return { project, empty };
}

async function expectCleanScreen(page: Page, label: string): Promise<void> {
  await settlePhone(page);
  await expectNoEditingSurface(page, label);
  await expectNoHorizontalOverflow(page, label);
  expect(
    (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
    `${label}: tells`,
  ).toEqual([]);
  await expectAxeClean(page, label);
}

test.describe("phone Overview", () => {
  let seeded: { project: string; empty: string };
  let cookies: Cookie[];
  test.beforeAll(async ({ browser }, testInfo) => {
    const { baseURL, extraHTTPHeaders } = testInfo.project.use;
    const context = await browser.newContext({ baseURL, extraHTTPHeaders });
    try {
      seeded = await signUpWithProjects(context.request);
      cookies = (await context.storageState()).cookies;
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.context().addCookies(cookies);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("a project with content shows status, contents, attention and activity, read-only; an activity row opens phone History", async ({ page }) => {
    const { project } = seeded;
    await page.goto(`/p/${project}/overview`);
    const overview = page.getByTestId("phone-overview");
    await expect(overview).toHaveAttribute("data-state", "content", { timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-overview")).toHaveAttribute("aria-current", "page");

    // Status: nothing is deployed in a fresh project, so it says deploying is done on a computer.
    const status = page.getByTestId("phone-overview-status");
    await expect(status.getByRole("heading", { name: "Where your app runs" })).toBeVisible();
    await expect(status).toContainText("Your app isn't deployed anywhere yet. Deploying is done on a computer.");
    // What's in your app: the bricks by name, and the workflow linking to its own URL.
    const contents = page.getByTestId("phone-overview-contents");
    await expect(contents.getByRole("heading", { name: "What's in your app" })).toBeVisible();
    await expect(page.getByTestId("phone-overview-bricks").getByRole("listitem")).toHaveCount(2);
    await expect(page.getByTestId("phone-overview-workflow-wf-billing")).toHaveText("Invoice Billing Flow");
    await expect(page.getByTestId("phone-overview-workflow-wf-billing")).toHaveAttribute("href", `/p/${project}/workflows/wf-billing`);
    // Needs attention: each sentence, with "Open on desktop" in place of Fix.
    const attention = page.getByTestId("phone-overview-attention");
    await expect(attention.getByRole("heading", { name: "Needs attention" })).toBeVisible();
    await expect(attention.getByRole("button")).toHaveCount(0);
    // Recent activity: the seeded change, linking into History.
    const activity = page.getByTestId("phone-overview-activity");
    await expect(activity.getByRole("heading", { name: "Recent activity" })).toBeVisible();
    const row = page.getByTestId("phone-overview-activity-rev:1");
    await expect(row).toBeVisible({ timeout: 15_000 });

    // No state-changing action: no template picking, Try your app, deploy or Fix; no control at all in the page area.
    await expect(page.getByTestId("phone-page").locator("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")).toHaveCount(0);
    await expect(page.getByTestId("phone-page")).not.toContainText(/Try your app|Start empty|Deploy \d|Pick a template/);
    await expectCleanScreen(page, "phone Overview with content");

    // An activity row opens that revision in phone History (story 12.9).
    await row.getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/history/1$`));
    await expect(page.getByTestId("phone-history-revision")).toHaveAttribute("data-revision", "1", { timeout: 15_000 });
    await expect(page.getByTestId("phone-open-on-desktop")).toHaveCount(0);
    await expect(page.getByTestId("phone-tab-history")).toHaveAttribute("aria-current", "page");

    // A workflow opens its read-only phone step list (story 12.10), not "Open on desktop".
    await page.goBack();
    await expect(overview).toHaveAttribute("data-state", "content", { timeout: 15_000 });
    await page.getByTestId("phone-overview-workflow-wf-billing").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/workflows/wf-billing$`));
    await expect(page.getByTestId("phone-workflow-title")).toHaveText("Invoice Billing Flow", { timeout: 15_000 });
    await expect(page.getByTestId("phone-open-on-desktop")).toHaveCount(0);
  });

  test("an empty project says what to do on a computer", async ({ page }) => {
    await page.goto(`/p/${seeded.empty}/overview`);
    await expect(page.getByTestId("phone-overview")).toHaveAttribute("data-state", "empty", { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Your app has nothing in it yet." })).toBeVisible();
    await expect(page.getByTestId("phone-open-on-desktop")).toContainText("Building it is done on a computer");
    await expect(page.getByTestId("phone-open-on-desktop-link")).toHaveText(new RegExp(`/p/${seeded.empty}/overview$`));
    await expect(page.getByTestId("phone-page")).not.toContainText(/Start empty|Pick a template|Try your app/);
    await expectCleanScreen(page, "phone Overview, empty project");
  });
});
