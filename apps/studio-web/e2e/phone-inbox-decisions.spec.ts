// Story 12.5 (AD-9, AD-12, AD-13): the phone Inbox decisions at 390px, against the local server. An agent's non-risky
// suggestion (a real MCP propose) shows Reject and "Accept 1 change"; accepting it moves it out of To review. An agent's
// request to deploy production (a real APPROVAL_REQUIRED, risky by the server's risk) shows only Reject and "Review on
// desktop" with the item's link; a phone-marked approve of it, sent from the signed-in page around the UI, is refused by studio-api
// (RISKY_NEEDS_DESKTOP); Reject rejects it. Both screens pass axe, the tells check, the no-overflow check and the route
// guard's check (accept and reject are the only controls) with the bar shown.
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, PHONE_VIEWPORT, settlePhone } from "./phone-guard.ts";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `phone-decide-${Date.now().toString(36)}`;
/** A Cloudflare token the e2e backend's fake deploy client accepts. */
const CF_TOKEN = "cf_scoped_valid_token_e2e_story125_5512";

interface Seeded {
  suggestionId: string;
  approvalId: string;
}

/** The agent suggests turning on the audit trail (normal) and asks to deploy production (risky). */
async function seed(): Promise<Seeded> {
  const token = await e2eProjectToken(PROJECT);
  const agent = (path: string, body: Record<string, unknown>) =>
    fetch(`${API}/api/projects/${PROJECT}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  // Alice seeds an app that may go to production: Better Auth for sign-in, with its secret set.
  const seeded = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
    summary: "Seed",
    ops: [
      { opId: "pd-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "pd-1b", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "pd-1c", type: "set_identity", identity: "core-auth" },
    ],
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
  const secret = await e2eOwnerApi(`/api/projects/${PROJECT}/secrets`, {
    ref: `sec_${PROJECT.replace(/-/g, "_")}_better_auth_secret`,
    kind: "brick_secret",
    label: "BETTER_AUTH_SECRET",
    appOrBrick: "core-auth",
    value: "val_better_auth_secret_e2e_story125_123456",
    bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
  });
  expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
  const proposed = (await (
    await agent("/ops", {
      mode: "propose",
      summary: "Turn on the audit trail",
      ops: [{ opId: "pd-2", type: "enable_brick", brickId: "audit-trail", config: {} }],
    })
  ).json()) as { status?: string; proposalId?: string; proposal?: { risk?: { level?: string } } };
  expect(proposed.status, JSON.stringify(proposed)).toBe("pending");

  const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
  const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
  expect(acme, "Alice's org").toBeTruthy();
  await holdAcmeCloudflareTokens();
  try {
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: CF_TOKEN,
      accountName: "E2E Story 12.5 Account",
      projectId: PROJECT,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const asked = (await (await agent("/environments/production/deploy", {})).json()) as { error?: { code?: string; approvalId?: string } };
    expect(asked.error?.code, JSON.stringify(asked)).toBe("APPROVAL_REQUIRED");
    return { suggestionId: String(proposed.proposalId), approvalId: String(asked.error!.approvalId) };
  } finally {
    await releaseAcmeCloudflareTokens();
  }
}

async function expectCleanScreen(page: Page, label: string): Promise<void> {
  await settlePhone(page, 5_000);
  await expectNoHorizontalOverflow(page, label);
  await expectNoEditingSurface(page, label);
  expect(
    (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
    `${label}: tells`,
  ).toEqual([]);
  await expectAxeClean(page, label);
}

test.describe("Story 12.5: phone Inbox decisions", () => {
  let seeded: Seeded;
  test.beforeAll(async () => {
    test.setTimeout(120_000);
    seeded = await seed();
  });

  test.beforeEach(async ({ page }) => {
    const signedIn = await page.request.post("/api/auth/sign-in/email", { data: { email: "alice@example.com", password: "password12345" } });
    expect(signedIn.ok()).toBe(true);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("a non-risky suggestion is accepted whole and leaves the list", async ({ page }) => {
    await page.goto(`/p/${PROJECT}/inbox/${seeded.suggestionId}`);
    await expect(page.getByTestId("phone-inbox-suggestion")).toBeVisible({ timeout: 15_000 });
    const bar = page.getByTestId("phone-inbox-decide");
    await expect(bar.getByRole("button")).toHaveText(["Reject", "Accept 1 change"]);
    await expect(page.getByTestId("phone-inbox-review-on-desktop")).toHaveCount(0);
    await expectCleanScreen(page, "phone Inbox suggestion with the decision bar");

    const accepted = page.waitForResponse((r) => r.url().endsWith(`/proposals/${seeded.suggestionId}/accept`));
    await page.getByTestId("phone-inbox-accept").click();
    const answer = await accepted;
    expect(answer.status()).toBe(200);
    expect(answer.request().headers()["x-studio-client"]).toBe("phone");
    await expect(page.getByTestId("phone-inbox-decided")).toHaveText("Accepted.");
    await expect(bar).toHaveCount(0);

    await page.getByTestId("phone-inbox-back").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox$`));
    await expect(page.getByTestId("phone-inbox-list")).toBeVisible();
    await expect(page.locator(`[data-testid="phone-inbox-row"][data-item-id="${seeded.suggestionId}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-testid="phone-inbox-row"][data-item-id="${seeded.approvalId}"]`)).toHaveCount(1);
  });

  test("a risky approval request shows only Reject and Review on desktop; the server refuses a phone approve; it is rejected", async ({ page }) => {
    await page.goto(`/p/${PROJECT}/inbox/${seeded.approvalId}`);
    await expect(page.getByTestId("phone-inbox-approval")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-inbox-risk")).toContainText("production");
    const bar = page.getByTestId("phone-inbox-decide");
    await expect(bar.getByRole("button")).toHaveText(["Reject"]);
    await expect(page.getByTestId("phone-inbox-review-on-desktop")).toContainText("you can only reject it");
    await expect(page.getByTestId("phone-inbox-item-link")).toHaveText(new RegExp(`/p/${PROJECT}/inbox/${seeded.approvalId}$`));
    await expectCleanScreen(page, "phone Inbox risky request with the decision bar");

    // A phone-marked approve (the header the phone UI sends), with the page's own session, sent around the bar:
    // studio-api refuses it. An unmarked request is treated as a computer's; the mark guards the phone UI, not the person.
    const markedApprove = await page.evaluate(
      async ({ project, approvalId }) => {
        const res = await fetch(`/api/projects/${project}/approvals/${approvalId}/approve`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-studio-client": "phone" },
          body: "{}",
        });
        return { status: res.status, body: (await res.json()) as { error?: { code?: string } } };
      },
      { project: PROJECT, approvalId: seeded.approvalId },
    );
    expect(markedApprove.status).toBe(403);
    expect(markedApprove.body.error?.code).toBe("RISKY_NEEDS_DESKTOP");

    await page.getByTestId("phone-inbox-reject").click();
    await expect(page.getByTestId("phone-inbox-decided")).toHaveText("Rejected.");
    await expect(page.getByTestId("phone-inbox-approval")).toHaveAttribute("data-status", "rejected");
    await expect(bar).toHaveCount(0);
  });
});
