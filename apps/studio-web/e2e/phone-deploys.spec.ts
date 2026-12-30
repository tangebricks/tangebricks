// Story 12.13 (EXPERIENCE.md Deploys; AD-12): the phone Deploys at 390px. A project in Acme deployed (through the e2e
// backend's in-memory deploy client) to Preview once and to Production twice. The phone page stacks the three
// environment cards with their revisions and health words, shows Preview's history, and a card's link switches to
// Production's history (`?env=production`). There is no deploy, rollback, promote or upgrade control (the phone route
// guard's check). axe, the tells and no sideways scroll hold on both environments.

import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, settlePhone } from "./phone-guard.ts";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `phone-deploys-${Date.now().toString(36)}`;
/** A Cloudflare token the e2e backend's fake deploy client accepts. */
const CF_TOKEN = "cf_scoped_valid_token_e2e_story1213_5511";

interface Seeded {
  preview: number;
  production: number;
  productionDeploys: string[];
}

async function deploy(env: "preview" | "production") {
  const res = await e2eOwnerApi(`/api/projects/${PROJECT}/environments/${env}/deploy`, {});
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as { deployId?: string; revision?: number };
}

/** Core-auth with its secret bound (production refuses the stub identity), deployed to Preview, then to Production twice. */
async function seed(): Promise<Seeded> {
  await e2eProjectToken(PROJECT);
  const ops = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
    summary: "A deployable app",
    ops: [
      { opId: "pd-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "pd-identity", type: "set_identity", identity: "core-auth" },
    ],
  });
  expect(ops.status, JSON.stringify(ops.body)).toBeLessThan(300);
  const secret = await e2eOwnerApi(`/api/projects/${PROJECT}/secrets`, {
    ref: `sec_better_auth_secret_${PROJECT.replace(/-/g, "_")}`,
    kind: "brick_secret",
    label: "BETTER_AUTH_SECRET",
    appOrBrick: "core-auth",
    value: "e2e-story-12-13-auth-secret-0123456789abcdef",
    bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
  });
  expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
  const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
  const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
  expect(acme, "Alice's org").toBeTruthy();
  await holdAcmeCloudflareTokens();
  try {
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: CF_TOKEN,
      accountName: "E2E Story 12.13 Account",
      projectId: PROJECT,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    await deploy("preview");
    const first = await deploy("production");
    const more = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
      summary: "Add a workflow",
      ops: [
        {
          opId: "pd-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-credits",
            name: "Credit balance",
            nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
            edges: [],
          },
        },
      ],
    });
    expect(more.status, JSON.stringify(more.body)).toBeLessThan(300);
    // Production takes only what Preview runs.
    const preview = await deploy("preview");
    const second = await deploy("production");
    return { preview: preview.revision ?? 0, production: second.revision ?? 0, productionDeploys: [String(second.deployId), String(first.deployId)] };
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

/** No deploy, rollback, promote or upgrade control: no control at all in the page area. */
async function expectReadOnly(page: Page): Promise<void> {
  await expect(page.getByTestId("phone-page").locator("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /deploy|roll ?back|promote|upgrade|review/i })).toHaveCount(0);
}

test.describe("phone Deploys", () => {
  let seeded: Seeded;
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    seeded = await seed();
  });

  test.beforeEach(async ({ page }) => {
    const signedIn = await page.request.post("/api/auth/sign-in/email", { data: { email: "alice@example.com", password: "password12345" } });
    expect(signedIn.ok()).toBe(true);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("the three cards stack; switching to Production shows its history; nothing can be deployed, rolled back or upgraded", async ({ page }) => {
    await page.goto(`/p/${PROJECT}/deploys`);
    const view = page.getByTestId("phone-deploys");
    await expect(view).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-deploys")).toHaveAttribute("aria-current", "page");

    // The three cards, stacked: each name, health word and revision.
    for (const env of ["production", "preview", "sandbox"]) await expect(page.getByTestId(`phone-deploys-card-${env}`)).toBeVisible();
    await expect(page.getByTestId("phone-deploys-revision-production")).toHaveText(`r${seeded.production}`);
    await expect(page.getByTestId("phone-deploys-revision-preview")).toHaveText(`r${seeded.preview}`);
    await expect(page.getByTestId("phone-deploys-revision-sandbox")).toHaveCount(0);
    await expect(page.getByTestId("phone-deploys-health-sandbox")).toHaveText("Not deployed");
    await expect(page.getByTestId("phone-deploys-health-production")).not.toHaveText("");
    const production = await page.getByTestId("phone-deploys-card-production").boundingBox();
    const preview = await page.getByTestId("phone-deploys-card-preview").boundingBox();
    expect(preview!.y, "the cards stack").toBeGreaterThan(production!.y + production!.height - 1);
    await expect(page.getByTestId("phone-deploys-history")).toHaveAttribute("data-env", "preview");
    await expectReadOnly(page);
    await expectCleanScreen(page, "phone Deploys, Preview");

    // Production's history, from its card's link, in the URL.
    await page.getByTestId("phone-deploys-show-production").click();
    await expect(page).toHaveURL(/[?&]env=production/);
    await expect(view).toHaveAttribute("data-env", "production");
    await expect(page.getByTestId("phone-deploys-card-production")).toHaveAttribute("data-selected", "true");
    const history = page.getByTestId("phone-deploys-history");
    await expect(history).toHaveAttribute("data-env", "production");
    await expect(history.locator("[data-testid^=phone-deploys-row-]")).toHaveCount(2);
    await expect(page.getByTestId(`phone-deploys-row-${seeded.productionDeploys[0]}`)).toHaveAttribute("data-live", "true");
    await expect(page.getByTestId(`phone-deploys-row-${seeded.productionDeploys[1]}`)).toHaveAttribute("data-live", "false");
    await expect(page.getByTestId("phone-deploys-on-desktop")).toContainText("done on a computer");
    await expectReadOnly(page);
    await expectCleanScreen(page, "phone Deploys, Production");
  });
});
