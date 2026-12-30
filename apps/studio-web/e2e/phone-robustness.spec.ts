// Story 13.5 (audit P1-13, P1-14, P1-16): the phone at 390px, in Chromium and in mobile WebKit (the phone-webkit
// project). A project that fails to load shows an error with Retry, which the route guard allows, and Retry loads it; every
// tap target on the phone pages and in the account menu is at least 44px each way; Reject and Accept sit at least 16px
// apart; and Accept warns when the app changed since the agent's suggestion was based on it.
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, settlePhone } from "./phone-guard.ts";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";

const test = studioTest();

const TOUCH = 44;
const SPACED = 16;

interface Seeded {
  project: string;
  proposalId: string;
  baseRev: number;
  nowRev: number;
}

/** Alice's project with a brick and a workflow; the agent suggests a change, then Alice changes the app, so it is out of date. */
async function seed(project: string): Promise<Seeded> {
  const token = await e2eProjectToken(project);
  const owner = async (summary: string, ops: unknown[]) => {
    const res = await e2eOwnerApi(`/api/projects/${project}/ops`, { summary, ops });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return res.body as { revision?: number };
  };
  const first = await owner("Seed the phone robustness project", [
    { opId: "pr-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    {
      opId: "pr-2",
      type: "add_workflow",
      workflow: { id: "wf-robust", name: "Robust Flow", nodes: [{ id: "n-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }], edges: [] },
    },
  ]);
  const proposed = (await (
    await fetch(`${API}/api/projects/${project}/ops`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "propose",
        summary: "Turn on the audit trail",
        ops: [{ opId: "pr-3", type: "enable_brick", brickId: "audit-trail", config: {} }],
      }),
    })
  ).json()) as { status?: string; proposalId?: string };
  expect(proposed.status, JSON.stringify(proposed)).toBe("pending");
  const second = await owner("Alice changes the app after the suggestion", [{ opId: "pr-4", type: "enable_brick", brickId: "dynamic-entities", config: {} }]);
  const baseRev = Number(first.revision ?? 1);
  const nowRev = Number(second.revision ?? baseRev + 1);
  return { project, proposalId: String(proposed.proposalId), baseRev, nowRev };
}

/** Every visible tap target in the phone frame and in an open menu smaller than 44px either way. */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate((min) => {
    const roots = [document.querySelector('[data-testid="phone-frame"]'), ...document.querySelectorAll('[role="menu"]')].filter(Boolean) as Element[];
    const selector = 'button, a[href], summary, select, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="tab"]';
    const small: string[] = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll(selector)) {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (box.width === 0 || box.height === 0 || style.visibility === "hidden") continue;
        if (box.width < min || box.height < min) {
          const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("data-testid") || el.tagName).trim().slice(0, 40);
          small.push(`${Math.round(box.width)}x${Math.round(box.height)} ${name}`);
        }
      }
    }
    return small;
  }, TOUCH);
}

async function expectTouchTargets(page: Page, label: string): Promise<void> {
  await settlePhone(page, 5_000);
  // Polled: an opening menu is measured mid-animation (scaled a little under its size) on a slow runner.
  await expect.poll(() => smallTargets(page), { message: `${label}: tap targets under ${TOUCH}px`, timeout: 5_000 }).toEqual([]);
}

test.describe("Story 13.5: phone robustness", () => {
  let seeded: Seeded;
  test.beforeAll(async () => {
    test.setTimeout(120_000);
    seeded = await seed(`phone-robust-${Date.now().toString(36)}`);
  });

  test.beforeEach(async ({ page }) => {
    const signedIn = await page.request.post("/api/auth/sign-in/email", { data: { email: "alice@example.com", password: "password12345" } });
    expect(signedIn.ok()).toBe(true);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("a project that fails to load shows an error with Retry, not a skeleton; Retry loads it", async ({ page }) => {
    const { project } = seeded;
    let failing = true;
    // The project's state comes from its detail read and its socket: both fail until Retry.
    await page.route(new RegExp(`/api/projects/${project}(\\?.*)?$`), (route) =>
      failing ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }) }) : route.fallback(),
    );
    await page.routeWebSocket(new RegExp(`/api/projects/${project}/ws`), (ws) => {
      if (!failing) ws.connectToServer();
    });
    await page.goto(`/p/${project}/overview`);
    const error = page.getByTestId("phone-load-error");
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(error).toContainText("Studio couldn't load");
    await expect(page.getByTestId("phone-overview")).toHaveCount(0);
    const retry = page.getByTestId("phone-load-retry");
    await expect(retry).toHaveAttribute("data-phone-action", "retry");
    await expectNoEditingSurface(page, "phone load error");
    await expectNoHorizontalOverflow(page, "phone load error");
    await expectTouchTargets(page, "phone load error");
    await expectAxeClean(page, "phone load error");

    failing = false;
    await retry.click();
    await expect(page.getByTestId("phone-overview")).toHaveAttribute("data-state", "content", { timeout: 15_000 });
    await expect(error).toHaveCount(0);
  });

  test("Accept warns when the suggestion is out of date; Reject and Accept are 44px and 16px apart", async ({ page }) => {
    const { project, proposalId, baseRev, nowRev } = seeded;
    await page.goto(`/p/${project}/inbox/${proposalId}`);
    const accept = page.getByTestId("phone-inbox-accept");
    await expect(accept).toBeVisible({ timeout: 15_000 });
    const stale = page.getByTestId("phone-inbox-stale");
    await expect(stale).toContainText(`based on revision ${baseRev}, now revision ${nowRev}`);
    await expect(stale).toContainText("Check the changes before accepting.");

    const a = (await accept.boundingBox())!;
    const r = (await page.getByTestId("phone-inbox-reject").boundingBox())!;
    for (const box of [a, r]) {
      expect(box.height).toBeGreaterThanOrEqual(TOUCH);
      expect(box.width).toBeGreaterThanOrEqual(TOUCH);
    }
    const dx = Math.max(0, a.x - (r.x + r.width), r.x - (a.x + a.width));
    const dy = Math.max(0, a.y - (r.y + r.height), r.y - (a.y + a.height));
    expect(Math.max(dx, dy), "Reject and Accept are spaced").toBeGreaterThanOrEqual(SPACED);
    await expectTouchTargets(page, "phone Inbox item");
    await expectNoEditingSurface(page, "phone Inbox item");
    await expectAxeClean(page, "phone Inbox item");
  });

  test("every tap target on the phone pages and in the account menu is at least 44px", async ({ page }) => {
    const { project } = seeded;
    const pages: Array<[string, string]> = [
      ["overview", "phone-overview"],
      ["inbox", "phone-inbox"],
      ["history", "phone-history"],
      ["deploys", "phone-deploys"],
      ["workflows", "phone-workflows"],
      ["workflows/wf-robust", "phone-workflow"],
    ];
    for (const [path, testId] of pages) {
      await page.goto(`/p/${project}/${path}`);
      await expect(page.getByTestId(testId)).toBeVisible({ timeout: 15_000 });
      await expectTouchTargets(page, `phone ${path}`);
      await expectNoHorizontalOverflow(page, `phone ${path}`);
    }
    await page.getByTestId("phone-account-trigger").click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expectTouchTargets(page, "phone account menu");
    await page.keyboard.press("Escape");
  });
});
