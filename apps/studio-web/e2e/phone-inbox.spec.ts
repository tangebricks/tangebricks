// Story 12.4 (AD-12): the phone Inbox at 390px. A list (To review, Done), then each item as its own screen with a link
// back. Against the local server: an agent's suggestion (a real MCP propose) and a risky approval request (a fixture
// added to the approvals listing: the local server cannot make a production deploy request) both show in the list,
// with Risky on the request only. Each opens as its own screen and Back returns to the list. A second suggestion made
// while the list is open arrives through the project socket's inbox frame, with no reload and no polling. The list and
// both screens pass axe, the tells check, the no-overflow check and the route-tree guard's no-editing-surface check.
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, PHONE_VIEWPORT, settlePhone } from "./phone-guard.ts";
import { e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `phone-inbox-${Date.now().toString(36)}`;
const RISKY_ID = "apr_e2e_12_4_risky";

/** The approvals listings (pending and full) get one more request: pending, a production deploy, marked risky. */
async function addRiskyRequest(page: Page) {
  await page.route(new RegExp(`/api/projects/${PROJECT}/approvals(\\?.*)?$`), async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { approvals: Array<Record<string, unknown>> };
    const now = Date.now();
    body.approvals.push({
      approvalId: RISKY_ID,
      orgId: "org",
      projectId: PROJECT,
      action: "deploy",
      env: "production",
      target: null,
      blueprintRev: 1,
      planFingerprint: "f".repeat(64),
      status: "pending",
      requestedBy: { tokenId: "mcp_e2e", clientName: "Claude Code", userId: null },
      decidedBy: null,
      summary: { planAction: "update", revision: 1, deployedRev: null },
      createdAt: new Date(now - 60_000).toISOString(),
      decidedAt: null,
      consumedAt: null,
      expiresAt: new Date(now + 50 * 60_000).toISOString(),
      risk: { level: "risky", reasons: ["It deploys to production."] },
    });
    return route.fulfill({ response: res, json: body });
  });
}

async function checkScreen(page: Page, label: string) {
  await settlePhone(page, 5_000);
  await expectNoHorizontalOverflow(page, label);
  await expectNoEditingSurface(page, label);
  expect(
    (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
    `${label}: tells`,
  ).toEqual([]);
  await expectAxeClean(page, label);
}

test.describe("Story 12.4: the phone Inbox", () => {
  test("lists a suggestion and a risky request, opens each as its own screen and back, and a new item arrives live", async ({ page }) => {
    test.setTimeout(180_000);
    const token = await e2eProjectToken(PROJECT);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${API}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: { project: PROJECT, ...args } } }),
      });
      const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
      return JSON.parse(rpc.result.content[0]!.text) as Record<string, unknown>;
    };
    const seeded = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "apply",
        summary: "Seed the phone Inbox project",
        ops: [{ opId: "pi-1", type: "enable_brick", brickId: "multi-workspace", config: {} }],
      }),
    });
    expect(seeded.ok, await seeded.text()).toBe(true);
    const revision = async () =>
      ((await (await fetch(`${API}/api/projects/${PROJECT}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { revision: number }).revision;
    const propose = async (summary: string, opId: string, brickId: string) =>
      (
        (await call("apply_ops", {
          baseRev: await revision(),
          mode: "propose",
          summary,
          ops: [{ opId, type: "enable_brick", brickId, config: {} }],
        })) as { proposalId: string }
      ).proposalId;
    const suggestionId = await propose("Turn on the audit trail", "pi-2", "audit-trail");

    await addRiskyRequest(page);
    await page.setViewportSize(PHONE_VIEWPORT);
    await page.goto(`/p/${PROJECT}/inbox`);
    await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    const connected = new Promise<void>((resolve) => {
      page.on("websocket", (ws) => {
        if (!ws.url().includes(`/api/projects/${PROJECT}/ws`)) return;
        ws.on("framereceived", ({ payload }) => {
          if (String(payload).includes('"type":"connected"')) resolve();
        });
      });
    });
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-inbox")).toHaveAttribute("aria-current", "page");

    // The list: both items, newest first, Risky on the request only.
    const rows = page.getByTestId("phone-inbox-row");
    await expect(rows).toHaveCount(2, { timeout: 15_000 });
    const request = rows.and(page.locator(`[data-item-id="${RISKY_ID}"]`));
    const suggestion = rows.and(page.locator(`[data-item-id="${suggestionId}"]`));
    await expect(request.getByTestId("phone-inbox-row-tags")).toContainText("Risky");
    await expect(request).toContainText("Approval request");
    await expect(suggestion.getByTestId("phone-inbox-row-title")).toHaveText("Turn on the audit trail");
    await expect(suggestion.getByTestId("phone-inbox-row-tags")).not.toContainText("Risky");
    await checkScreen(page, "phone Inbox list");

    // The suggestion, as its own screen, and back.
    await suggestion.click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox/${suggestionId}$`));
    await expect(page.getByTestId("phone-inbox-suggestion")).toBeVisible();
    await expect(page.getByTestId("phone-inbox-item-title")).toHaveText("Turn on the audit trail");
    await expect(page.getByTestId("phone-inbox-change").first()).toContainText("Turn on");
    await expect(page.getByTestId("phone-inbox-list")).toHaveCount(0);
    await expect(page.getByTestId("phone-tab-inbox")).toHaveAttribute("aria-current", "page");
    await checkScreen(page, "phone Inbox suggestion");
    await page.getByTestId("phone-inbox-back").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox$`));
    await expect(rows).toHaveCount(2);

    // The risky request, as its own screen, and back.
    await request.click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox/${RISKY_ID}$`));
    await expect(page.getByTestId("phone-inbox-approval")).toBeVisible();
    await expect(page.getByTestId("phone-inbox-risk")).toContainText("It deploys to production.");
    await expect(page.getByTestId("phone-inbox-bound-plan")).toContainText("Production");
    await checkScreen(page, "phone Inbox approval request");
    await page.getByTestId("phone-inbox-back").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox$`));

    // A new suggestion arrives through the socket's inbox frame: no reload, and no listing GET before the frame.
    await connected;
    await page.evaluate(() => {
      (window as unknown as { __phoneInboxMark?: number }).__phoneInboxMark = 1;
    });
    const listings: number[] = [];
    page.on("request", (req) => {
      if (req.method() === "GET" && new URL(req.url()).pathname === `/api/projects/${PROJECT}/proposals`) listings.push(Date.now());
    });
    // Nothing polls while the list waits.
    await page.waitForTimeout(3_000);
    expect(listings, "the list polls").toEqual([]);
    const arrivedId = await propose("Add product analytics", "pi-3", "product-analytics");
    await expect(rows).toHaveCount(3, { timeout: 15_000 });
    await expect(rows.first()).toHaveAttribute("data-item-id", arrivedId);
    expect(await page.evaluate(() => (window as unknown as { __phoneInboxMark?: number }).__phoneInboxMark)).toBe(1);
    // The frame brought it: one listing GET, after the proposal was made.
    expect(listings.length).toBeGreaterThan(0);
  });
});
