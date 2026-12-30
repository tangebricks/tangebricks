// Story 12.9 (EXPERIENCE.md History; AD-12): the phone History at 390px. A project in Acme with Alice's change, a
// suggested change Claude Desktop made and Alice accepted, and a real deploy (the agent asks, Alice approves, the agent
// deploys revision 2 to preview through the e2e backend's in-memory deploy client). The phone timeline shows the accept
// and the deploy, a revision opens as its own screen with what it changed and Back returns to the list, and there is no
// undo, restore or rollback control anywhere (the phone route guard's check). axe, the tells and no sideways scroll hold
// on the list and the revision screen.

import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, settlePhone } from "./phone-guard.ts";
import { e2eAcceptProposalAsOwner, e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `phone-history-${Date.now().toString(36)}`;
/** A Cloudflare token the e2e backend's fake deploy client accepts. */
const CF_TOKEN = "cf_scoped_valid_token_e2e_story129_7711";

interface Seeded {
  /** The revision the accepted suggestion made. */
  accepted: number;
  deployId: string;
}

/** Alice adds the invoices table (r1); Claude Desktop suggests the billing workflow and Alice accepts it (r2); the agent deploys r2 to preview. */
async function seed(): Promise<Seeded> {
  const token = await e2eProjectToken(PROJECT);
  const own = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
    summary: "Add the invoices table",
    ops: [
      { opId: "ph-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "ph-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      { opId: "ph-3", type: "add_entity", entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] } },
    ],
  });
  expect(own.status, JSON.stringify(own.body)).toBeLessThan(300);

  const agent = (path: string, body: Record<string, unknown>) =>
    fetch(`${API}/api/projects/${PROJECT}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const proposed = (await (
    await agent("/ops", {
      mode: "propose",
      summary: "Add the billing workflow",
      ops: [
        {
          opId: "ph-4",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
            edges: [],
          },
        },
      ],
    })
  ).json()) as { status?: string; proposalId?: string };
  expect(proposed.status, JSON.stringify(proposed)).toBe("pending");
  const accepted = await e2eAcceptProposalAsOwner(PROJECT, String(proposed.proposalId));
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);

  // A real deploy of revision 2 to preview: the agent asks, Alice approves, the agent deploys.
  const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
  const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
  expect(acme, "Alice's org").toBeTruthy();
  await holdAcmeCloudflareTokens();
  try {
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: CF_TOKEN,
      accountName: "E2E Story 12.9 Account",
      projectId: PROJECT,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const asked = (await (await agent("/environments/preview/deploy", {})).json()) as { error?: { code?: string; approvalId?: string } };
    expect(asked.error?.code, JSON.stringify(asked)).toBe("APPROVAL_REQUIRED");
    const approved = await e2eOwnerApi(`/api/projects/${PROJECT}/approvals/${asked.error!.approvalId}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
    const deployed = await agent("/environments/preview/deploy", { approvalId: asked.error!.approvalId });
    const body = (await deployed.json()) as { deployId?: string; revision?: number };
    expect(deployed.ok, JSON.stringify(body)).toBe(true);
    expect(body.revision).toBe(2);
    return { accepted: 2, deployId: String(body.deployId) };
  } finally {
    await releaseAcmeCloudflareTokens();
  }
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

/** No undo, restore, rollback or retention action: no control at all in the page area, and none of their words on a control. */
async function expectReadOnly(page: Page): Promise<void> {
  await expect(page.getByTestId("phone-page").locator("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /undo|revert|restore|roll ?back|retention/i })).toHaveCount(0);
}

test.describe("phone History", () => {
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

  test("the timeline shows the accept and the deploy; a revision opens as its own screen and Back returns; nothing can be undone or rolled back", async ({
    page,
  }) => {
    await page.goto(`/p/${PROJECT}/history`);
    await expect(page.getByTestId("phone-history")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-history")).toHaveAttribute("aria-current", "page");

    // The accepted suggestion (Claude Desktop's change, revision 2) and the deploy of it, newest first.
    const acceptRow = page.getByTestId(`phone-history-row-rev:${seeded.accepted}`);
    const deployRow = page.getByTestId(`phone-history-row-deploy:${seeded.deployId}`);
    await expect(acceptRow).toBeVisible({ timeout: 15_000 });
    await expect(acceptRow).toContainText(`revision ${seeded.accepted}`);
    await expect(deployRow).toContainText("Deployed revision 2 to preview");
    await expect(page.getByTestId("phone-history-row-rev:1")).toBeVisible();
    await expectReadOnly(page);
    await expectCleanScreen(page, "phone History timeline");

    // A filter is a link that puts it in the URL.
    await page.getByRole("list", { name: "Type" }).getByRole("link", { name: "Deploys" }).click();
    await expect(page).toHaveURL(/[?&]type=deploys/);
    await expect(page.getByTestId(`phone-history-row-rev:${seeded.accepted}`)).toHaveCount(0);
    await expect(deployRow).toBeVisible();
    await page.getByRole("list", { name: "Type" }).getByRole("link", { name: "All" }).click();
    await expect(acceptRow).toBeVisible();

    // A revision is its own screen: what it changed, and Open on desktop where the desktop has Undo.
    await acceptRow.getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/history/${seeded.accepted}$`));
    const revision = page.getByTestId("phone-history-revision");
    await expect(revision).toHaveAttribute("data-revision", String(seeded.accepted));
    await expect(page.getByTestId("phone-history-diff")).toContainText(/workflow/i, { timeout: 15_000 });
    await expect(page.getByTestId("phone-history-on-desktop")).toContainText("Undoing this change is done on a computer");
    await expect(page.getByTestId("phone-history")).toHaveCount(0);
    await expectReadOnly(page);
    await expectCleanScreen(page, "phone History revision");

    // Back (the browser's) returns to the timeline.
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/history$`));
    await expect(page.getByTestId("phone-history")).toBeVisible();
    await expect(acceptRow).toBeVisible();

    // The deploy opens too, and links to its revision; the screen's Back link returns as well.
    await deployRow.getByRole("link").click();
    await expect(page.getByTestId("phone-history-deploy")).toContainText("To preview");
    await expect(page.getByTestId("phone-history-show-revision")).toHaveText("Show revision 2");
    await expectReadOnly(page);
    await page.getByTestId("phone-history-back").click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/history$`));
    await expect(page.getByTestId("phone-history")).toBeVisible();
  });
});
