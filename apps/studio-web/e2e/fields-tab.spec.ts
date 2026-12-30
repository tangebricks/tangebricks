// Story 10.9: the Fields tab on the real backend. Add a money field, reorder the fields from the ⋯ menu, remove a field
// (the confirm stays disabled until its name is typed, and lists the workflow that uses it), undo the removal with one
// Ctrl+Z, and axe and the tells check pass on the tab and its confirm.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { addField } from "./data-helpers.ts";
import { e2eAgentOpsWithReview } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

// A project of the spec's own: acme-saas is shared, and earlier specs change its tables.
const PROJECT = `fields-${Date.now().toString(36)}`;

/** The project with the invoices table and a workflow whose If reads its status. */
async function seedProject() {
  const res = await e2eAgentOpsWithReview(PROJECT, {
    summary: "Seed the fields project",
    ops: [
      { opId: "fld-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "fld-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      {
        opId: "fld-3",
        type: "add_entity",
        entity: {
          name: "invoices",
          workspaceScoped: true,
          fields: [
            { name: "title", type: "text", required: true, maxLength: 160 },
            { name: "amount", type: "integer", required: true, min: 0 },
            { name: "status", type: "enum", required: false, values: ["draft", "paid"] },
          ],
        },
      },
      {
        opId: "fld-4",
        type: "add_workflow",
        workflow: {
          id: "wf-notify-paid",
          name: "Notify on paid",
          trigger: { kind: "event", event: "dynamic-entities.record_created" },
          nodes: [
            { id: "trigger", type: "dynamic-entities.record_created", label: "Invoice created", data: { entity: "invoices" }, position: { x: 48, y: 48 } },
            {
              id: "node-if-2",
              type: "core.if",
              label: "If paid",
              data: { field: "{{steps.trigger.output.record.status}}", operator: "eq", value: "paid" },
              position: { x: 48, y: 200 },
            },
          ],
          edges: [{ id: "e-trigger-if", source: "trigger", target: "node-if-2" }],
        },
      },
    ],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function axeClean(page: Page, scope: string) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include(scope).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
}

async function revision(page: Page): Promise<number> {
  return Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
}

const order = (page: Page) => page.getByTestId(/^field-row-/).allTextContents();
const moreFor = (page: Page, field: string) => page.getByRole("button", { name: `More actions for field ${field} of invoices` });

test.describe("Fields tab (story 10.9)", () => {
  test("adds a money field, reorders fields from the menu, removes a field after typing its name with the affected workflow listed, undoes it with one Ctrl+Z, and passes axe", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await seedProject();
    await signIn(page);
    await pickProject(page, PROJECT);
    await page.goto(`/p/${PROJECT}/data/invoices?tab=fields`);
    await expect(page.getByTestId("fields-tab")).toBeVisible({ timeout: 15_000 });
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    await expect.poll(() => order(page)).toEqual(["title", "amount", "status"]);
    // Each type says what it holds, in one line.
    await expect(page.getByTestId("field-type-status")).toContainText("One of a list of values you set");
    const start = await revision(page);

    // Add a money field: one revision.
    await addField(page, { name: "total", type: "money", currencies: "INR, USD" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${start + 1}`);
    await expect(page.getByTestId("field-type-total")).toContainText("money");
    await expect(page.getByTestId("field-type-total")).toContainText("An amount in minor units");
    await expect(page.getByTestId("field-row-total").locator("xpath=ancestor::tr")).toContainText("In INR, USD");
    await expect.poll(() => order(page)).toEqual(["title", "amount", "status", "total"]);

    // Reorder from the ⋯ menu: Move up, one revision; the first field can't move up, and says why.
    await moreFor(page, "total").click();
    await page.getByRole("menuitem", { name: "Move up" }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${start + 2}`);
    await expect.poll(() => order(page)).toEqual(["title", "amount", "total", "status"]);
    await moreFor(page, "title").click();
    await expect(page.getByRole("menuitem", { name: /Move up/ })).toContainText("This is the first field.");
    await page.keyboard.press("Escape");

    await axeClean(page, "[data-testid=fields-tab]");
    expect(await measureTells(page, "[data-testid=fields-tab]")).toEqual([]);

    // Remove status: the confirm names the data lost and the workflow that reads it, and waits for the typed name.
    await moreFor(page, "status").click();
    await page.getByRole("menuitem", { name: "Remove field" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Remove the field status from invoices?");
    await expect(dialog).toContainText("The status value of every record in invoices, in every workspace, is deleted.");
    await expect(dialog.getByTestId("fields-impact-workflow-wf-notify-paid")).toHaveText("Notify on paid");
    const confirm = dialog.getByRole("button", { name: /^Remove field/ });
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await expect(dialog).toContainText("Type status to confirm.");
    const typed = dialog.getByRole("textbox", { name: "Type status to confirm" });
    await typed.fill("statu");
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await expect(dialog).toContainText("That doesn't match.");
    await axeClean(page, "[data-slot=dialog]");
    await typed.fill("status");
    await expect(confirm).not.toHaveAttribute("aria-disabled", "true");
    await confirm.click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${start + 3}`);
    await expect.poll(() => order(page)).toEqual(["title", "amount", "total"]);
    // Focus lands on Add field, as the row that opened the confirm is gone.
    await expect(page.getByTestId("fields-tab").getByRole("button", { name: "Add field" })).toBeFocused();

    // One Ctrl+Z brings the field back, in its place: one more revision.
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${start + 4}`);
    await expect.poll(() => order(page)).toEqual(["title", "amount", "total", "status"]);
    await axeClean(page, "[data-testid=fields-tab]");
  });
});
