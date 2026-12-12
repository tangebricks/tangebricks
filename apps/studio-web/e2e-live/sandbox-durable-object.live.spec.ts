// Story 8.15, live: on a deployed Studio (one Worker serving studio-web's build and the API), the hosted sandbox lives in
// a Durable Object per project sandbox, so every request with the same session reaches the same sandbox whichever
// isolate serves it. After a real sandbox deploy, many requests that need the sandbox (its data through the data
// browser, its usage through GET /sandbox), in parallel and in sequence, from the page itself and from the same session
// outside the page, all answer from the sandbox: none is SANDBOX_NOT_FOUND or NOT_CONFIGURED (what a request landing on
// an isolate without the in-memory sandbox used to get). A write is read back by every later request, and a redeploy of
// the same build finds the deployed sandbox (noop). Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/sandbox-durable-object.live.spec.ts
//
// Set STUDIO_LIVE_SANDBOX_DO_RESULT to a file path to have the run's observations written there as JSON (the host is not
// in it).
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

interface Answer {
  via: "page" | "session";
  route: "rows" | "sandbox";
  status: number;
  code: string | null;
  rows: number | null;
  colo: string | null;
  ms: number;
}

const path = (page: Page) => new URL(page.url()).pathname;

/** A request from inside the page: the browser's own fetch with its session cookie (what Studio itself sends). */
async function fromPage(page: Page, url: string): Promise<{ status: number; body: Record<string, any>; ray: string | null; ms: number }> {
  return page.evaluate(async (u) => {
    const started = performance.now();
    const res = await fetch(u, { credentials: "include" });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { raw: text.slice(0, 200) };
    }
    return { status: res.status, body, ray: res.headers.get("cf-ray"), ms: Math.round(performance.now() - started) };
  }, url);
}

/** The same session from outside the page (Playwright's request context shares the page's cookies). */
async function fromSession(page: Page, url: string): Promise<{ status: number; body: Record<string, any>; ray: string | null; ms: number }> {
  const started = Date.now();
  const res = await page.request.get(url, { timeout: 120_000 });
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: res.status(), body, ray: res.headers()["cf-ray"] ?? null, ms: Date.now() - started };
}

function answerOf(via: Answer["via"], route: Answer["route"], res: { status: number; body: Record<string, any>; ray: string | null; ms: number }): Answer {
  return {
    via,
    route,
    status: res.status,
    code: (res.body.error?.code as string | undefined) ?? null,
    rows: Array.isArray(res.body.rows) ? res.body.rows.length : null,
    colo: res.ray?.split("-").at(-1) ?? null,
    ms: res.ms,
  };
}

test("hosted sandbox in a Durable Object: every request with the same session reaches the deployed sandbox", async ({ page }) => {
  // A temporary Studio's D1 answers authenticated routes in seconds (GET /sandbox of a project with no sandbox took
  // ~7 s on the 8.15 run), so 75 requests need room.
  test.setTimeout(1_200_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `sbxdo-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Array<{ row: string; result: string }> = [];
  const record = (row: string, result: string) => rows.push({ row, result });

  // Sign up and create a project that assembles: workspaces, sign-in, a data table (8.10's live project).
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Sandbox DO");
  await page.getByTestId("auth-email-input").fill(`sbxdo-${suffix}@example.com`);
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
      author: { type: "human", id: "sbxdo" },
      summary: "Seed the sandbox Durable Object project",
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

  // A real sandbox deploy.
  const deployed = await page.request.post(`/api/projects/${project}/sandbox/deploy`, { headers: { origin }, data: {} });
  expect(deployed.status(), await deployed.text()).toBe(200);
  const deploy = (await deployed.json()) as { sandboxId: string; versionId: string; deployment: { action: string }; steps: Array<{ stepName: string }> };
  record("deploy", `POST /api/projects/<project>/sandbox/deploy -> 200, action ${deploy.deployment.action}, ${deploy.steps.length} provisioner steps`);

  // Sample data in the sandbox's database.
  const now = new Date().toISOString();
  const seeded = await page.request.post(`/api/projects/${project}/environments/preview/data/seed`, {
    headers: { origin },
    data: {
      tables: {
        ent_orders: [
          { id: "o1", workspace_id: "workspace_A", title: "First order", created_at: now, updated_at: now },
          { id: "o2", workspace_id: "workspace_A", title: "Second order", created_at: now, updated_at: now },
        ],
      },
    },
  });
  expect(seeded.status(), await seeded.text()).toBe(200);
  record("seed", "POST .../environments/preview/data/seed -> 200: two rows written to the sandbox's database");

  const rowsUrl = `/api/projects/${project}/environments/preview/data/tables/orders/rows?workspaceId=workspace_A`;
  const sandboxUrl = `/api/projects/${project}/sandbox`;
  const answers: Answer[] = [];

  // In parallel: 20 from the page, 20 from the same session outside it.
  const parallel = await Promise.all([
    ...Array.from({ length: 20 }, async () => answerOf("page", "rows", await fromPage(page, rowsUrl))),
    ...Array.from({ length: 20 }, async () => answerOf("session", "rows", await fromSession(page, rowsUrl))),
  ]);
  answers.push(...parallel);
  // In sequence: 20 more, alternating the data read and the sandbox summary (whose quotas come from the sandbox).
  for (let i = 0; i < 20; i += 1) {
    if (i % 2 === 0) answers.push(answerOf(i % 4 === 0 ? "page" : "session", "rows", await (i % 4 === 0 ? fromPage : fromSession)(page, rowsUrl)));
    else {
      const summary = await (i % 4 === 1 ? fromPage : fromSession)(page, sandboxUrl);
      expect(summary.status).toBe(200);
      expect(summary.body.sandbox?.sandboxId).toBe(deploy.sandboxId);
      // The database size comes from the sandbox itself; an isolate without the sandbox would report none.
      expect(summary.body.sandbox?.quotas?.d1BytesUsed).toBeGreaterThan(0);
      answers.push(answerOf(i % 4 === 1 ? "page" : "session", "sandbox", summary));
    }
  }
  for (const a of answers) {
    expect(a.status, JSON.stringify(a)).toBe(200);
    if (a.route === "rows") expect(a.rows, JSON.stringify(a)).toBe(2);
  }
  const reached = answers.filter((a) => a.status === 200).length;
  const notFound = answers.filter((a) => a.code === "SANDBOX_NOT_FOUND" || a.code === "NOT_CONFIGURED").length;
  const colos = [...new Set(answers.map((a) => a.colo).filter(Boolean))];
  record(
    "many requests, one session",
    `${answers.length} requests (40 in parallel: 20 from the page, 20 from the same session outside it; then 20 in sequence alternating the data read and GET /sandbox): ${reached} answered 200 from the sandbox (rows = 2 each; GET /sandbox d1BytesUsed > 0), ${notFound} SANDBOX_NOT_FOUND or NOT_CONFIGURED`,
  );

  // A write, then every later read sees it, whichever isolate answers.
  const more = await page.request.post(`/api/projects/${project}/environments/preview/data/seed`, {
    headers: { origin },
    data: { tables: { ent_orders: [{ id: "o3", workspace_id: "workspace_A", title: "Third order", created_at: now, updated_at: now }] } },
  });
  expect(more.status(), await more.text()).toBe(200);
  const afterWrite = await Promise.all(
    Array.from({ length: 15 }, async (_, i) => answerOf(i % 2 ? "page" : "session", "rows", await (i % 2 ? fromPage : fromSession)(page, rowsUrl))),
  );
  for (const a of afterWrite) {
    expect(a.status, JSON.stringify(a)).toBe(200);
    expect(a.rows, JSON.stringify(a)).toBe(3);
  }
  record("write then read", `one more row written; 15 parallel reads after it (page and session) all answered 200 with 3 rows`);

  // A redeploy of the same build finds the deployed sandbox.
  const again = await page.request.post(`/api/projects/${project}/sandbox/deploy`, { headers: { origin }, data: {} });
  expect(again.status(), await again.text()).toBe(200);
  const second = (await again.json()) as { sandboxId: string; versionId: string; deployment: { action: string } };
  expect(second.sandboxId).toBe(deploy.sandboxId);
  expect(second.deployment.action).toBe("noop");
  expect(second.versionId).toBe(deploy.versionId);
  record("redeploy, same build", `POST .../sandbox/deploy -> 200, same sandbox and version, action ${second.deployment.action}`);

  const resultPath = process.env.STUDIO_LIVE_SANDBOX_DO_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          story: "8.15",
          passed: true,
          rows,
          requests: {
            total: answers.length + afterWrite.length,
            answered200: [...answers, ...afterWrite].filter((a) => a.status === 200).length,
            sandboxNotFoundOrNotConfigured: [...answers, ...afterWrite].filter((a) => a.code === "SANDBOX_NOT_FOUND" || a.code === "NOT_CONFIGURED").length,
            cloudflareColos: colos,
            msMedian: [...answers, ...afterWrite].map((a) => a.ms).sort((x, y) => x - y)[Math.floor((answers.length + afterWrite.length) / 2)],
            msMax: Math.max(...[...answers, ...afterWrite].map((a) => a.ms)),
          },
        },
        null,
        2,
      )}\n`,
    );
  }
});
