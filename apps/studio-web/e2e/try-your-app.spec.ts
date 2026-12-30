// Story 8.11: Try your app. A new template project's Try your app runs the real sandbox deploy (the local Studio API's
// own steps and frames, 8.10), shows each step as it runs and ends with a sample request that returns JSON, which Send
// request runs. Leaving mid-deploy (the socket's later frames and the deploy's answer held back, so the page truly sits
// mid-deploy) and coming back shows the same progress; a reload while a deploy is recorded as running resumes it from the
// read without starting another (the read is stubbed: locally a deploy finishes in milliseconds). A refused deploy says
// what, why and offers its fix. Axe and the tells run on the section in each state.
// Story 8.12: the first deploy writes the template's sample rows, so the sample request answers them.
import AxeBuilder from "@axe-core/playwright";
import { WEB } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page, Route } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";
import { pickTemplate } from "./shell-helpers.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const VIEW = '[data-testid="view-overview"]';
const RUN = Date.now().toString(36);
let projects = 0;

const path = (page: Page) => new URL(page.url()).pathname;

async function emptyProject(): Promise<string> {
  projects += 1;
  const slug = `try-${RUN}-${projects}`;
  await e2eProjectToken(slug);
  return slug;
}

async function signIn(page: Page, url: string) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page) {
  const findings = await measureTells(page, VIEW);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

/** Records every phase the Try your app section shows, as it changes. */
async function watchPhases(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as unknown as { __tryPhases: string[] };
    w.__tryPhases = [];
    const note = () => {
      const phase = document.querySelector('[data-testid="overview-try"]')?.getAttribute("data-phase");
      if (phase && w.__tryPhases.at(-1) !== phase) w.__tryPhases.push(phase);
    };
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-phase", "data-state"] });
  });
  return () => page.evaluate(() => (window as unknown as { __tryPhases: string[] }).__tryPhases);
}

const section = (page: Page) => page.getByTestId("overview-try");
const steps = (page: Page) => section(page).locator('[data-slot="progress-steps"] > ol > li');

test.describe("Story 8.11: Try your app", () => {
  test("a new template project: each step shows as it runs, then a sample request that returns JSON", async ({ page, context }) => {
    test.setTimeout(150_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const project = await emptyProject();
    await signIn(page, `/p/${project}/overview`);
    await pickTemplate(page, "AI Credits SaaS");
    await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 15_000 });
    await expect(section(page)).toHaveCount(0);

    const deploys: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${project}/sandbox/deploy`) deploys.push(request.url());
    });
    const phases = await watchPhases(page);
    await page.getByTestId("overview-next-action").click();
    await expect(page.getByRole("heading", { level: 2, name: "Try your app" })).toBeFocused();
    await expect(section(page)).toHaveAttribute("data-phase", "done", { timeout: 30_000 });
    expect(deploys).toHaveLength(1);
    // It went through the starting state to done, as the frames arrived.
    expect((await phases())[0]).toBe("starting");
    expect((await phases()).at(-1)).toBe("done");

    // Every reported step, done, each with its sentence and measured time; the first is the build.
    await expect(steps(page).first()).toContainText("Build your app");
    const count = await steps(page).count();
    expect(count).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < count; i += 1) {
      await expect(steps(page).nth(i)).toHaveAttribute("data-state", "done");
      await expect(steps(page).nth(i).locator('[data-slot="elapsed"]')).toHaveText(/\d+:\d\d/);
    }
    await expect(section(page).getByText("Start your app", { exact: true })).toBeVisible();
    await expect(section(page).getByText("Add sample data", { exact: true })).toBeVisible();
    await expect(section(page)).toContainText("Added 6 sample rows to sample_usage_entries.");
    await expect(page.getByTestId("try-line")).toHaveText(/^Your app is running in the sandbox\. Done in \d+(\.\d)? seconds?\.$/);

    // The sample request: the app's sample_usage_entries table, copyable, and Send request answers its JSON.
    const request = section(page).locator('[data-slot="sample-request"]');
    await expect(request).toHaveText(`GET ${WEB}/api/projects/${project}/sandbox/app/data/sample_usage_entries`);
    await expect(section(page)).toContainText("Studio reads your app's sample_usage_entries table at");
    await expect(page.getByTestId("overview-try-announcer")).toHaveText(/^Your app is running in the sandbox\. Done in /);
    await section(page).getByRole("button", { name: "Copy request" }).click();
    await expect(
      section(page)
        .getByRole("status")
        .filter({ hasText: /Copied\.|Select the request/ }),
    ).toBeVisible();
    await section(page).getByTestId("try-send-request").click();
    const response = section(page).getByTestId("try-response");
    await expect(response).toHaveAttribute("data-status", "200", { timeout: 15_000 });
    await expect(response).toContainText('"table": "ent_sample_usage_entries"');
    // Story 8.12: the first deploy wrote the template's sample rows, so the request answers them.
    await expect(response).toContainText("Asha Rao bought 500 credits on the Starter plan");
    const direct = await page.request.get(`/api/projects/${project}/sandbox/app/data/sample_usage_entries`);
    expect(direct.status()).toBe(200);
    expect(direct.headers()["content-type"]).toContain("application/json");
    const answer = (await direct.json()) as {
      ok: boolean;
      table: string;
      rows: Array<{ title: string; status: string; workspace_id: string }>;
      truncated: boolean;
    };
    expect(answer).toMatchObject({ ok: true, table: "ent_sample_usage_entries", truncated: false });
    expect(answer.rows).toHaveLength(6);
    expect(answer.rows.every((row) => row.workspace_id === "ws_default")).toBe(true);
    expect(answer.rows.map((row) => row.title)).toContain("Ben Okafor used 120 credits to draft three product descriptions");
    await expectAxeClean(page);
    await expectNoTells(page);

    // The status moves on (the sandbox now runs the latest revision), and the section stays with the result.
    await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "all-good", { timeout: 15_000 });
    await page.reload();
    await expect(section(page)).toHaveAttribute("data-phase", "done", { timeout: 15_000 });
    expect(deploys).toHaveLength(1);
  });

  test("leaving mid-deploy and coming back shows the progress; a reload resumes a running deploy without starting another", async ({ page }) => {
    test.setTimeout(150_000);
    const project = await emptyProject();
    // Hold the socket's deploy frames from the second step's end on (by what they say: a socket that opened late misses the first), and the deploy's answer, so the page sits mid-deploy.
    let holding = true;
    let connected = false;
    const held: Array<() => void> = [];
    await page.routeWebSocket(/\/api\/projects\/[^/]+\/ws/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => server.send(message));
      server.onMessage((message) => {
        if (typeof message === "string" && message.includes('"type":"connected"')) connected = true;
        const isDeploy = typeof message === "string" && message.includes('"type":"deploy"');
        if (isDeploy && holding) {
          const { event, stepOrder = 0 } = JSON.parse(message) as { event: string; stepOrder?: number };
          const before = event === "deploy_started" || stepOrder === 1 || (event === "step_started" && stepOrder === 2);
          if (held.length > 0 || !before) {
            held.push(() => ws.send(message));
            return;
          }
        }
        ws.send(message);
      });
    });
    let releaseAnswer!: () => void;
    const answerHeld = new Promise<void>((resolve) => (releaseAnswer = resolve));
    await page.route(`**/api/projects/${project}/sandbox/deploy`, async (route: Route) => {
      const response = await route.fetch();
      await answerHeld;
      await route.fulfill({ response });
    });
    // The server is done long before the frames are let go, so a read of the deploy (coming back may make one) waits too.
    let tried = false;
    await page.route(new RegExp(`/api/projects/${project}/sandbox([?].*)?$`), async (route: Route) => {
      const response = await route.fetch();
      if (tried) await answerHeld;
      await route.fulfill({ response });
    });

    await signIn(page, `/p/${project}/overview`);
    await pickTemplate(page, "B2B Workspace App");
    await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 15_000 });
    // A page reads the deploy again when its socket opens; after Try is clicked, that would show the finished one.
    await expect.poll(() => connected).toBe(true);
    tried = true;
    await page.getByTestId("overview-next-action").click();

    // Mid-deploy: the build is done, the next step is running, from the real frames.
    await expect(section(page)).toHaveAttribute("data-phase", "running", { timeout: 30_000 });
    await expect(steps(page)).toHaveCount(2);
    await expect(steps(page).nth(0)).toHaveAttribute("data-state", "done");
    await expect(steps(page).nth(1)).toHaveAttribute("data-state", "running");
    await expectAxeClean(page);
    await expectNoTells(page);

    // Leave for Bricks and come back: the same deploy, where it was.
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe(`/p/${project}/bricks`);
    await page.getByTestId("sidebar-item-overview").click();
    await expect.poll(() => path(page)).toBe(`/p/${project}/overview`);
    await expect(section(page)).toHaveAttribute("data-phase", "running", { timeout: 15_000 });
    await expect(steps(page)).toHaveCount(2);
    await expect(steps(page).nth(1)).toHaveAttribute("data-state", "running");

    // The rest of the frames and the answer arrive: done, with the sample request.
    holding = false;
    for (const send of held.splice(0)) send();
    releaseAnswer();
    await expect(section(page)).toHaveAttribute("data-phase", "done", { timeout: 30_000 });
    await expect(section(page).locator('[data-slot="sample-request"]')).toHaveText(/\/sandbox\/app\/data\/projects$/);

    // A reload while the read says a deploy is running (stubbed: locally none runs long enough): resumed, none started.
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    await page.route(new RegExp(`/api/projects/${project}/sandbox([?].*)?$`), (route: Route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          project,
          sandbox: null,
          lastDeploy: {
            deployId: "sbxdep_ffffffff-ffff-7fff-bfff-ffffffffffff",
            status: "running",
            startedAt: iso(-1500),
            finishedAt: null,
            failedAt: null,
            durationMs: null,
            errorCode: null,
            steps: [
              {
                stepOrder: 1,
                stepName: "build",
                resourceKind: "build",
                resourceName: "",
                action: "create",
                status: "succeeded",
                summary: "",
                startedAt: iso(-1500),
                finishedAt: iso(-1300),
                durationMs: 200,
              },
              {
                stepOrder: 2,
                stepName: "d1_database",
                resourceKind: "d1",
                resourceName: "",
                action: "pending",
                status: "running",
                summary: "",
                startedAt: iso(-1300),
                finishedAt: null,
                durationMs: null,
              },
            ],
          },
        }),
      }),
    );
    await page.route(`**/api/projects/${project}/environments*`, (route: Route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify({ project, environments: [], sandbox: null, activeToken: null }) }),
    );
    const deploys: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${project}/sandbox/deploy`) deploys.push(request.url());
    });
    await page.reload();
    await expect(section(page)).toHaveAttribute("data-phase", "running", { timeout: 15_000 });
    await expect(steps(page).nth(0)).toContainText("Build your app");
    await expect(steps(page).nth(1)).toHaveAttribute("data-state", "running");
    await expect(steps(page).nth(1)).toContainText("Create the database");
    expect(deploys).toHaveLength(0);
  });

  test("a refused deploy says what, why and offers its fix", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await emptyProject();
    await signIn(page, `/p/${project}/overview`);
    await pickTemplate(page, "Multi-Vendor Marketplace");
    await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 15_000 });
    // The sandbox refuses live payment keys (a real refusal from the local API, with its code).
    const saved = await page.request.post(`/api/projects/${project}/secrets`, {
      data: {
        ref: `sec_${project.replace(/-/g, "_")}_stripe`,
        kind: "brick_secret",
        label: "STRIPE_SECRET_KEY",
        appOrBrick: "stripe-billing",
        value: `sk_live_${"0".repeat(24)}`,
      },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    await page.getByTestId("overview-next-action").click();
    const refused = page.getByTestId("try-refused");
    await expect(refused).toBeVisible({ timeout: 15_000 });
    await expect(section(page)).toHaveAttribute("data-phase", "refused");
    await expect(refused).toContainText("The sandbox deploy didn't start.");
    await expect(refused).toContainText("The sandbox can't take real payments.");
    // The code only under the collapsed Details.
    const details = refused.locator('[data-slot="callout-details"]');
    await expect(details).not.toHaveAttribute("open");
    await expect(details.getByText("SANDBOX_LIVE_PAYMENTS_BLOCKED")).toBeHidden();
    await details.getByText("Details", { exact: true }).click();
    await expect(details.getByText("SANDBOX_LIVE_PAYMENTS_BLOCKED")).toBeVisible();
    await expectAxeClean(page);
    await expectNoTells(page);
    await refused.getByRole("button", { name: "Open Connections" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${project}/connections`);
  });
});
