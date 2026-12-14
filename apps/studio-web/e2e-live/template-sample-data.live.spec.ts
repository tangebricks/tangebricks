// Story 8.12, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), a new
// user picks the AI Credits SaaS template on an empty project and presses Try your app. The first sandbox deploy adds
// the template's sample rows ("Add sample data"), so the sample request returns its people and their credits: from the
// page (Send request) and directly with the same session. A second sandbox deploy adds nothing: the same rows come back.
// Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/template-sample-data.live.spec.ts
//
// Set STUDIO_LIVE_SAMPLE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject, pickTemplate } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

interface SampleAnswer {
  ok?: boolean;
  table?: string;
  rows?: Array<Record<string, unknown>>;
  truncated?: boolean;
}

const path = (page: Page) => new URL(page.url()).pathname;
const titles = (answer: SampleAnswer) => (answer.rows ?? []).map((row) => String(row.title)).sort();

test("Template sample data on the deployed Studio: the first sandbox deploy of an AI credits SaaS project returns its sample users and credits", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `sample-${suffix}`;
  const rows: Array<{ row: string; result: string }> = [];
  const record = (row: string, result: string) => rows.push({ row, result });

  // A new user, a new empty project, the AI Credits SaaS template.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Sample");
  await page.getByTestId("auth-email-input").fill(`sample-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/overview`);
  await expect(page.locator('[data-testid="view-overview"]')).toHaveAttribute("data-state", "picker", { timeout: 30_000 });
  await pickTemplate(page, "AI Credits SaaS");
  await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 30_000 });
  record("project", "signed up in the browser; new empty project; picked AI Credits SaaS from the picker; next action Try your app");

  // Try your app: the first sandbox deploy, with its "Add sample data" step.
  const deploys: number[] = [];
  page.on("response", (response) => {
    if (response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${project}/sandbox/deploy`)
      deploys.push(response.status());
  });
  await page.getByTestId("overview-next-action").click();
  const section = page.getByTestId("overview-try");
  await expect(section).toHaveAttribute("data-phase", "done", { timeout: 90_000 });
  expect(deploys).toEqual([200]);
  const stepItems = section.locator('[data-slot="progress-steps"] > ol > li');
  const sampleStep = stepItems.filter({ hasText: "Add sample data" });
  await expect(sampleStep).toHaveCount(1);
  await expect(sampleStep).toHaveAttribute("data-state", "done");
  const sampleSentence = ((await sampleStep.textContent()) ?? "").match(/Added \d+ sample rows to sample_usage_entries\./)?.[0] ?? "";
  expect(sampleSentence).toMatch(/^Added \d+ sample rows to sample_usage_entries\.$/);
  const stepTitles = await stepItems.locator(".type-label").allTextContents();
  const line = (await page.getByTestId("try-line").textContent()) ?? "";
  record(
    "first deploy",
    `Try your app pressed once (POST /sandbox/deploy ${deploys.join(",")}); ${stepTitles.length} steps all done, "Add sample data" right after "${stepTitles[stepTitles.indexOf("Add sample data") - 1]}", saying "${sampleSentence}"; "${line}"`,
  );

  // The sample request from the page: Send request shows the rows.
  const samplePath = `/api/projects/${project}/sandbox/app/data/sample_usage_entries`;
  expect((await section.locator('[data-slot="sample-request"]').textContent()) ?? "").toBe(`GET ${new URL(samplePath, liveUrl).href}`);
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === samplePath && r.request().method() === "GET", { timeout: 30_000 });
  await section.getByTestId("try-send-request").click();
  const fromPage = await answered;
  const pageAnswer = (await fromPage.json()) as SampleAnswer;
  const response = section.getByTestId("try-response");
  await expect(response).toHaveAttribute("data-status", "200", { timeout: 30_000 });
  await expect(response).toContainText('"table": "ent_sample_usage_entries"');
  await expect(response).toContainText("credits");
  expect(fromPage.status()).toBe(200);
  expect(pageAnswer).toMatchObject({ ok: true, table: "ent_sample_usage_entries", truncated: false });
  const rowCount = Number(sampleSentence.match(/\d+/)?.[0]);
  expect(pageAnswer.rows).toHaveLength(rowCount);
  for (const row of pageAnswer.rows ?? []) {
    expect(row.workspace_id).toBe("ws_default");
    expect(String(row.title)).toMatch(/credits/);
  }
  const people = [...new Set(titles(pageAnswer).map((t) => t.split(/ (?:bought|used)|'s /)[0]))].sort();
  expect(people.length).toBeGreaterThanOrEqual(3);

  // Directly, with the same session.
  const direct = await page.request.get(samplePath);
  expect(direct.status()).toBe(200);
  expect(direct.headers()["content-type"]).toContain("application/json");
  const directAnswer = (await direct.json()) as SampleAnswer;
  expect(Object.keys(directAnswer).sort()).toEqual(["ok", "rows", "table", "truncated"]);
  expect(titles(directAnswer)).toEqual(titles(pageAnswer));
  record(
    "sample request",
    `shown as "GET <studio>${samplePath.replace(project, "<project>")}"; Send request from the page -> ${fromPage.status()} with ${pageAnswer.rows?.length} rows; GET with the browser session -> ${direct.status()} ${direct.headers()["content-type"]}, the same ${directAnswer.rows?.length} rows; all in workspace ws_default; people: ${people.join(", ")}`,
  );

  // A second sandbox deploy (same session, same origin) adds nothing and leaves the rows as they are.
  const again = await page.request.post(`/api/projects/${project}/sandbox/deploy`, { data: {}, headers: { origin: new URL(liveUrl!).origin } });
  expect(again.status()).toBe(200);
  const read = await page.request.get(`/api/projects/${project}/sandbox`);
  const lastDeploy = ((await read.json()) as { lastDeploy?: { steps?: Array<{ stepName: string; status: string; summary: string }> } }).lastDeploy;
  const secondStep = lastDeploy?.steps?.find((s) => s.stepName === "sample_data");
  expect(secondStep).toMatchObject({ status: "skipped", summary: "The sample rows were added on the first deploy, so your data is left as it is." });
  const afterRedeploy = (await (await page.request.get(samplePath)).json()) as SampleAnswer;
  expect(titles(afterRedeploy)).toEqual(titles(pageAnswer));
  record(
    "redeploy",
    `second POST /sandbox/deploy -> ${again.status()}; its sample_data step ${secondStep?.status}: "${secondStep?.summary}"; the sample request then -> the same ${afterRedeploy.rows?.length} rows, none added`,
  );

  const resultPath = process.env.STUDIO_LIVE_SAMPLE_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify({ story: "8.12", passed: true, rows, observed: { stepTitles, sampleRows: (directAnswer.rows ?? []).map((r) => ({ title: r.title, status: r.status, workspace_id: r.workspace_id })) } }, null, 2)}\n`,
    );
  }
});
