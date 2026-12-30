// Story 10.4: the brick inspector's Settings on the Bricks page. A brick missing a secret shows that need first; Fix
// lands on the secret's field and highlights it; binding a saved secret and moving a slider are counted and saved as one
// revision, which one Ctrl+Z undoes; closing with an unsaved edit asks "Discard changes?"; axe and the tells check pass
// with the inspector open.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function checkInspector(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=inspector]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=inspector]")).toEqual([]);
}

/** The brick's settings and secret bindings, as the server holds them. */
async function serverBrick(page: Page, project: string, brickId: string) {
  const res = await page.request.get(`/api/projects/${project}`);
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as {
    state: { bricks: Array<{ id: string; config: Record<string, unknown> }>; secretRefs: Array<{ targetId: string; secretName: string; ref: string }> };
  };
  return {
    config: body.state.bricks.find((b) => b.id === brickId)?.config ?? null,
    secrets: body.state.secretRefs.filter((r) => r.targetId === brickId).map((r) => `${r.secretName}=${r.ref}`),
  };
}

test.describe("Brick inspector Settings (story 10.4)", () => {
  test("shows the missing secret first, Fix lands on it, a saved secret and a slider save as one revision undone with one Ctrl+Z", async ({ page }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // Integration connections needs the PX_CONN_KEY secret; a saved secret is ready to pick.
    const seeded = await page.request.post(`/api/projects/${project}/ops`, {
      data: {
        summary: "Seed connections",
        ops: [
          { opId: "s-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "s-2", type: "enable_brick", brickId: "integration-connections", config: {} },
        ],
      },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const handle = `sec_${project.replace(/-/g, "_")}_conn`;
    const sealed = await page.request.post(`/api/projects/${project}/secrets`, {
      data: { ref: handle, kind: "brick_secret", label: "Connections key", appOrBrick: "integration-connections", value: `k_${"7".repeat(32)}` },
    });
    expect(sealed.ok(), await sealed.text()).toBe(true);
    const seededBrick = await serverBrick(page, project, "integration-connections");

    await page.goto(`/p/${project}/bricks/integration-connections`);
    const inspector = page.locator("[data-slot=inspector]");
    await expect(inspector.getByRole("heading", { name: "Workspace Integration Connections" })).toBeVisible({ timeout: 15_000 });

    // The need comes first, as a sentence; Fix lands on the secret's field and highlights it.
    const need = page.getByTestId("brick-blocking-need");
    await expect(need).toContainText("needs the secret PX_CONN_KEY.");
    expect(await inspector.locator("[data-slot=inspector-body] section").first().getAttribute("data-testid")).toBe("brick-blocking-need");
    await checkInspector(page);
    await need.getByRole("button", { name: "Fix" }).click();
    const field = page.getByTestId("inspector-highlighted-field");
    await expect(field).toHaveAttribute("data-field-key", "PX_CONN_KEY");
    await expect(page.locator("#brick-secret-PX_CONN_KEY")).toHaveAttribute("data-fix-highlight", "");
    await expect(page.locator("#brick-secret-PX_CONN_KEY [role=combobox]")).toBeFocused();

    // Bind the saved secret and move a slider: two unsaved fields, one Save, one revision.
    await page.locator("#brick-secret-PX_CONN_KEY [role=combobox]").click();
    await page.getByRole("option", { name: handle }).click();
    const slider = page.getByTestId("inspector-setting-refreshWindowSeconds").getByRole("slider");
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(inspector.locator("footer [role=status]")).toHaveText("2 unsaved fields");
    await checkInspector(page);
    const before = await revision(page);
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);
    await expect(page.getByTestId("brick-blocking-need")).toHaveCount(0);
    const saved = await serverBrick(page, project, "integration-connections");
    expect(saved.secrets).toEqual([`PX_CONN_KEY=${handle}`]);
    expect(saved.config).toMatchObject({ refreshWindowSeconds: 61 });

    // One Ctrl+Z undoes both (focus out of the form first: Esc closes the inspector and returns to the card).
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
    expect(await serverBrick(page, project, "integration-connections")).toEqual(seededBrick);

    // Closing with an unsaved edit asks first; Keep editing keeps it, Discard changes closes.
    await page.getByTestId("enabled-brick-card-integration-connections").click();
    await expect(page.getByTestId("brick-blocking-need")).toBeVisible();
    await page.getByTestId("inspector-setting-oauthStateTtlSeconds").getByRole("slider").focus();
    await page.keyboard.press("ArrowRight");
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");
    await inspector.getByRole("button", { name: "Close the inspector" }).click();
    const dialog = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");
    await inspector.getByRole("button", { name: "Close the inspector" }).click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(inspector).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
  });
});
