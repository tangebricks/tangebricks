// Story 8.6 (AD-8 phase 1): in-tab notifications. The verify line: with the tab visible a new suggested change raises
// the pop-up and the sidebar count; with the tab hidden and permission granted a browser notification fires; nothing
// asks for permission on load. The browser's Notification is a stand-in installed before the page loads (it records
// what is shown and each permission request), and a hidden tab is simulated through `document.visibilityState`. The
// suggestions are real: an agent proposes through MCP and the `inbox` frame reaches the open tab over its socket.
import AxeBuilder from "@axe-core/playwright";
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `notify-${Date.now().toString(36)}`;
const STACK = '[data-slot="inbox-popups"]';

const path = (page: Page) => new URL(page.url()).pathname;

async function signIn(page: Page, url: string) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

let seeded = false;
/** The spec's project in Acme, with a workflow to suggest changes to. */
async function seed() {
  if (seeded) return;
  const token = await e2eProjectToken(PROJECT);
  const res = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      mode: "apply",
      summary: "Seed the notifications project",
      ops: [
        {
          opId: "n-1",
          type: "add_workflow",
          workflow: {
            id: "wf-notify",
            name: "Notify Flow",
            nodes: [
              { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
              { id: "node-pick", type: "transform.pick", label: "Pick Title", data: { path: "title" } },
            ],
            edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    }),
  });
  expect(res.ok, await res.text()).toBe(true);
  seeded = true;
}

let proposals = 0;
/** An agent's suggested change through MCP; returns its id. */
async function propose(summary: string): Promise<string> {
  const token = await e2eProjectToken(PROJECT);
  const revision = ((await (await fetch(`${API}/api/projects/${PROJECT}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { revision: number })
    .revision;
  proposals += 1;
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 8600 + proposals,
      method: "tools/call",
      params: {
        name: "apply_ops",
        arguments: {
          project: PROJECT,
          baseRev: revision,
          mode: "propose",
          summary,
          ops: [{ opId: `n-prop-${proposals}`, type: "update_node", workflowId: "wf-notify", nodeId: "node-pick", data: { path: `title${proposals}` } }],
        },
      },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  return (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;
}

/**
 * Installed before any page script: a Notification stand-in (permission "default" until requested; a request grants
 * it) that records each notification and each request, and a switch for `document.visibilityState`.
 */
async function installNotificationStandIn(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __notify: {
        shown: Array<{ title: string; body?: string; tag?: string }>;
        closed: string[];
        requests: number;
        permission: NotificationPermission;
        hidden: boolean;
      };
      Notification: unknown;
    };
    w.__notify = { shown: [], closed: [], requests: 0, permission: "default", hidden: false };
    const record = w.__notify;
    class StandIn {
      static get permission() {
        return record.permission;
      }
      static requestPermission() {
        record.requests += 1;
        record.permission = "granted";
        return Promise.resolve(record.permission);
      }
      onclick: (() => void) | null = null;
      tag: string;
      constructor(title: string, options: { body?: string; tag?: string } = {}) {
        this.tag = options.tag ?? "";
        record.shown.push({ title, body: options.body, tag: options.tag });
        (w as unknown as { __lastNotification: StandIn }).__lastNotification = this;
      }
      close() {
        record.closed.push(this.tag);
      }
    }
    w.Notification = StandIn;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (record.hidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => record.hidden });
  });
}

type NotifyRecord = { shown: Array<{ title: string; body?: string; tag?: string }>; closed: string[]; requests: number; permission: string; hidden: boolean };
const notifyRecord = (page: Page) => page.evaluate(() => (window as unknown as { __notify: NotifyRecord }).__notify);
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    (window as unknown as { __notify: NotifyRecord }).__notify.hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

/** Resolves when the project socket of the next page load says it is connected (inbox frames can then arrive). */
function socketConnected(page: Page): Promise<void> {
  return new Promise((resolve) => {
    page.on("websocket", (ws) => {
      if (!ws.url().includes(`/api/projects/${PROJECT}/ws`)) return;
      ws.on("framereceived", ({ payload }) => {
        if (String(payload).includes('"type":"connected"')) resolve();
      });
    });
  });
}

async function expectAxeClean(page: Page, selector: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(selector).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page, selector: string) {
  const findings = await measureTells(page, selector);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

test.describe("Story 8.6: in-tab notifications", () => {
  test("a new suggested change raises the pop-up and the count; hidden with permission granted, a browser notification fires; nothing asks on load", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await installNotificationStandIn(page);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    // A suggestion already waiting at load: counted, but no pop-up, no notification, no permission request.
    await propose("Pick the waiting title");
    const connected = socketConnected(page);
    await page.goto(`/p/${PROJECT}/overview`);
    await connected;
    const inbox = page.getByTestId("sidebar-item-inbox");
    await expect(inbox.locator('[data-slot="count-badge"]')).toHaveText("1 to review", { timeout: 15_000 });
    await expect(page.locator(STACK)).toHaveCount(0);
    expect(await notifyRecord(page)).toMatchObject({ requests: 0, shown: [] });

    // Tab visible: a new suggestion raises the pop-up, the count and the announcement, and no browser notification.
    const firstId = await propose("Pick the invoice title");
    const stack = page.getByRole("region", { name: "Agent activity" });
    const cards = stack.locator('[data-slot="inbox-popup"]');
    await expect(cards).toHaveCount(1, { timeout: 15_000 });
    await expect(cards.first()).toContainText("Claude Desktop suggests a change");
    await expect(cards.first()).toContainText("Pick the invoice title");
    // Under the top bar, so its controls stay reachable.
    expect((await stack.boundingBox())!.y).toBeGreaterThanOrEqual(64);
    await expect(inbox.locator('[data-slot="count-badge"]')).toHaveText("2 to review");
    await expect(page.getByTestId("inbox-announcer")).toHaveText("New in Inbox: Claude Desktop suggests a change. Pick the invoice title.");
    expect((await notifyRecord(page)).shown).toEqual([]);
    // The permission is asked in context, with this first pop-up; only its button asks the browser.
    const ask = stack.locator('[data-slot="inbox-popup-ask"]');
    await expect(ask).toContainText("Get a browser notification when an agent needs you and this tab is in the background.");
    expect((await notifyRecord(page)).requests).toBe(0);
    await expectAxeClean(page, STACK);
    await expectNoTells(page, STACK);
    await ask.getByRole("button", { name: "Turn on notifications" }).click();
    // The browser ask is answered and goes. Story 12.6: with notifications allowed, the same slot then offers push on
    // this device (the e2e Studio has a fixture VAPID key), once its public key has loaded. So the browser ask is gone
    // and the push offer takes its place; Not now declines it, and then nothing asks.
    await expect(ask.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
    await expect(ask).toContainText("Get a push notification on this device when an agent needs you, even when Studio is closed.", { timeout: 15_000 });
    await ask.getByRole("button", { name: "Not now" }).click();
    await expect(ask).toHaveCount(0);
    expect(await notifyRecord(page)).toMatchObject({ requests: 1, permission: "granted" });

    // Tab hidden, permission granted: the next suggestion fires a browser notification with only its plain title.
    await setHidden(page, true);
    const secondId = await propose("Pick the invoice total");
    await expect.poll(async () => (await notifyRecord(page)).shown.length, { timeout: 15_000 }).toBe(1);
    expect((await notifyRecord(page)).shown[0]).toEqual({
      title: "Claude Desktop suggests a change",
      body: "Pick the invoice total",
      tag: `tangebricks:${PROJECT}:${secondId}`,
    });
    // The pop-up waits for the person too, and the count moved.
    await expect(cards).toHaveCount(2);
    await expect(inbox.locator('[data-slot="count-badge"]')).toHaveText("3 to review");
    // Seen again: the browser notification is closed; the pop-up stays.
    await setHidden(page, false);
    await expect.poll(async () => (await notifyRecord(page)).closed).toEqual([`tangebricks:${PROJECT}:${secondId}`]);

    // Dismiss closes a card; Review opens the item in Inbox.
    await cards
      .filter({ hasText: "Pick the invoice total" })
      .getByRole("button", { name: /^Dismiss/ })
      .click();
    await expect(cards).toHaveCount(1);
    await cards
      .first()
      .getByRole("button", { name: /^Review/ })
      .click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${firstId}`);
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", firstId, { timeout: 15_000 });
    await expect(page.locator(STACK)).toHaveCount(0);

    // A reload is a new load: nothing is raised again for what is already waiting.
    const again = socketConnected(page);
    await page.reload();
    await again;
    await expect(page.getByTestId("inbox-detail")).toBeVisible({ timeout: 15_000 });
    expect(await notifyRecord(page)).toMatchObject({ shown: [] });
    await expect(page.locator(STACK)).toHaveCount(0);
  });
});
