// Story 8.10, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), a client
// listening on the project WebSocket receives every step of a real sandbox deploy as it runs (deploy_started, then each
// step's step_started and finished `step` frame with times, then deploy_finished with the total), and afterwards
// GET /api/projects/:project/sandbox returns the recorded step times and the deploy's duration. A second deploy with no
// changes reports its short, skipped steps. Server-only: no Studio UI shows these frames yet (story 8.11). Runs only
// when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/sandbox-steps.live.spec.ts
//
// Set STUDIO_LIVE_SANDBOX_STEPS_RESULT to a file path to have the run's observations written there as JSON (the host is
// not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

type Frame = Record<string, any>;

interface Row {
  row: string;
  result: string;
}

const path = (page: Page) => new URL(page.url()).pathname;
const ms = (iso: string) => Date.parse(iso);

/** Opens the project socket in the page (the browser's own session cookie) and keeps every deploy frame on window. */
async function listen(page: Page, project: string): Promise<void> {
  await page.evaluate(async (p) => {
    const w = window as unknown as { __deployFrames: unknown[]; __deploySocket?: WebSocket };
    w.__deployFrames = [];
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}/api/projects/${encodeURIComponent(p)}/ws`);
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as { type?: string };
      if (frame.type === "deploy") w.__deployFrames.push(frame);
    });
    w.__deploySocket = ws;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("socket error")), { once: true });
    });
  }, project);
}

async function framesOf(page: Page, deployId?: string): Promise<Frame[]> {
  const frames = (await page.evaluate(() => (window as unknown as { __deployFrames: unknown[] }).__deployFrames)) as Frame[];
  return deployId ? frames.filter((f) => f.deployId === deployId) : frames;
}

/** Checks a deploy's frames: started first, finished last, each step started then finished, in order, with times. */
function checkOrder(frames: Frame[]): Frame[] {
  expect(frames[0]?.event).toBe("deploy_started");
  expect(frames.at(-1)?.event).toBe("deploy_finished");
  const steps = frames.slice(1, -1);
  expect(steps.length % 2).toBe(0);
  const finished: Frame[] = [];
  for (let i = 0; i < steps.length; i += 2) {
    const start = steps[i]!;
    const end = steps[i + 1]!;
    expect(start.event).toBe("step_started");
    expect(end.event).toBe("step");
    expect(start.stepOrder).toBe(i / 2 + 1);
    expect(end.stepOrder).toBe(start.stepOrder);
    expect(end.stepName).toBe(start.stepName);
    expect(end.startedAt).toBe(start.startedAt);
    expect(end.durationMs).toBe(ms(end.finishedAt) - ms(end.startedAt));
    expect(end.durationMs).toBeGreaterThanOrEqual(0);
    if (i > 0) expect(ms(start.startedAt)).toBeGreaterThanOrEqual(ms(steps[i - 1]!.finishedAt));
    finished.push(end);
  }
  const done = frames.at(-1)!;
  expect(done.startedAt).toBe(frames[0]!.startedAt);
  expect(done.durationMs).toBe(ms(done.finishedAt) - ms(done.startedAt));
  expect(done.stepCount).toBe(finished.length);
  return finished;
}

const describeSteps = (finished: Frame[]) => finished.map((f) => `${f.stepName} ${f.step.status} ${f.durationMs} ms`).join(", ");

test("sandbox deploy steps on the deployed Studio: every step's start and finish arrive live, and the times are readable after", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `steps-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });
  const timings: Record<string, unknown> = {};

  // Sign up and create a project that assembles: workspaces, sign-in, a data table.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Steps");
  await page.getByTestId("auth-email-input").fill(`steps-${suffix}@example.com`);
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
  const seed = await page.request.post(`/api/projects/${project}/ops`, {
    headers: { origin },
    data: {
      author: { type: "human", id: "steps" },
      summary: "Seed the sandbox steps project",
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-id", type: "set_identity", identity: "stub" },
        {
          opId: "s-orders",
          type: "add_entity",
          entity: { name: "orders", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
      ],
    },
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await page.request.post(`/api/projects/${project}/secrets`, {
      headers: { origin },
      data: {
        ref: `sec_${project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: randomBytes(24).toString("hex"),
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status(), await secret.text()).toBe(200);
  }
  record("project", "signed up in the browser; project with multi-workspace, core-auth (stub identity), dynamic-entities and an orders table");

  // Listen on the project socket, then run a real sandbox deploy.
  await listen(page, project);
  const deployed = await page.request.post(`/api/projects/${project}/sandbox/deploy`, { headers: { origin }, data: {} });
  expect(deployed.status(), await deployed.text()).toBe(200);
  const first = (await deployed.json()) as { deployId: string; ok: boolean; steps: Array<{ stepName: string; reportedStepOrder: number }> };
  await expect.poll(async () => (await framesOf(page, first.deployId)).at(-1)?.event, { timeout: 30_000 }).toBe("deploy_finished");
  const frames = await framesOf(page, first.deployId);
  const finished = checkOrder(frames);
  const names = finished.map((f) => f.stepName as string);
  expect(names[0]).toBe("build");
  expect(names).toContain("d1_database");
  expect(names).toContain("worker_bundle");
  // The response's steps name their number in the frames.
  for (const step of first.steps) expect(finished.find((f) => f.stepOrder === step.reportedStepOrder)?.stepName).toBe(step.stepName);
  expect(frames.every((f) => f.project === project && f.envName === "preview")).toBe(true);
  const done = frames.at(-1)!;
  timings.firstDeploy = { durationMs: done.durationMs, steps: finished.map((f) => ({ step: f.stepName, status: f.step.status, durationMs: f.durationMs })) };
  record(
    "live frames",
    `socket open before POST /sandbox/deploy (200); ${frames.length} deploy frames in order: deploy_started, ${finished.length} x (step_started, step), deploy_finished; steps: ${describeSteps(finished)}; total ${done.durationMs} ms`,
  );

  // Read after: the API returns the same steps with their times and the deploy's total.
  const read = await page.request.get(`/api/projects/${project}/sandbox`);
  expect(read.status()).toBe(200);
  const last = ((await read.json()) as { lastDeploy: Frame }).lastDeploy;
  expect(last).toMatchObject({
    deployId: first.deployId,
    status: "succeeded",
    startedAt: done.startedAt,
    finishedAt: done.finishedAt,
    durationMs: done.durationMs,
  });
  expect(last.steps.map((s: Frame) => s.stepName)).toEqual(names);
  last.steps.forEach((s: Frame, i: number) => {
    expect(s).toMatchObject({ stepOrder: i + 1, startedAt: finished[i]!.startedAt, finishedAt: finished[i]!.finishedAt, durationMs: finished[i]!.durationMs });
  });
  record(
    "read after",
    `GET /api/projects/<project>/sandbox -> lastDeploy succeeded, ${last.steps.length} steps with the frames' startedAt/finishedAt/durationMs, total ${last.durationMs} ms`,
  );

  // A second deploy with no changes: its real, short step list, skipped steps with times.
  const again = await page.request.post(`/api/projects/${project}/sandbox/deploy`, { headers: { origin }, data: {} });
  expect(again.status(), await again.text()).toBe(200);
  const second = (await again.json()) as { deployId: string };
  await expect.poll(async () => (await framesOf(page, second.deployId)).at(-1)?.event, { timeout: 30_000 }).toBe("deploy_finished");
  const secondFrames = await framesOf(page, second.deployId);
  const secondFinished = checkOrder(secondFrames);
  const byName = Object.fromEntries(secondFinished.map((f) => [f.stepName as string, f]));
  expect(byName.build?.step.status).toBe("skipped");
  expect(byName.d1_database?.step).toMatchObject({ status: "skipped", action: "noop" });
  timings.redeploy = {
    durationMs: secondFrames.at(-1)!.durationMs,
    steps: secondFinished.map((f) => ({ step: f.stepName, status: f.step.status, durationMs: f.durationMs })),
  };
  record("redeploy, no changes", `steps: ${describeSteps(secondFinished)}; total ${secondFrames.at(-1)!.durationMs} ms`);

  await page.evaluate(() => (window as unknown as { __deploySocket?: WebSocket }).__deploySocket?.close());
  const resultPath = process.env.STUDIO_LIVE_SANDBOX_STEPS_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "8.10", passed: true, rows, timings }, null, 2)}\n`);
});
