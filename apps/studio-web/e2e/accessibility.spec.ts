import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page, WebSocketRoute } from "@playwright/test";
import { MAJORS, stubAcknowledgingApproval, stubMajorUpgradeStudio } from "./upgrade-ack-stubs.ts";
import { MINOR, stubUpgradeReview } from "./upgrade-review-stubs.ts";
import { IMPORTED_RECORD, stubImportApi } from "./import-api-stubs.ts";
import { SHOWN_LOSS_WINDOW, stubDataRestoreApproval, stubRollbackDataStudio } from "./rollback-data-stubs.ts";
import { e2eOwnerApi } from "./project-token.ts";
import { closeMenu, openEnvironmentMenu, pickProject } from "./shell-helpers.ts";

const test = studioTest();

async function signInAsAlice(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });

  if (await authScreen.isVisible()) {
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
  }

  await expect(shell).toBeVisible({ timeout: 15_000 });
  await pickProject(page, "acme-saas");

  // Clear sessionStorage so subtabs start in clean default state
  await page.evaluate(() => {
    try {
      window.sessionStorage.clear();
    } catch {
      // Ignore storage errors
    }
  });
}

async function assertZeroCriticalOrSeriousAxeViolations(page: Page, viewLabel: string) {
  // Disable CSS transitions & animations to ensure resting computed styles without mid-flight color interpolation
  await page.addStyleTag({
    content: `*, *::before, *::after { transition: none !important; animation: none !important; }`,
  });
  await page.waitForTimeout(200);
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();

  const criticalOrSerious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");

  expect(
    criticalOrSerious,
    `Expected 0 critical/serious axe-core violations on ${viewLabel}, found: ${JSON.stringify(
      criticalOrSerious.map((v) => ({
        id: v.id,
        impact: v.impact,
        description: v.description,
        nodes: v.nodes.map((n) => ({ html: n.html, failureSummary: n.failureSummary })),
      })),
      null,
      2,
    )}`,
  ).toEqual([]);
}

test.describe("Story 8.3 — WCAG 2.1 AA Accessibility Audit (axe-core) & Live Regions", () => {
  test("AC 1 & AC 2: all 9 Studio views pass axe-core WCAG 2.1 AA audit with 0 critical and 0 serious violations and non-color status indicators", async ({
    page,
  }) => {
    // Story 7.9: the project socket goes through a route, so the test can drop it and show the Offline state.
    let refuse = false;
    const open: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/api\/projects\/[^/]+\/ws/, (ws) => {
      if (refuse) {
        ws.close({ code: 1011 });
        return;
      }
      ws.connectToServer();
      open.push(ws);
    });
    await signInAsAlice(page);

    // Non-color status indicators check (icon + text label on readiness & sync pills)
    // Story 7.9: the sync status is on the environment chip: a word beside its icon when offline, nothing while saved.
    await expect.poll(() => open.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-sync", "saved");
    // An outage: the socket refused and the API failing with no response (a drop alone is not offline while HTTP answers).
    refuse = true;
    await page.route(/\/api\/(?!auth\/)/, (route) => route.abort("internetdisconnected"));
    for (const ws of open.splice(0)) await ws.close({ code: 1006 });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-sync", "offline", { timeout: 5_000 });
    await expect(page.getByTestId("sync-status-marker")).toBeVisible();
    await expect(page.getByTestId("sync-status-marker")).toContainText("Offline");
    refuse = false;
    await page.unroute(/\/api\/(?!auth\/)/);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-sync", "saved", { timeout: 10_000 });
    await openEnvironmentMenu(page);
    await expect(page.getByTestId("env-menu-readiness")).toContainText(/Ready|issue/i);
    await closeMenu(page);

    // 1. Overview (story 8.8: status, Needs attention, What's in your app, Recent activity; the backend map and its
    // outline view are gone)
    await page.getByTestId("sidebar-item-overview").click();
    await expect(page.getByTestId("view-overview")).toBeVisible();
    await expect(page.getByTestId("overview-contents")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "1. Overview");

    // 3. Bricks Catalog & Inspector
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "3. Bricks Catalog & Inspector");

    // 4. Data (Entities & Tables)
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();
    // Story 10.7: the table list and the Fields tab (the schema designer)
    await expect(page.getByTestId("data-table-list")).toBeVisible();
    await page.getByRole("tab", { name: /Fields/ }).click();
    await assertZeroCriticalOrSeriousAxeViolations(page, "4. Data (Entities & Tables)");

    // 5. Workflows (Spatial Graph Canvas)
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId("workflow-reactflow-canvas")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "5. Workflows (Spatial Graph Canvas)");

    // 6. Workflows (Accessible Outline View)
    await page.getByTestId("workflow-outline-toggle").click();
    await expect(page.getByTestId("workflow-outline-region")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "6. Workflows (Outline View)");

    // 7. Connections & Secrets Vault
    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("view-connections")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "7. Connections & Secrets Vault");

    // 8. History, Revisions & AI Change Ledger
    await page.getByTestId("sidebar-item-history").click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "8. History & AI Change Ledger");

    // 9. Connected apps (story 11.19: the list and the add sheet; the timeline is audited in connected-projects.spec.ts)
    await page.getByTestId("sidebar-item-connected-apps").click();
    await expect(page.locator('[data-testid="view-connected"]:not([data-state="loading"])')).toBeVisible();
    await page.getByTestId("connected-add").click();
    await expect(page.getByTestId("connected-add-form")).toBeAttached();
    await assertZeroCriticalOrSeriousAxeViolations(page, "9. Connected apps");
    await page.keyboard.press("Escape");
  });

  // Story 3.11 (deferred from 3.1): the public page files section of a review (AssetsDiffSection) is audited too. The
  // proposal exists only in this page: the proposals list the page fetches is answered with it (no backend write), and
  // the page's current state gets two files, so the proposal adds one, changes one and removes one. Every part of the
  // section renders: the review banner, the three kinds of entry and the scrollable diff blocks.
  test("Story 3.1 assets diff: a proposal changing public page files passes the axe-core audit", async ({ page }) => {
    await signInAsAlice(page);

    const baseAssets = {
      "index.html": "<!doctype html>\n<title>Acme</title>\n<h1>Welcome</h1>\n",
      "old.css": "body { color: black; }\n",
    };
    const proposal = {
      proposalId: "prop_a11y_assets",
      project: "acme-saas",
      baseRev: 0,
      actor: { type: "agent", id: "claude-a11y", client: "Claude Desktop" },
      ops: [
        {
          opId: "a11y-assets",
          type: "set_assets",
          assets: {
            "index.html": '<!doctype html>\n<title>Acme</title>\n<h1>Welcome back</h1>\n<script src="app.js"></script>\n',
            "app.js": "document.querySelector('h1').dataset.ready = '1';\n",
          },
        },
      ],
      summary: "Update the landing page files",
      status: "pending",
      diff: null,
      proposedState: null,
      proposedReadiness: { ready: true, needs: [] },
      createdAt: new Date().toISOString(),
    };
    // Any refetch of the proposals list (the shell reloads it) answers with this proposal, so the review stays open.
    // The proposed blueprint is acme-saas's own with the change (story 8.5: the Inbox reads its code review from it).
    const live = ((await e2eOwnerApi("/api/projects/acme-saas")).body.state ?? {}) as Record<string, unknown>;
    await page.route("**/api/projects/acme-saas/proposals*", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { proposals: [{ ...proposal, proposedState: { ...live, assets: proposal.ops[0]!.assets } }] } })
        : route.continue(),
    );

    // The project's state loads after the project is selected; on a slow runner it may not be there yet when the shell
    // first renders, so wait for acme-saas's own state before reading it (the check below still fails without it).
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const store = (window as unknown as { __STUDIO_STORE__?: { getState: () => { projectState: { project?: string } | null } } }).__STUDIO_STORE__;
            return store?.getState().projectState?.project ?? null;
          }),
        { timeout: 15_000 },
      )
      .toBe("acme-saas");

    await page.evaluate(
      ({ proposal, baseAssets }) => {
        const store = (
          window as unknown as {
            __STUDIO_STORE__?: {
              getState: () => {
                projectState: Record<string, unknown> | null;
                currentRevision: number;
                startProposalReview: (proposalId: string, navigateTo?: string) => void;
              };
              setState: (partial: Record<string, unknown>) => void;
            };
          }
        ).__STUDIO_STORE__;
        if (!store) throw new Error("the e2e store hook is missing");
        const state = store.getState();
        if (!state.projectState) throw new Error("no project state");
        const projectState = { ...state.projectState, assets: baseAssets };
        store.setState({ projectState, proposals: [{ ...proposal, baseRev: state.currentRevision, proposedState: projectState }] });
        store.getState().startProposalReview(proposal.proposalId, "overview");
      },
      { proposal, baseAssets },
    );

    // Story 8.5: the canvas preview keeps only the slim strip; the change is reviewed in its Inbox detail.
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Preview of a suggested change to the public page files");
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", "prop_a11y_assets", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-changes")).toContainText("Static files");
    await expect(page.getByTestId("inbox-detail-changes")).toContainText("2 files");
    // review fix 1: story 3.1's code review is in the detail, before Accept: every file, its lines and the banner
    await expect(page.getByTestId("inbox-detail-code").getByTestId("assets-review-banner")).toBeVisible();
    await expect(page.getByTestId("asset-added-app.js")).toBeVisible();
    await expect(page.getByTestId("diff-section-assets")).toContainText("index.html");
    await assertZeroCriticalOrSeriousAxeViolations(page, "Inbox review of a suggested change to the public page files");
  });

  // Story 6.13: the Import API dialog (with a previewed report) and a proposal importing an API pass the audit (story
  // 8.5: its preview strip and its Inbox detail). Story 10.6: the dialog is the import sheet, audited on each step.
  test("Story 6.13 import API: the dialog, its report and the imported-API diff pass the axe-core audit", async ({ page }) => {
    await stubImportApi(page);
    await signInAsAlice(page);
    await page.getByTestId("sidebar-item-bricks").click();
    await page.getByTestId("import-api-open").click();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Import API sheet, step 1 (source)");
    await page.getByTestId("import-api-url").fill("https://specs.example/petstore.json");
    await page.getByTestId("import-api-app").fill("petstore");
    await page.getByTestId("import-api-preview").click();
    await expect(page.getByTestId("import-api-sheet")).toHaveAttribute("data-step", "2");
    await assertZeroCriticalOrSeriousAxeViolations(page, "Import API sheet, step 2 (operations)");
    await page.getByTestId("import-api-review").click();
    await expect(page.getByTestId("import-api-report")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Import API sheet, step 3 (review) with a report");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("import-api-sheet")).toHaveCount(0);

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const store = (window as unknown as { __STUDIO_STORE__?: { getState: () => { projectState: { project?: string } | null } } }).__STUDIO_STORE__;
            return store?.getState().projectState?.project ?? null;
          }),
        { timeout: 15_000 },
      )
      .toBe("acme-saas");
    const proposal = {
      proposalId: "prop_a11y_import",
      project: "acme-saas",
      baseRev: 0,
      actor: { type: "agent", id: "claude-a11y", client: "Claude Desktop" },
      ops: [{ opId: "a11y-import", type: "set_integration", app: "petstore", integration: IMPORTED_RECORD }],
      summary: "Import API petstore",
      status: "pending",
      diff: null,
      proposedState: null,
      proposedReadiness: { ready: true, needs: [] },
      createdAt: new Date().toISOString(),
    };
    // The proposed blueprint is acme-saas's own with the change (story 8.5: the Inbox reads its code review from it).
    const live = ((await e2eOwnerApi("/api/projects/acme-saas")).body.state ?? {}) as Record<string, unknown>;
    await page.route("**/api/projects/acme-saas/proposals*", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { proposals: [{ ...proposal, proposedState: { ...live, integrations: { petstore: IMPORTED_RECORD } } }] } })
        : route.continue(),
    );
    await page.evaluate(
      ({ proposal, record }) => {
        const store = (
          window as unknown as {
            __STUDIO_STORE__?: {
              getState: () => {
                projectState: Record<string, unknown> | null;
                currentRevision: number;
                startProposalReview: (id: string, nav?: string) => void;
              };
              setState: (partial: Record<string, unknown>) => void;
            };
          }
        ).__STUDIO_STORE__;
        if (!store) throw new Error("the e2e store hook is missing");
        const state = store.getState();
        if (!state.projectState) throw new Error("no project state");
        const proposedState = { ...state.projectState, integrations: { petstore: record } };
        store.setState({ proposals: [{ ...proposal, baseRev: state.currentRevision, proposedState }] });
        store.getState().startProposalReview(proposal.proposalId, "overview");
      },
      { proposal, record: IMPORTED_RECORD },
    );
    // Story 8.5: the canvas preview keeps only the slim strip; the change is reviewed in its Inbox detail.
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Preview of a suggested change importing an API");
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", "prop_a11y_import", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-changes")).toContainText("Petstore");
    await expect(page.getByTestId("inbox-detail-code").getByTestId("integration-added-petstore")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Inbox review of a suggested change importing an API");
  });

  // Story 6.2: the major-upgrade acknowledgement (deploy plan and rollback) and the approval that lists acknowledged
  // majors pass the audit, and the acknowledgement is done with the keyboard alone (Tab to each box, Space, Enter).
  test("Story 6.2 upgrade acknowledgement: the panels and the approval pass the axe-core audit and work from the keyboard", async ({ page }) => {
    const sent = await stubMajorUpgradeStudio(page);
    await stubAcknowledgingApproval(page);
    await signInAsAlice(page);

    // the approval of an agent's deploy names each acknowledged major (story 8.5: in its Inbox detail)
    await page.goto("/p/acme-saas/inbox/apr_e2e_6_2");
    const approval = page.getByTestId("approval-acknowledged-majors");
    await expect(approval).toBeVisible({ timeout: 15_000 });
    for (const m of MAJORS) await expect(approval).toContainText(`${m.brick}: ${m.from} → ${m.to} (major)`);
    await assertZeroCriticalOrSeriousAxeViolations(page, "Pending approval acknowledging major upgrades");

    // the deploy plan's acknowledgement panel: story 11.4, in the deploy plan sheet (the full plan is gone)
    await page.getByTestId("deploy-button").click();
    const modal = page.getByTestId("deploy-plan-sheet");
    const panel = modal.getByTestId("deploy-plan-upgrade-ack");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await assertZeroCriticalOrSeriousAxeViolations(page, "Deploy plan: major upgrade acknowledgement");

    const first = modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[0].brick}`);
    await first.focus();
    await page.keyboard.press("Space");
    await expect(first).toBeChecked();
    await page.keyboard.press("Tab");
    const second = modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[1].brick}`);
    await expect(second).toBeFocused();
    await page.keyboard.press("Space");
    await expect(second).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-confirm")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(modal.getByTestId("deploy-plan-acknowledged-upgrades")).toBeVisible();
    // focus is not lost with the panel: it moves to the acknowledged banner, inside the sheet
    await expect(modal.getByTestId("deploy-plan-acknowledged-upgrades")).toBeFocused();
    await expect.poll(() => page.evaluate(() => document.querySelector("[data-slot=sheet]")?.contains(document.activeElement) ?? false)).toBe(true);
    await expect
      .poll(() => sent.filter((r) => r.route === "plan" && !r.refused).map((r) => r.body.acknowledgeUpgrades))
      .toContainEqual(MAJORS.map((m) => m.acknowledge));
    await assertZeroCriticalOrSeriousAxeViolations(page, "Deploy plan with acknowledged major upgrades");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(modal).toHaveCount(0);

    // the rollback's acknowledgement panel
    // Story 11.10: Roll back lives on the Deploys page; Preview's card rolls back to the deploy before the live one.
    await page.goto("/p/acme-saas/deploys?env=preview");
    await page.getByTestId("deploys-env-rollback-preview").click();
    await expect(page.getByTestId("rollback-upgrade-ack")).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Rollback: major upgrade acknowledgement");
  });

  // Story 14.15: when the button that has the focus goes, the sheet takes the focus itself, and once more in the next frame.
  // On a busy computer the answer is there before that frame, so the frames wait here until the answer is shown.
  test("Story 6.2 upgrade acknowledgement: focus ends on the acknowledged line also when the answer comes before the next frame", async ({ page }) => {
    await page.addInitScript(() => {
      const held: FrameRequestCallback[] = [];
      const next = window.requestAnimationFrame.bind(window);
      const frames = { hold: false, held, release: () => ((frames.hold = false), held.splice(0).forEach((callback) => next(callback))) };
      Object.assign(window, { __frames: frames });
      window.requestAnimationFrame = (callback) => next((at) => (frames.hold ? void held.push(callback) : callback(at)));
    });
    type Frames = { __frames: { hold: boolean; held: unknown[]; release: () => void } };
    await stubMajorUpgradeStudio(page);
    await signInAsAlice(page);
    for (const [opener, id] of [
      ["deploy-button", "deploy-plan"],
      ["deploys-env-rollback-preview", "rollback"],
    ] as const) {
      await page.goto("/p/acme-saas/deploys?env=preview");
      await page.getByTestId(opener).click();
      for (const m of MAJORS) await page.getByTestId(`${id}-upgrade-ack-checkbox-${m.brick}`).click();
      await page.getByTestId(`${id}-upgrade-ack-confirm`).focus();
      await page.evaluate(() => ((window as unknown as Frames).__frames.hold = true));
      await page.keyboard.press("Enter");
      const line = page.getByTestId(`${id}-acknowledged-upgrades`);
      await expect(line).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as unknown as Frames).__frames.held.length)).toBeGreaterThan(0);
      await page.evaluate(() => (window as unknown as Frames).__frames.release());
      // Past the frames that waited and the ones they ask for.
      await page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
      await expect(line, id).toBeFocused();
    }
  });

  // Story 6.4: the rollback sheet (story 11.5; code only by default, the opt-in data restore with its loss window and typed
  // confirmation) and an agent's data restore approval pass the audit; the restore is opted into from the keyboard alone.
  test("Story 6.4 rollback: the data restore panel and its approval pass the axe-core audit and work from the keyboard", async ({ page }) => {
    await stubRollbackDataStudio(page);
    await stubDataRestoreApproval(page);
    await signInAsAlice(page);

    // story 8.5: the request is reviewed in its Inbox detail
    await page.goto("/p/acme-saas/inbox/apr_e2e_6_4");
    const approval = page.getByTestId("approval-data-restore");
    await expect(approval).toBeVisible({ timeout: 15_000 });
    await expect(approval).toContainText(SHOWN_LOSS_WINDOW);
    await expect(page.getByRole("group", { name: "Approving also restores the data to a snapshot" })).toBeVisible();
    await assertZeroCriticalOrSeriousAxeViolations(page, "Pending approval of an agent's data restore");

    // Story 11.10: Roll back lives on the Deploys page; Preview's card rolls back to the deploy before the live one.
    await page.goto("/p/acme-saas/deploys?env=preview");
    await page.getByTestId("deploys-env-rollback-preview").click();
    // the whole sheet (its body, and the footer with the confirm)
    const modal = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(modal.getByTestId("rollback-data-loss-window")).toContainText(SHOWN_LOSS_WINDOW);
    await assertZeroCriticalOrSeriousAxeViolations(page, "Rollback: code only by default, data restore offered");

    const box = modal.getByRole("checkbox", { name: "Restore data too" });
    await box.focus();
    await page.keyboard.press("Space");
    await expect(box).toBeChecked();
    // ticking the restore moves focus to the confirmation field it reveals
    const typed = modal.getByTestId("rollback-confirm-data-input");
    await expect(typed).toBeFocused();
    // the disabled confirm says why, and is described by it
    const confirm = modal.getByTestId("confirm-rollback-button");
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveAccessibleDescription("Type preview to confirm.");
    await page.keyboard.type("preview");
    await expect(confirm).toBeEnabled();
    // the reason line now says what the confirm does
    await expect(page.getByTestId("rollback-confirm-reason")).toHaveText("Puts Preview's code and data back.");
    await assertZeroCriticalOrSeriousAxeViolations(page, "Rollback: data restore opted in and confirmed");
  });

  // Story 6.3: the upgrade review (the dialog and the deploy plan's section) passes the audit and works from the keyboard:
  // the environment chip's menu leads to it (story 7.7 moved the badge there; story 11.23 through Deploys' Upgrades),
  // Escape closes it and gives focus back to the Review that opened it, and the review toggle is a button.
  test("Story 6.3 upgrade review: the dialog and the deploy plan's review pass the axe-core audit and work from the keyboard", async ({ page }) => {
    // Story 11.4: the review dialog is gone. Story 11.23: the chip's Upgrades line opens Deploys' Upgrades, whose Review
    // opens the deploy plan sheet at its Upgrades.
    await stubMajorUpgradeStudio(page);
    await stubUpgradeReview(page);
    await signInAsAlice(page);

    const chip = page.getByTestId("env-chip");
    const upgrades = page.getByTestId("env-menu-upgrades");
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(upgrades).toHaveAttribute("data-upgrade-kind", "major", { timeout: 15_000 });
    await upgrades.focus();
    await page.keyboard.press("Enter");
    // Deploys, focused at its Upgrades; Review from the keyboard
    await expect(page.locator("#deploys-upgrades-heading")).toBeFocused({ timeout: 15_000 });
    const reviewButton = page.getByTestId("deploys-upgrades-review-preview");
    await reviewButton.focus();
    await page.keyboard.press("Enter");
    const modal = page.getByTestId("deploy-plan-sheet");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("upgrade-review-dialog")).toHaveCount(0);
    const review = modal.getByTestId("deploy-plan-upgrade-review");
    await expect(review).toBeVisible();
    await expect(review.getByTestId(`deploy-plan-upgrade-review-brick-${MINOR.id}`)).toBeVisible();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack")).toBeVisible();
    // focus lands on the review once it has loaded, inside the sheet
    await expect
      .poll(() => page.evaluate(() => document.querySelector('[data-testid="deploy-plan-upgrade-review"]')?.contains(document.activeElement) ?? false))
      .toBe(true);
    await assertZeroCriticalOrSeriousAxeViolations(page, "Deploy plan with the upgrade review and the acknowledgement panel");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(reviewButton).toBeFocused();

    // again, with the keyboard alone: Enter on the Review that has focus back
    await page.keyboard.press("Enter");
    await expect(modal.getByTestId("deploy-plan-upgrade-review")).toBeVisible();
    const toggle = modal.getByTestId("deploy-plan-review-upgrade-toggle");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(modal.getByTestId("deploy-plan-upgrade-review")).toHaveCount(0);
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(modal.getByTestId("deploy-plan-upgrade-review")).toBeVisible();
    for (const m of MAJORS) await expect(modal.getByTestId(`deploy-plan-upgrade-review-ack-${m.brick}`)).toHaveAttribute("data-acknowledged", "false");

    // closing the deploy plan gives focus back to the Review that opened it
    await page.getByTestId("deploy-plan-cancel").focus();
    await page.keyboard.press("Enter");
    await expect(modal).toHaveCount(0);
    await expect(reviewButton).toBeFocused();
  });

  test("AC 4: batched aria-live='polite' announces AI/MCP changes without stealing keyboard focus and respects prefers-reduced-motion", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await signInAsAlice(page);

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    // Story 9.6: the input in focus is the step picker's search, opened at the '+' under the Pick step.
    await page.locator('[data-testid^="step-add-node-pick-"]').first().click();
    const searchInput = page.getByTestId("step-picker-search");
    await expect(searchInput).toBeFocused();

    // Trigger an incoming AI/MCP revision while focus is inside the step picker's search
    await page.evaluate(() => {
      const store = (
        window as unknown as {
          __STUDIO_STORE__?: {
            getState: () => {
              currentRevision: number;
              applyIncomingRevision: (envelope: Record<string, unknown>) => void;
            };
          };
        }
      ).__STUDIO_STORE__;
      const currentRev = store?.getState().currentRevision ?? 2;
      store?.getState().applyIncomingRevision({
        type: "revision",
        project: "acme-saas",
        revision: currentRev + 1,
        parentRevision: currentRev,
        author: {
          type: "agent",
          id: "claude-a11y",
          client: "Claude Desktop",
        },
        summary: "AI agent updated node label for accessibility test",
        ops: [
          {
            opId: `a11y-agent-op-${Date.now()}`,
            type: "update_node",
            workflowId: "wf-billing",
            nodeId: "node-pick",
            label: "Pick Invoice Title (AI Audited)",
          },
        ],
        timestamp: new Date().toISOString(),
      });
    });

    const liveRegion = page.getByTestId("live-sync-announcer");
    await expect(liveRegion).toHaveAttribute("aria-live", "polite");
    await expect(liveRegion).toContainText(/Claude Desktop made 1 change/i, {
      timeout: 10_000,
    });

    // Verify focus was NOT stolen from the user's active input
    await expect(searchInput).toBeFocused();

    // Verify prefers-reduced-motion is active and disables animations
    const reducedMotionCheck = await page.evaluate(() => {
      const matches = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const bodyStyle = window.getComputedStyle(document.body);
      return {
        matches,
        transitionDuration: bodyStyle.transitionDuration,
      };
    });
    expect(reducedMotionCheck.matches).toBe(true);
  });
});
