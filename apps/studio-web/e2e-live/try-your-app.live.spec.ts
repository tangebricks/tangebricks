// Story 8.11, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), a new
// user picks the AI Credits SaaS template on an empty project and presses Try your app. The section shows each step of
// the real sandbox deploy as its frames arrive; the person leaves for Bricks mid-deploy and comes back to the same
// progress; it ends with the sample request, and Send request (and a plain GET with the browser's session), each sent
// several times, answers JSON every time: the sandbox lives in its Durable Object, so every Studio isolate reaches it.
// Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/try-your-app.live.spec.ts
//
// Set STUDIO_LIVE_TRY_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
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

interface Row {
  row: string;
  result: string;
}

interface Seen {
  at: number;
  phase: string | null;
  steps: Array<{ title: string; state: string }>;
}

const path = (page: Page) => new URL(page.url()).pathname;

/** Records, on window, every change of the Try your app section: its phase and each step's title and state. */
async function watch(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __trySeen: unknown[] };
    w.__trySeen = w.__trySeen ?? [];
    let last = "";
    const note = () => {
      const section = document.querySelector('[data-testid="overview-try"]');
      const steps = Array.from(section?.querySelectorAll('[data-slot="progress-steps"] > ol > li') ?? []).map((li) => ({
        title: li.querySelector(".type-label")?.textContent ?? "",
        state: li.getAttribute("data-state") ?? "",
      }));
      const entry = { phase: section?.getAttribute("data-phase") ?? null, steps };
      const key = JSON.stringify(entry);
      if (key === last) return;
      last = key;
      w.__trySeen.push({ at: Date.now(), ...entry });
    };
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-phase", "data-state"] });
    note();
  });
}

const seen = (page: Page) => page.evaluate(() => (window as unknown as { __trySeen: Seen[] }).__trySeen) as Promise<Seen[]>;

test("Try your app on the deployed Studio: a new template project shows each step live, survives leaving mid-deploy, and ends with a sample request that returns JSON every time", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `try-${suffix}`;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });

  // A new user, a new empty project, the AI Credits SaaS template.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Try");
  await page.getByTestId("auth-email-input").fill(`try-${suffix}@example.com`);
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
  await expect(page.getByTestId("overview-next-action")).toHaveText("Try your app");
  record("project", "signed up in the browser; new empty project; picked AI Credits SaaS from the picker; next action Try your app");

  // Try your app; leave for Bricks as soon as the first step shows, and come back.
  const deploys: number[] = [];
  page.on("response", (response) => {
    if (response.request().method() === "POST" && new URL(response.url()).pathname === `/api/projects/${project}/sandbox/deploy`)
      deploys.push(response.status());
  });
  await watch(page);
  const pressedAt = Date.now();
  await page.getByTestId("overview-next-action").click();
  const section = page.getByTestId("overview-try");
  await expect(section).toBeVisible({ timeout: 15_000 });
  await expect(section.locator('[data-slot="progress-steps"] > ol > li').first()).toBeVisible({ timeout: 30_000 });
  const beforeLeaving = (await seen(page)).at(-1)!;
  await page.getByTestId("sidebar-item-bricks").click();
  await expect.poll(() => path(page)).toBe(`/p/${project}/bricks`);
  await page.getByTestId("sidebar-item-overview").click();
  await expect.poll(() => path(page)).toBe(`/p/${project}/overview`);
  await expect(section).toBeVisible({ timeout: 15_000 });
  await watch(page);
  const onReturn = (await seen(page)).at(-1)!;
  expect(onReturn.steps.length).toBeGreaterThanOrEqual(beforeLeaving.steps.length);
  expect(["running", "done"]).toContain(onReturn.phase);
  record(
    "leave and return",
    `left for Bricks with phase ${beforeLeaving.phase} and ${beforeLeaving.steps.length} step(s) shown; back on Overview ${onReturn.at - pressedAt} ms after pressing: phase ${onReturn.phase}, ${onReturn.steps.length} step(s) (${onReturn.steps.filter((s) => s.state === "done").length} done, ${onReturn.steps.filter((s) => s.state === "running").length} running)`,
  );

  // Done: every step done, the measured total, the sample request.
  await expect(section).toHaveAttribute("data-phase", "done", { timeout: 60_000 });
  const history = await seen(page);
  const final = history.at(-1)!;
  expect(final.steps.length).toBeGreaterThanOrEqual(3);
  expect(final.steps.every((s) => s.state === "done")).toBe(true);
  expect(final.steps[0]?.title).toBe("Build your app");
  const phases = [...new Set(history.map((h) => h.phase).filter(Boolean))];
  const counts = history.filter((h) => h.phase !== null).map((h) => h.steps.length);
  const sawRunning = history.some((h) => h.steps.some((s) => s.state === "running"));
  expect(sawRunning).toBe(true);
  expect(deploys).toEqual([200]);
  const line = (await page.getByTestId("try-line").textContent()) ?? "";
  expect(line).toMatch(/^Your app is running in the sandbox\. Done in \d+(\.\d)? seconds?\.$/);
  record(
    "steps live",
    `${history.length} section changes observed; phases ${phases.join(" -> ")}; steps shown grew ${counts.join(",")}; a step was seen running: ${sawRunning}; final ${final.steps.length} steps all done: ${final.steps.map((s) => s.title).join(", ")}; "${line}"; one POST /sandbox/deploy (${deploys.join(",")})`,
  );

  const sample = (await section.locator('[data-slot="sample-request"]').textContent()) ?? "";
  const samplePath = `/api/projects/${project}/sandbox/app/data/sample_usage_entries`;
  expect(sample).toBe(`GET ${new URL(samplePath, liveUrl).href}`);
  // The sample request reaches the sandbox every time: Send request from the page, then GETs with the same session.
  const SENDS = 5;
  const response = section.getByTestId("try-response");
  const pageStatuses: number[] = [];
  for (let i = 0; i < SENDS; i += 1) {
    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === samplePath && r.request().method() === "GET", { timeout: 30_000 });
    await section.getByTestId("try-send-request").click();
    const r = await answered;
    pageStatuses.push(r.status());
    await expect(response).toHaveAttribute("data-status", "200", { timeout: 30_000 });
    await expect(response).toContainText('"table": "ent_sample_usage_entries"');
  }
  expect(pageStatuses).toEqual(Array.from({ length: SENDS }, () => 200));
  const directs: Array<{ status: number; type: string; body: { ok?: boolean; table?: string; rows?: unknown[]; truncated?: boolean } }> = [];
  for (let i = 0; i < SENDS; i += 1) {
    const direct = await page.request.get(samplePath);
    const body = (await direct.json().catch(() => ({}))) as { ok?: boolean; table?: string; rows?: unknown[]; truncated?: boolean };
    directs.push({ status: direct.status(), type: direct.headers()["content-type"] ?? "", body });
  }
  for (const direct of directs) {
    expect(direct.status, JSON.stringify(direct.body)).toBe(200);
    expect(direct.type).toContain("application/json");
    expect(direct.body).toMatchObject({ ok: true, table: "ent_sample_usage_entries", truncated: false });
    expect(Object.keys(direct.body).sort()).toEqual(["ok", "rows", "table", "truncated"]);
    expect(Array.isArray(direct.body.rows)).toBe(true);
  }
  record(
    "sample request",
    `shown as "GET <studio>${samplePath.replace(project, "<project>")}"; Send request from the page ${SENDS} times -> ${pageStatuses.join(",")}, each showing the JSON; GET with the browser session ${SENDS} times -> ${directs.map((d) => d.status).join(",")} ${directs[0]?.type}, each { ok: true, table: "ent_sample_usage_entries", rows: ${directs[0]?.body.rows?.length ?? 0} rows, truncated: false }`,
  );

  const resultPath = process.env.STUDIO_LIVE_TRY_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify({ story: "8.11", passed: true, rows, observed: { phases, stepCounts: counts, finalSteps: final.steps, line } }, null, 2)}\n`,
    );
  }
});
