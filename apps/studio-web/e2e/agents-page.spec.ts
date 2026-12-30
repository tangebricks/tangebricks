// Story 11.13: the Agents page, against the e2e backend. An agent connected to a new project (a project-bound MCP token,
// issued by the Acme owner, that made one call) shows with its scopes and last seen. Turning off its deploy scope asks
// first, then the API refuses that token's deploy for the missing scope. Revoking it asks in a dialog naming it, and it
// then shows under Revoked. A builder gets the reason, with no scope switches and no Revoke. Axe and the tells check pass.
import AxeBuilder from "@axe-core/playwright";
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eJoinOrg, e2eOwnerApi } from "./project-token.ts";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-agents]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-agents]")).toEqual([]);
}

/** The agent's deploy of Preview, with its own token. */
async function agentDeploy(project: string, token: string): Promise<{ status: number; code: string; message: string }> {
  const res = await fetch(`${API}/api/projects/${encodeURIComponent(project)}/environments/preview/deploy`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  return { status: res.status, code: body.error?.code ?? "", message: body.error?.message ?? "" };
}

test.describe("Agents page (story 11.13)", () => {
  test("shows a connected agent's scopes and last seen, turns off deploy, revokes it, and gives a builder the reason", async ({ page, browser }) => {
    test.setTimeout(180_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);

    // An agent connected to the project, which made one call (its deploy, which its deploy scope lets it ask for).
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    const issued = await e2eOwnerApi(`/api/orgs/${acme!.id}/mcp-tokens`, { projectId: project, clientName: "Claude Code", scopes: ["read", "edit", "deploy"] });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const token = issued.body.token as string;
    const tokenId = issued.body.id as string;
    const before = await agentDeploy(project, token);
    expect(before.message).not.toContain('"deploy" scope');

    // The agent, its scopes and last seen.
    await page.goto(`/p/${project}/agents`);
    const view = page.getByTestId("view-agents");
    await expect(view).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("sidebar-item-agents")).toHaveAttribute("aria-current", "page");
    const card = page.getByTestId(`agent-${tokenId}`);
    await expect(card).toContainText("Claude Code");
    await expect(card).toContainText(`Project ${project}`);
    await expect(card).toContainText(/Last seen (just now|\d+ min ago)/);
    const deploySwitch = card.getByRole("switch", { name: /^Deploy/ });
    await expect(deploySwitch).toBeChecked();
    await expect(card.getByRole("switch", { name: /^Read/ })).toBeChecked();
    await expect(card.getByRole("switch", { name: /^Connections/ })).not.toBeChecked();
    await checkPage(page);

    // Turning off deploy asks first, naming the effect; then the API refuses that token's deploy.
    await deploySwitch.click();
    const confirm = page.getByRole("dialog", { name: "Stop Claude Code asking to deploy?" });
    await expect(confirm).toContainText("Claude Code won't be able to ask to deploy from its next call.");
    await confirm.getByRole("button", { name: "Turn off deploy" }).click();
    await expect(deploySwitch).not.toBeChecked({ timeout: 15_000 });
    const after = await agentDeploy(project, token);
    expect(after.status).toBe(403);
    expect(after.code).toBe("FORBIDDEN_ROLE");
    expect(after.message).toContain('"deploy" scope');

    // Revoke asks in a dialog naming the agent; the agent then shows under Revoked, read only.
    await page.getByTestId(`agent-revoke-${tokenId}`).click();
    const revoke = page.getByRole("dialog", { name: "Revoke Claude Code?" });
    await expect(revoke).toContainText(`Claude Code can no longer reach ${project}`);
    await revoke.getByRole("button", { name: "Revoke Claude Code" }).click();
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    await page.getByTestId("agents-show-revoked").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("show")).toBe("revoked");
    await expect(card).toContainText("Revoked");
    await expect(card.getByRole("switch")).toHaveCount(0);
    await expect(page.getByTestId(`agent-revoke-${tokenId}`)).toHaveCount(0);
    expect((await agentDeploy(project, token)).status).toBe(401);
    await checkPage(page);

    // A builder of Acme: the reason, no scope switches and no Revoke.
    const email = `builder-${crypto.randomUUID().slice(0, 8)}@example.com`;
    // Story 11.16: they join the way a person does, by accepting an invite.
    await e2eJoinOrg(acme!.id, { email, password: "builderpass123", name: "Bea Builder" }, "builder");
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const builder = await context.newPage();
    await signIn(builder, email, "builderpass123");
    await builder.goto(`/p/${project}/agents`);
    await expect(builder.getByTestId("view-agents")).toHaveAttribute("data-state", "read-only", { timeout: 15_000 });
    await expect(builder.getByTestId("agents-read-only")).toContainText("Builders can't manage agents. Ask an owner or admin.");
    await expect(builder.getByRole("switch")).toHaveCount(0);
    await expect(builder.getByRole("button", { name: /^Revoke/ })).toHaveCount(0);
    await expect(builder.getByTestId("agents-connect")).toBeDisabled();
    await checkPage(builder);
    await context.close();
  });
});
