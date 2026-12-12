// Story 12.14, live: the automated half of J3 on a deployed Studio, at 390px (emulated; push excluded, the owner's real
// phone covers it). It runs on the Studio where the owner's journey just ran: a project with the agent's accepted
// suggestion ("Add a low balance alert", 3 changes) and its rejected production deploy request. Signed in as the
// project's owner, it opens every phone page of that journey: Overview, Inbox and both decided items, History and the
// accepted revision, Deploys, Workflows and each workflow's step list, and the org's Connected apps. Each one shows the
// phone frame and passes the no-overflow check, the tells check, axe (WCAG 2.1 AA, no serious or critical violation)
// and the no-editing-surface check. Runs only when STUDIO_LIVE_URL and STUDIO_LIVE_J3_STATE are set:
//
//   STUDIO_LIVE_URL=<url> STUDIO_LIVE_J3_STATE=<seed.json> STUDIO_LIVE_J3_RESULT=<file> \
//     pnpm exec playwright test --project live apps/studio-web/e2e-live/j3-phone.live.spec.ts
//
// STUDIO_LIVE_J3_STATE is the live harness's seed file (outside the repo): { email, password, project, orgId,
// proposals: { lowBalance }, approvals: { production } }. STUDIO_LIVE_J3_RESULT gets the rows as JSON, with no host, id
// or address in it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { PHONE_VIEWPORT, expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, settlePhone } from "../e2e/phone-guard.ts";
import { measureTells } from "../e2e/tells.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;
const stateFile = process.env.STUDIO_LIVE_J3_STATE;

test.skip(!liveUrl || !stateFile || !existsSync(stateFile), "STUDIO_LIVE_URL or STUDIO_LIVE_J3_STATE is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {}, viewport: PHONE_VIEWPORT });

interface J3State {
  email: string;
  password: string;
  project: string;
  orgId: string;
  proposals: { lowBalance?: string };
  approvals: { production?: string };
}

test("J3 at 390px: every phone page of the journey passes axe, no-overflow, tells and no editing", async ({ page }) => {
  test.setTimeout(900_000);
  const state = JSON.parse(readFileSync(stateFile!, "utf8")) as J3State;
  const { project } = state;
  const rows: Array<{ row: string; result: unknown }> = [];
  const out = process.env.STUDIO_LIVE_J3_RESULT;
  const started = Date.now();
  const scrub = (text: string) =>
    text
      .split(project)
      .join("$project")
      .split(state.orgId)
      .join("$org")
      .split(state.proposals.lowBalance ?? "\u0000")
      .join("$proposal")
      .split(state.approvals.production ?? "\u0000")
      .join("$approval");
  const record = (row: string, result: unknown) => {
    rows.push({ row: scrub(row), result: JSON.parse(scrub(JSON.stringify(result))) as unknown });
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${scrub(row)}: ${scrub(JSON.stringify(result))}`);
    if (out) writeFileSync(out, `${JSON.stringify({ viewport: "390x844", complete: false, rows }, null, 2)}\n`);
  };
  retryWhenUnreachable(page);

  await page.goto(`/p/${project}/overview`);
  await expect
    .poll(
      retrying(page, () => /\/sign-in/.test(page.url())),
      { timeout: 90_000 },
    )
    .toBe(true);
  await page.getByTestId("auth-email-input").fill(state.email);
  await page.getByTestId("auth-password-input").fill(state.password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 90_000 });
  record("signed in at 390px", { frame: "phone" });

  const check = async (url: string, ...ready: string[]) => {
    await page.goto(url);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(ready.map((id) => `[data-testid="${id}"]`).join(", ")).first()).toBeVisible({ timeout: 60_000 });
    await settlePhone(page);
    await expectNoHorizontalOverflow(page, scrub(url));
    expect(
      (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
      `${scrub(url)}: tells`,
    ).toEqual([]);
    await expectAxeClean(page, scrub(url));
    await expectNoEditingSurface(page, scrub(url));
  };
  const text = async (p: Page, testId: string) => ((await p.getByTestId(testId).first().textContent()) ?? "").replace(/\s+/g, " ").trim();

  // Overview: both workflows, and what is not live yet.
  await check(`/p/${project}/overview`, "phone-header");
  record("overview", {
    workflows: { debit: (await page.getByText("Debit credits").count()) > 0, lowBalance: (await page.getByText("Low balance alert").count()) > 0 },
  });

  // Inbox, then the accepted suggestion and the rejected risky request, each as its own screen.
  await check(`/p/${project}/inbox`, "phone-inbox");
  record("inbox", { rows: await page.getByTestId("phone-inbox-row").count() });
  if (state.proposals.lowBalance) {
    await check(`/p/${project}/inbox/${state.proposals.lowBalance}`, "phone-inbox-item");
    await expect(page.getByTestId("phone-inbox-item")).toHaveAttribute("data-kind", /.+/);
    record("the accepted suggestion", {
      kind: await page.getByTestId("phone-inbox-item").getAttribute("data-kind"),
      title: await text(page, "phone-inbox-item-title"),
      decided: (await page.getByTestId("phone-inbox-decided").count()) > 0 ? await text(page, "phone-inbox-decided") : null,
      riskTag: await page.getByTestId("phone-inbox-risk").count(),
      acceptOffered: await page.getByTestId("phone-inbox-accept").count(),
    });
  }
  if (state.approvals.production) {
    await check(`/p/${project}/inbox/${state.approvals.production}`, "phone-inbox-item");
    const risk = await text(page, "phone-inbox-risk");
    expect(risk).toContain("Deploys to production");
    await expect(page.getByTestId("phone-inbox-accept")).toHaveCount(0);
    await expect(page.getByTestId("phone-inbox-approve")).toHaveCount(0);
    record("the rejected production request", {
      kind: await page.getByTestId("phone-inbox-item").getAttribute("data-kind"),
      title: await text(page, "phone-inbox-item-title"),
      risk,
      riskyTagShown: ((await page.getByTestId("phone-frame").textContent()) ?? "").includes("Risky"),
      decided: (await page.getByTestId("phone-inbox-decided").count()) > 0 ? await text(page, "phone-inbox-decided") : null,
      acceptOrApproveOffered: 0,
    });
  }

  // History: the timeline and the accepted change's revision.
  await check(`/p/${project}/history`, "phone-history");
  record("history", { entries: await page.getByTestId("phone-history-revision").count() });
  await check(`/p/${project}/history/2`, "phone-history-revision", "phone-history-missing");
  record("history revision 2", { shown: (await page.getByTestId("phone-history-missing").count()) === 0 });

  // Deploys.
  await check(`/p/${project}/deploys`, "phone-deploys");
  record("deploys", { previewShown: ((await page.getByTestId("phone-deploys").first().textContent()) ?? "").includes("Preview") });

  // Workflows and each workflow's read-only step list.
  await check(`/p/${project}/workflows`, "phone-workflows");
  record("workflows", { listed: await page.getByTestId("phone-workflows-row").count() });
  for (const [id, name] of [
    ["wf-debit", "Debit credits"],
    ["wf-low-balance-alert", "Low balance alert"],
  ] as const) {
    await check(`/p/${project}/workflows/${id}`, "phone-workflow");
    await expect(page.getByTestId("phone-workflow-title")).toHaveText(name);
    record(`workflow ${name}`, {
      steps: await page.getByTestId("phone-workflow-step").count(),
      readOnly: (await page.getByTestId("phone-workflow-read-only").count()) > 0,
    });
  }

  // The org's Connected apps.
  await check(`/o/${encodeURIComponent(state.orgId)}/connected`, "phone-page", "phone-frame");
  record("connected apps", { shown: true });

  if (out) writeFileSync(out, `${JSON.stringify({ viewport: "390x844", complete: true, rows }, null, 2)}\n`);
});
