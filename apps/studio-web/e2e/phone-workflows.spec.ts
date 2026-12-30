// Story 12.10 (AD-12): the phone's workflow pages at 390px, read-only step lists. A project made from the
// stripe-discord-ops starter template, whose "Stripe Payment to Discord Alert" workflow gets a branch (no starter
// template ships one): an If between the webhook and the Discord step, with a second step on its no branch. The list
// shows the template's workflows; the workflow shows its trigger and steps in order with the branch labelled; Back
// returns. No React Flow element, inspector or edit control mounts, and no React Flow code loads at all (no request for
// it while the phone pages show). axe, the tells check, the no-overflow check and the route-tree guard's check pass.
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { DESKTOP_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, PHONE_VIEWPORT, settlePhone } from "./phone-guard.ts";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `phone-wf-${Date.now().toString(36)}`;
const WORKFLOW = "stripe_payment_to_discord";

async function checkScreen(page: Page, label: string) {
  await settlePhone(page, 5_000);
  await expectNoHorizontalOverflow(page, label);
  await expectNoEditingSurface(page, label);
  await expect(page.locator(".react-flow")).toHaveCount(0);
  expect(
    (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
    `${label}: tells`,
  ).toEqual([]);
  await expectAxeClean(page, label);
}

test.describe("Story 12.10: the phone's workflow pages", () => {
  test("a template workflow with a branch reads as an ordered step list, with no canvas and no React Flow code", async ({ page }) => {
    test.setTimeout(180_000);
    // The project, from the starter template, in Alice's Acme org.
    const orgs = await e2eOwnerApi("/api/orgs");
    const acme = (orgs.body.orgs as Array<{ id: string; slug?: string }>).find((o) => o.slug === "acme")!;
    const created = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/projects`, { project: PROJECT, templateId: "stripe-discord-ops" });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const token = await e2eProjectToken(PROJECT);
    const branched = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "apply",
        summary: "Alert only on large payments",
        ops: [
          { opId: "pw-1", type: "disconnect_edge", workflowId: WORKFLOW, edgeId: "e_stripe_discord" },
          {
            opId: "pw-2",
            type: "add_node",
            workflowId: WORKFLOW,
            node: {
              id: "n_large",
              type: "core.if",
              label: "Large payment?",
              data: { field: "amount", operator: "gt", value: 1000 },
              position: { x: 300, y: 160 },
            },
          },
          {
            opId: "pw-3",
            type: "add_node",
            workflowId: WORKFLOW,
            node: { id: "n_skip", type: "transform.pick", label: "Keep the payment id", data: { path: "id" }, position: { x: 460, y: 320 } },
          },
          {
            opId: "pw-4",
            type: "connect_edges",
            workflowId: WORKFLOW,
            edges: [
              { id: "e_hook_large", source: "n_stripe_webhook", target: "n_large", sourceHandle: "out", targetHandle: "in" },
              { id: "e_large_yes", source: "n_large", target: "n_discord_notify", sourceHandle: "true", targetHandle: "in" },
              { id: "e_large_no", source: "n_large", target: "n_skip", sourceHandle: "false", targetHandle: "in" },
            ],
          },
        ],
      }),
    });
    expect(branched.ok, await branched.text()).toBe(true);

    // Every request the phone makes: none may be React Flow's code (its stylesheet is global, from main.tsx).
    const flowCode: string[] = [];
    page.on("request", (req) => {
      const url = req.url();
      if (/xyflow/i.test(url) && !/\.css(\?|$)/.test(url)) flowCode.push(url);
    });

    await page.setViewportSize(PHONE_VIEWPORT);
    await page.goto(`/p/${PROJECT}/workflows`);
    await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });

    // The list: the template's two workflows.
    const rows = page.getByTestId("phone-workflows-row");
    await expect(rows).toHaveCount(2, { timeout: 15_000 });
    await expect(rows.first()).toContainText("Stripe Payment to Discord Alert");
    await expect(rows.first()).toContainText("Webhook trigger");
    await expect(rows.first()).toContainText("4 steps");
    await checkScreen(page, "phone Workflows list");

    // The workflow: the trigger, then the If, its branches labelled and indented, in order.
    await rows.first().click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/workflows/${WORKFLOW}$`));
    await expect(page.getByTestId("phone-workflow-title")).toHaveText("Stripe Payment to Discord Alert");
    const steps = page.getByTestId("phone-workflow-step");
    await expect(steps).toHaveCount(4);
    expect(await steps.evaluateAll((els) => els.map((el) => el.getAttribute("data-step-id")))).toEqual([
      "n_stripe_webhook",
      "n_large",
      "n_discord_notify",
      "n_skip",
    ]);
    await expect(steps.first().getByTestId("phone-workflow-step-owner")).toContainText("Trigger");
    await expect(page.getByTestId("phone-workflow-branch-label")).toHaveText(["If yes", "If no"]);
    await expect(page.getByTestId("phone-workflow-branch").first().getByTestId("phone-workflow-step-name")).toHaveText("Post Alert to Discord #ops");
    await expect(page.getByTestId("phone-workflow-branch").nth(1).getByTestId("phone-workflow-step-name")).toHaveText("Keep the payment id");
    // Read-only: no inspector, no canvas, no control of any kind in the page area.
    await expect(page.locator('[data-testid="phone-page"] button, [data-testid="phone-page"] input, [data-testid="phone-page"] [role="button"]')).toHaveCount(
      0,
    );
    await checkScreen(page, "phone workflow steps");

    await page.getByTestId("phone-workflow-back").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/workflows$`));
    await expect(rows).toHaveCount(2);

    // Nothing the phone loaded was React Flow's code.
    expect(flowCode).toEqual([]);

    // The check sees React Flow when it does load: the desktop Workflows page loads its chunk, and the canvas shows.
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.goto(`/p/${PROJECT}/workflows/${WORKFLOW}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 20_000 });
    expect(flowCode.length).toBeGreaterThan(0);
  });
});
