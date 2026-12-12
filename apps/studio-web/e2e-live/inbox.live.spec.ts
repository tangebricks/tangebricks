// Story 8.1, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), a coding
// agent's suggested change made through MCP appears in the open Inbox without a reload (the project WebSocket's
// `proposal` frame invalidates the list), Accept all applies it as a new revision, and the item moves to done without a
// reload. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/inbox.live.spec.ts
//
// Set STUDIO_LIVE_INBOX_RESULT to a file path to have the run's observations written there as JSON (the host is not in
// it). The production build has no store hook, so every check reads the URL, the page and the API, as a visitor would.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
// A session check the server fails shows Retry (story 7.14 review); click it, as a visitor would.
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

const VIEW = '[data-testid="view-inbox"]';
const path = (page: Page) => new URL(page.url()).pathname;

interface Row {
  row: string;
  result: string;
}

test("the Inbox on the deployed Studio: an MCP suggestion arrives live and Accept all applies it", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `inbox-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });
  const shown = (url: string) => url.replace(project, "<project>");

  // Sign up and create a project with a workflow to suggest changes to.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Inbox");
  await page.getByTestId("auth-email-input").fill(`inbox-${suffix}@example.com`);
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
      author: { type: "human", id: "inbox" },
      summary: "Seed the inbox project",
      ops: [
        {
          opId: "i-1",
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
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  const orgs = ((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> }).orgs;
  const org = orgs[0]!.id;
  const issued = await page.request.post(`/api/orgs/${org}/mcp-tokens`, {
    headers: { origin },
    data: { clientName: "Claude Desktop", projectId: project, scopes: ["read", "edit"] },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const token = ((await issued.json()) as { token: string }).token;

  // Open the Inbox from the sidebar: the real page, current, with the teaching empty state.
  await page.getByTestId("sidebar-item-inbox").click();
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/inbox`);
  await expect(page.getByTestId("sidebar-item-inbox")).toHaveAttribute("aria-current", "page");
  const empty = page.locator(`${VIEW} [data-slot="empty-state"]`);
  await expect(empty).toContainText("Your coding agent's suggested changes wait here for your review.", { timeout: 30_000 });
  record("open Inbox", "sidebar Inbox -> /p/<project>/inbox, Inbox current; empty state: teaching sentences + Connect your coding agent");

  // The agent suggests a change through MCP while the Inbox is open: the row appears without a reload.
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  const revisionBefore = ((await (await page.request.get(`/api/projects/${project}`)).json()) as { revision: number }).revision;
  const proposed = await page.request.post("/mcp", {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mcp-client-id": "agent:claude-code",
      "x-mcp-client-name": "Claude Desktop",
    },
    data: {
      jsonrpc: "2.0",
      id: 8101,
      method: "tools/call",
      params: {
        name: "apply_ops",
        arguments: {
          project,
          baseRev: revisionBefore,
          mode: "propose",
          summary: "Pick the invoice total",
          ops: [{ opId: "i-prop-1", type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: "invoice.total" } }],
        },
      },
    },
  });
  expect(proposed.status()).toBe(200);
  const rpc = (await proposed.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string; status: string }).proposalId;
  const option = page.locator(VIEW).getByRole("option");
  await expect(option).toHaveCount(1, { timeout: 30_000 });
  await expect(option.first()).toContainText("Pick the invoice total");
  await expect(option.first()).toContainText("1 change");
  expect(navigations).toEqual([]);
  record(
    "live arrival",
    `MCP apply_ops mode=propose -> pending suggested change; its row appeared in the open Inbox with no navigation or reload (agent, title, "1 change", age)`,
  );

  // Open it: the detail on the right, the raw id in the path.
  await option.first().click();
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/inbox/${proposalId}`);
  const detail = page.getByTestId("inbox-detail");
  await expect(detail).toHaveAttribute("data-status", "pending");
  await expect(page.getByTestId("inbox-detail-changes")).toContainText("Change the step node-pick in wf-billing");
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  record("open item", `click -> ${shown(path(page)).replace(proposalId, "<proposalId>")}; detail with the change list; axe: 0 violations`);

  // Accept all: a new revision with the change, and the item moves to done, with no reload.
  const navigationsBeforeAccept = navigations.length;
  await page.getByTestId("inbox-accept-all").click();
  await expect(detail).toHaveAttribute("data-status", "accepted", { timeout: 30_000 });
  await expect(page.getByTestId("inbox-detail-outcome")).toContainText("Accepted");
  await expect(option).toHaveCount(0, { timeout: 30_000 });
  const after = (await (await page.request.get(`/api/projects/${project}`)).json()) as {
    revision: number;
    state: { workflows: Array<{ id: string; nodes: Array<{ id: string; data: Record<string, unknown> }> }> };
  };
  expect(after.revision).toBe(revisionBefore + 1);
  const node = after.state.workflows.find((w) => w.id === "wf-billing")!.nodes.find((n) => n.id === "node-pick")!;
  expect(node.data.path).toBe("invoice.total");
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${after.revision}`, { timeout: 30_000 });
  expect(navigations.length).toBe(navigationsBeforeAccept);
  record(
    "Accept all",
    `revision r${revisionBefore} -> r${after.revision}; node-pick path = invoice.total; detail Accepted; pending list empty; env chip r${after.revision}; no reload`,
  );

  // Show done: the accepted item is listed there.
  await page.getByRole("tab", { name: /Done/ }).click();
  await expect.poll(retrying(page, () => new URL(page.url()).searchParams.get("show"))).toBe("done");
  await expect(option).toHaveCount(1, { timeout: 30_000 });
  await expect(option.first()).toContainText("Accepted");
  record("show done", "Done tab -> ?show=done; the item listed as Accepted");

  const resultPath = process.env.STUDIO_LIVE_INBOX_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "8.1", passed: true, rows }, null, 2)}\n`);
});
