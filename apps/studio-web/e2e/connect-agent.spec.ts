// Story 11.14: Connect an agent, against the e2e backend. Overview's "Connect your coding agent" opens the Agents
// page's Connect an agent sheet. The owner creates a token there, copies the Claude Code command, and the agent makes
// one MCP call with the token from that command; the sheet's check turns to connected with the agent's name (story
// 11.24's agent-connected frame; nothing polls), and the notification ask shows, whose button asks the browser once
// (Notification.requestPermission is stubbed and counted: never on load, never while waiting, once after). Axe
// (wcag22aa included) and the tells check pass with the sheet open, before and after the connection. The token is not
// on the page once the sheet is closed.
import AxeBuilder from "@axe-core/playwright";
import { WEB } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function axeSheet(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  // The tells check, on the sheet, as the old Overview dialog's test ran it.
  const tells = await measureTells(page, '[data-slot="sheet"]');
  expect(countTells(tells), tells.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

const permissionAsks = (page: Page) => page.evaluate(() => (window as unknown as { __permissionAsks: number }).__permissionAsks);

test.describe("Connect an agent (story 11.14)", () => {
  test("issues a token in the sheet, copies the command, and turns connected on the agent's first MCP call, asking for notifications once", async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(150_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    // The browser's notification permission, unanswered; every ask is counted.
    await page.addInitScript(() => {
      const w = window as unknown as { __permissionAsks: number; Notification: unknown };
      w.__permissionAsks = 0;
      class StubNotification {
        static permission: NotificationPermission = "default";
        static requestPermission(): Promise<NotificationPermission> {
          w.__permissionAsks += 1;
          StubNotification.permission = "granted";
          return Promise.resolve("granted");
        }
        close() {}
      }
      Object.defineProperty(window, "Notification", { value: StubNotification, configurable: true, writable: true });
    });
    await signIn(page);
    await newProject(page);
    const project = await currentProject(page);

    // Overview (an empty project): Connect your coding agent opens the sheet on Agents.
    await page.goto(`/p/${project}/overview`);
    await expect(page.getByTestId("view-overview")).toHaveAttribute("data-state", "picker", { timeout: 15_000 });
    await page.getByRole("button", { name: "Connect your coding agent" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/agents`);
    await expect.poll(() => new URL(page.url()).searchParams.get("connect")).toBe("1");
    const sheet = page.getByRole("dialog", { name: "Connect an agent" });
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    const body = sheet.getByTestId("connect-agent-sheet");
    await expect(body).toHaveAttribute("data-step", "choose");
    await expect(sheet.getByTestId("connect-agent-cannot")).toContainText("always suggested changes for you to accept in Inbox");
    await expect(sheet.getByTestId("connect-agent-cannot")).toContainText("waits in Inbox for your approval");
    await axeSheet(page);
    expect(await permissionAsks(page)).toBe(0);

    // Create the token (read and edit, the defaults), shown once with the commands.
    await sheet.getByTestId("connect-agent-issue").click();
    await expect(body).toHaveAttribute("data-step", "waiting", { timeout: 15_000 });
    await expect(sheet.getByTestId("connect-agent-check")).toContainText("Waiting for Claude Code to connect");
    await sheet.getByTestId("connect-agent-copy-claude-code").click();
    await expect(sheet.getByTestId("connect-agent-copied")).toHaveText("Copied the Claude Code command.");
    const command = await page.evaluate(() => navigator.clipboard.readText());
    const mcpUrl = `${WEB}/mcp`.replaceAll(".", "\\.");
    expect(command).toMatch(new RegExp(`^claude mcp add --transport http tangebricks ${mcpUrl} --header "Authorization: Bearer [^"\\s]+"$`));
    const token = /Bearer ([^"\s]+)"/.exec(command)![1]!;
    expect(await permissionAsks(page)).toBe(0);

    // The agent's first call, with the token from the copied command.
    const mcp = await request.post("/mcp", {
      headers: { authorization: `Bearer ${token}` },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_blueprint_summary", arguments: { project } } },
    });
    expect(mcp.status()).toBe(200);

    // The check turns connected with the agent's name; the notification ask shows, and its button asks once.
    await expect(sheet.getByTestId("connect-agent-check")).toHaveAttribute("data-connected", "true", { timeout: 15_000 });
    await expect(sheet.getByTestId("connect-agent-check")).toContainText("Claude Code is connected.");
    await expect(body).toHaveAttribute("data-step", "connected");
    await axeSheet(page);
    expect(await permissionAsks(page)).toBe(0);
    await sheet.getByTestId("connection-notification-allow").click();
    await expect.poll(() => permissionAsks(page)).toBe(1);
    await expect(sheet.getByTestId("connection-notification-ask")).toHaveCount(0);

    // Done: the sheet and the token are gone; the agent is listed, seen.
    await sheet.getByTestId("connect-agent-done").click();
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.has("connect")).toBe(false);
    expect(await page.content()).not.toContain(token);
    const card = page.getByTestId("view-agents").locator("li").filter({ hasText: "Claude Code" });
    await expect(card).toContainText("Last seen", { timeout: 15_000 });
    expect(await permissionAsks(page)).toBe(1);
  });
});
