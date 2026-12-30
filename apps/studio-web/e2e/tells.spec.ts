// Story 7.2 (AD-6): the tells check. Every key page is measured for the tells in tells.ts and compared with the tells
// section of apps/studio-web/ui-baseline.json: a count above its baseline, or a tell a page has no entry for, fails.
// Legacy pages carry today's tells in the baseline; the gallery and every new page start with none. A seeded fixture
// proves each tell is caught.
//
// Lower the baseline after fixing a tell: `UI_BASELINE_UPDATE=1 npx playwright test apps/studio-web/e2e/tells.spec.ts`
// (it never adds or raises a count). `UI_BASELINE_UPDATE=init` also lowers, and adds today's counts for any legacy page
// that has no entry yet; it was used once to create the baseline. Any other value fails the test.
import { randomBytes } from "node:crypto";
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Cookie, Page } from "@playwright/test";
import type { Op } from "@tangebricks/blueprint";
import {
  compareWithBaseline,
  formatChange,
  isLegacyTellsPage,
  lowerBaseline,
  readUiBaseline,
  rekeyTells,
  writeUiBaseline,
} from "../../../scripts/lib/ui-baseline.ts";
import type { Counts } from "../../../scripts/lib/ui-baseline.ts";
import { TELLS, countTells, measureTells } from "./tells.ts";
import type { TellFinding } from "./tells.ts";

const test = studioTest();

// Story 8.7: History is a new page now (src/pages/history), measured below with no baseline entry; so is Overview
// (story 8.8, src/pages/overview), Connections (story 11.10, src/pages/connections) and Connected apps (story 11.19,
// src/pages/connected).
const LEGACY_NAV = ["bricks", "data", "workflows"] as const;

// The same two revisions studio-server.ts commits to acme-saas, committed to this spec's own project (see below).
const SEED_REVISIONS: Array<{ author: Record<string, string>; summary: string; ops: Op[] }> = [
  {
    author: { type: "human", id: "alice" },
    summary: "Enable core workspace, wallet, and entity bricks",
    ops: [
      { opId: "tells-1a", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "tells-1b", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
      { opId: "tells-1c", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    ],
  },
  {
    author: { type: "agent", id: "claude-1", client: "Claude Desktop" },
    summary: "Add invoices entity and wf-billing workflow",
    ops: [
      {
        opId: "tells-2a",
        type: "add_entity",
        entity: {
          name: "invoices",
          workspaceScoped: true,
          fields: [
            { name: "title", type: "text", required: true, maxLength: 160 },
            { name: "amount_cents", type: "number", required: true, min: 0 },
          ],
        },
      },
      {
        opId: "tells-2b",
        type: "add_workflow",
        workflow: {
          id: "wf-billing",
          name: "Invoice Billing Flow",
          nodes: [
            { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
            { id: "node-pick", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
          ],
          edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
        },
      },
    ],
  },
];

/**
 * Signs up a user of its own with a fresh org and one project carrying the seed revisions. Earlier specs change the
 * seeded users' orgs and projects (connections, deploys, connected projects), so measuring those would make the counts
 * depend on which specs ran first.
 */
async function signUpWithSeededProject(request: APIRequestContext): Promise<{ project: string; orgId: string }> {
  // Unique across parallel workers and repeats (two can start in the same millisecond).
  const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const email = `tells-${id}@example.com`;
  const password = "tellspassword123";
  const signUp = await request.post("/api/auth/sign-up/email", { data: { name: "Tells Check", email, password } });
  expect(signUp.ok(), await signUp.text()).toBe(true);
  const signIn = await request.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(signIn.ok(), await signIn.text()).toBe(true);
  const org = await request.post("/api/orgs", { data: { name: "Tells Org", slug: `tells-${id}` } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = ((await org.json()) as { org: { id: string } }).org.id;
  const project = `tells-${id}`;
  const created = await request.post(`/api/orgs/${encodeURIComponent(orgId)}/projects`, { data: { project } });
  expect(created.ok(), await created.text()).toBe(true);
  for (const revision of SEED_REVISIONS) {
    const res = await request.post(`/api/projects/${project}/ops`, { data: revision });
    expect(res.ok(), await res.text()).toBe(true);
  }
  return { project, orgId };
}

/**
 * What a recent revision marks for about four seconds (store `highlightedTargets`): a highlighted brick card, data table
 * row or workflow step, and its author chip ("👤 <user>", "🤖 <agent>"). A page loaded just after the seed revisions can
 * catch them in the live catch-up; they are not part of the page, so they must be gone before it is measured.
 */
// The gallery's step cards (story 9.1) show an author on purpose; they are part of that page, so they are left out.
const SEED_HIGHLIGHTS = [
  '[data-highlighted="true"]',
  '[data-testid^="brick-author-badge-"]',
  '[data-testid^="entity-author-badge-"]',
  '[data-testid^="node-author-badge-"]',
]
  .map((selector) => `${selector}:not([data-testid="gallery-canvas"] *)`)
  .join(", ");

/** Waits until no revision highlight is shown (they expire on their own; no fixed sleep), then for the page to settle. */
async function settleWithoutHighlights(page: Page) {
  await settle(page);
  await expect(page.locator(SEED_HIGHLIGHTS)).toHaveCount(0, { timeout: 15_000 });
  await settle(page);
}

/** Network idle, fonts loaded, then no DOM change for a while: late renders (catalog, sync status) have landed. */
async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        let timer = setTimeout(finish, 1_000);
        const observer = new MutationObserver(() => {
          clearTimeout(timer);
          timer = setTimeout(finish, 1_000);
        });
        const deadline = setTimeout(finish, 10_000);
        function finish() {
          observer.disconnect();
          clearTimeout(timer);
          clearTimeout(deadline);
          done();
        }
        observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      }),
  );
}

interface KeyPage {
  key: string;
  open(page: Page, seeded: { project: string; orgId: string }): Promise<void>;
}

const KEY_PAGES: KeyPage[] = [
  {
    key: "/_gallery",
    async open(page) {
      await page.goto("/_gallery");
      await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    },
  },
  // Each legacy page is opened at its own URL (story 7.8) and keyed by that URL's route (re-keyed in 7.11 from its old
  // `/?nav=<page>` link, which rekeyTells maps).
  ...LEGACY_NAV.map((nav): KeyPage => ({
    key: `/p/$project/${nav}`,
    async open(page, { project }) {
      await page.goto(`/p/${project}/${nav}`);
      await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId(`view-${nav}`)).toBeVisible({ timeout: 15_000 });
    },
  })),
  // Story 8.1: the Inbox, the first new page in the shell. It has no baseline entry, so any tell on it fails.
  {
    key: "/p/$project/inbox",
    async open(page, { project }) {
      await page.goto(`/p/${project}/inbox`);
      await expect(page.getByTestId("view-inbox")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="view-inbox"] [data-slot="list"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 8.8: Overview, a new page. Its legacy baseline entry is gone, so any tell on it fails.
  {
    key: "/p/$project/overview",
    async open(page, { project }) {
      await page.goto(`/p/${project}/overview`);
      await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="overview-status"]:not([data-next-action="loading"])')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="overview-activity"] [data-slot="list"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 11.10: Connections, a new page. Its legacy baseline entry is gone, so any tell on it fails.
  {
    key: "/p/$project/connections",
    async open(page, { project }) {
      await page.goto(`/p/${project}/connections`);
      await expect(page.getByTestId("view-connections")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="cloudflare-account"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("secrets-section").getByRole("status")).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByTestId("app-connections").getByRole("status")).toHaveCount(0, { timeout: 15_000 });
    },
  },
  // Story 8.7: History, a new page. Its legacy baseline entry is gone, so any tell on it fails.
  {
    key: "/p/$project/history",
    async open(page, { project }) {
      await page.goto(`/p/${project}/history`);
      await expect(page.getByTestId("view-history")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid="view-history"] [data-slot="list"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 11.6: Monitor, a new page with no baseline entry (the seeded project runs nothing, so its teaching empty state).
  {
    key: "/p/$project/monitor",
    async open(page, { project }) {
      await page.goto(`/p/${project}/monitor`);
      await expect(page.locator('[data-testid="view-monitor"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 11.19: Connected apps, an org page rebuilt from ui components. Its legacy baseline entry is gone, so any tell
  // on it fails (the seeded org has no connected app: the teaching empty state and the page actions).
  {
    key: "/o/$org/connected",
    async open(page, { orgId }) {
      await page.goto(`/o/${encodeURIComponent(orgId)}/connected`);
      await expect(page.locator('[data-testid="view-connected"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 11.13: Agents, a new page with no baseline entry (the seeded project's agents, as its owner sees them).
  {
    key: "/p/$project/agents",
    async open(page, { project }) {
      await page.goto(`/p/${project}/agents`);
      await expect(page.locator('[data-testid="view-agents"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
  // Story 11.16: Settings, a new page with no baseline entry (the seeded project's members, as its owner sees them).
  {
    key: "/p/$project/settings",
    async open(page, { project }) {
      await page.goto(`/p/${project}/settings`);
      await expect(page.locator('[data-testid="settings-members"]:not([data-state="loading"])')).toBeVisible({ timeout: 15_000 });
    },
  },
];

function describeFindings(findings: TellFinding[], tell: string): string[] {
  return findings.filter((f) => f.tell === tell).map((f) => `      ${f.signature}  "${f.sample}"`);
}

test.describe("tells check", () => {
  // Story 8.13: one test per key page, each with its own timeout, so a slow page (two builds sharing the machine) no
  // longer spends the time of every page after it. The seeded user signs up once for the file; each page test opens
  // with its session cookies.
  let seeded: { project: string; orgId: string };
  let cookies: Cookie[];
  test.beforeAll(async ({ browser }, testInfo) => {
    const { baseURL, extraHTTPHeaders } = testInfo.project.use;
    const context = await browser.newContext({ baseURL, extraHTTPHeaders });
    try {
      seeded = await signUpWithSeededProject(context.request);
      cookies = (await context.storageState()).cookies;
    } finally {
      await context.close();
    }
  });

  for (const keyPage of KEY_PAGES) {
    test(`${keyPage.key} holds no tells beyond the baseline`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.context().addCookies(cookies);
      await keyPage.open(page, seeded);
      await settleWithoutHighlights(page);
      const findings = await measureTells(page);
      if (process.env.TELLS_DEBUG)
        console.log("PAGE", keyPage.key, JSON.stringify(findings.map((f) => `${f.tell} ${f.signature.slice(0, 60)} ${f.sample.slice(0, 30)}`)));
      const actual: Counts = { [keyPage.key]: countTells(findings) };
      const measured = [keyPage.key];

      // Read per page: in update mode the page before this one may have lowered the file (the tests run one at a time).
      const read = readUiBaseline();
      expect(read.errors).toEqual([]);
      let baseline = { lint: read.baseline.lint, tells: rekeyTells(read.baseline.tells) };
      const mode = process.env.UI_BASELINE_UPDATE;
      if (mode !== undefined && mode !== "" && mode !== "1" && mode !== "init") {
        throw new Error(`UI_BASELINE_UPDATE must be 1 (lower counts) or init (also add legacy pages with no entry), got ${JSON.stringify(mode)}`);
      }
      if (mode === "1" || mode === "init") {
        const tells = lowerBaseline(baseline.tells, actual, measured);
        if (mode === "init" && !(keyPage.key in baseline.tells) && isLegacyTellsPage(keyPage.key) && Object.keys(actual[keyPage.key]!).length > 0) {
          tells[keyPage.key] = actual[keyPage.key]!;
        }
        baseline = { lint: baseline.lint, tells };
        writeUiBaseline(baseline);
      }

      const { grown, added, shrunk } = compareWithBaseline(actual, baseline.tells, measured);
      const failures: string[] = [];
      for (const [kind, changes] of [
        ["added", added],
        ["grown", grown],
      ] as const) {
        for (const c of changes) {
          failures.push(formatChange(kind, c, "tell"));
          failures.push(...describeFindings(findings, c.rule));
        }
      }
      if (shrunk.length > 0) {
        test.info().annotations.push({
          type: "baseline",
          description: `Fewer tells than the baseline allows; lower it with UI_BASELINE_UPDATE=1:\n${shrunk.map((c) => formatChange("shrunk", c, "tell")).join("\n")}`,
        });
      }
      expect(failures, `Tells beyond apps/studio-web/ui-baseline.json (the baseline may only shrink):\n${failures.join("\n")}`).toEqual([]);
    });
  }

  test("each tell is caught on a seeded fixture, and good UI shows none", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await settle(page);

    await page.evaluate(() => {
      const style = document.createElement("style");
      style.textContent =
        ".tells-ok:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; } .tells-ring:focus-visible { outline: none; box-shadow: 0 0 0 2px currentColor; }";
      document.head.append(style);

      const bad = document.createElement("section");
      bad.id = "tells-bad";
      bad.innerHTML = `
        <span class="tf-small-text" style="font-size: 11px">Updated 5 min ago</span>
        <span class="tf-tracked-caps" style="text-transform: uppercase; letter-spacing: 0.08em">Status</span>
        <span class="tf-emoji">Deployed 🚀</span>
        <div class="tf-coloured-glow" style="box-shadow: 0 0 16px rgb(245 158 11 / 0.6)">Glow</div>
        <div class="tf-non-token-gradient" style="background-image: linear-gradient(rgb(14 14 14), rgb(40 40 40))">Gradient</div>
        <button type="button" class="tf-radius-a tells-ok" style="border-radius: 4px; background: rgb(30 30 30)">Four</button>
        <button type="button" class="tf-radius-b tells-ok" style="border-radius: 4px; background: rgb(30 30 30)">Four</button>
        <button type="button" class="tf-radius-c tells-ok" style="border-radius: 8px; padding: 8px 12px; background: rgb(30 30 30)">Eight</button>
        <button type="button" class="tf-no-focus-ring" style="outline: none; border-radius: 4px; background: rgb(30 30 30)">No ring</button>
        <button type="button" class="tf-disabled-primary platinum" disabled style="border-radius: 4px">Deploy</button>`;
      document.body.append(bad);

      const good = document.createElement("section");
      good.id = "tells-good";
      good.innerHTML = `
        <button type="button" class="tells-ring rounded" style="background: rgb(26 28 32)">Ring from a shadow</button>
        <p class="type-body">The agent proposed a new data table.</p>
        <span class="type-micro">Preview</span>
        <p class="type-caption">Changes not live</p>
        <div class="elev-2 rounded-md p-4">A panel</div>
        <div class="elev-3 rounded-md p-4">A popover</div>
        <a href="#tells-good" class="tells-ok">Open the change</a>
        <a href="#tells-good" class="elev-2 rounded tells-ok">The current nav item (a control, not a panel)</a>
        <button type="button" class="platinum rounded tells-ok">Accept 3 changes</button>
        <button type="button" class="rounded tells-ok" style="background: rgb(26 28 32)">Reject</button>
        <button type="button" class="platinum rounded" disabled aria-describedby="tells-good-reason">Deploy</button>
        <p id="tells-good-reason" class="type-caption">Connect Cloudflare before you deploy.</p>
        <span class="rounded-full bg-surface-3 px-2 type-micro">Live</span>`;
      // First in the page, so the Tab that measureTells presses focuses it before its own snapshot is taken.
      document.body.prepend(good);
    });

    // Measured first: its Tab lands on the shadow-ring button, which must still count as having a ring.
    const good = await measureTells(page, "#tells-good");
    expect(good).toEqual([]);

    const bad = await measureTells(page, "#tells-bad");
    const caught = new Set(bad.map((f) => f.tell));
    for (const tell of TELLS) expect(caught, `${tell} was not caught: ${JSON.stringify(bad)}`).toContain(tell);
    expect(bad.find((f) => f.tell === "small-text")?.signature).toBe("span.tf-small-text");
    expect(bad.find((f) => f.tell === "no-focus-ring")?.signature).toBe("button.tf-no-focus-ring");
    expect(bad.find((f) => f.tell === "disabled-primary-without-reason")?.signature).toBe("button.platinum.tf-disabled-primary");
    expect(bad.filter((f) => f.tell === "mixed-radius")).toHaveLength(1);

    // A new page, or a new tell on a measured page, fails the comparison with the tell named.
    const { added } = compareWithBaseline({ "/_gallery": countTells(bad) }, readUiBaseline().baseline.tells);
    expect(added.map((c) => c.rule).sort()).toEqual([...TELLS].sort());
  });
});
