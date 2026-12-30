import { expect, studioTest } from "./studio-test.ts";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { createTable } from "./data-helpers.ts";
import { chooseSetting, fillSetting, insertPill, pills, saveStep, savedSettings, selectStep } from "./inspector-helpers.ts";
import { currentProject, newProject, pickProject, pickWorkflow } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Structured Data-Pill Picker ({{steps.nodeId.output.field}}) and dynamic data-driven ports (Real Backend)", () => {
  test("builds 'When invoice created -> if status == paid -> format & send email to customer_email' with zero typed '{{' expressions and persists across F5 reload", async ({
    page,
  }) => {
    await page.goto("/");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create a dedicated empty project for Data-Pill Picker E2E
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const createdProjectSlug = await currentProject(page);
    expect(createdProjectSlug).toMatch(/^project-\d+$/);

    // 1. Navigate to Data (Entities) view, turn on dynamic-entities, and create `invoices` entity
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();

    // Story 10.9: New table (a name and the first field) also turns on dynamic-entities, in one revision; each other
    // field is one more under Fields.
    await createTable(page, "invoices", [
      { name: "amount", type: "number" },
      { name: "status", type: "enum", values: "draft, sent, paid" },
      { name: "customer_email", type: "string" },
    ]);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r3");

    // 2. Navigate to Workflows tab and create "Invoice Paid Email Flow"
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    await newWorkflow(page, "Invoice Paid Email Flow");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-invoice-paid-email-flow");

    // 3. Story 9.6: the trigger is the event dynamic-entities declares (Entity Record Created), from 'Choose a trigger';
    // the If is added at the trigger's '+', and Format Template at the If's 'yes' '+', each connected as it is added.
    const trigNodeId = "trigger";
    const ifNodeId = "node-if-2";
    const formatNodeId = "node-format-template-3";

    await chooseTrigger(page, "event", "dynamic-entities.record_created");
    await addStep(page, trigNodeId, "core.if", { id: ifNodeId });
    await addStep(page, ifNodeId, "core.format_template", { output: "true", id: formatNodeId });

    // 4. Select Trigger node, bind it to `invoices` entity, verify dynamic `col-*` ports, and save
    await selectStep(page, trigNodeId);
    await chooseSetting(page, "entity", "invoices");
    await expect(page.getByTestId("dynamic-port-out-col-id")).toHaveText("id: string");
    await expect(page.getByTestId("dynamic-port-out-col-amount")).toHaveText("amount: number");
    await expect(page.getByTestId("dynamic-port-out-col-status")).toHaveText("status: string");
    await expect(page.getByTestId("dynamic-port-out-col-customer_email")).toHaveText("customer_email: string");
    await saveStep(page);

    // 6. Select `ifNodeId` and pick `status` from "Data from earlier steps" with ZERO typed '{{' expressions. Story 9.13:
    // the trigger holds the record under `record`, so the pill is `record.status` (the path the run has).
    await selectStep(page, ifNodeId);
    await insertPill(page, "field", trigNodeId, "record.status");
    await expect(pills(page, "field")).toHaveText(["status"]);
    await fillSetting(page, "value", "paid");
    await saveStep(page);

    // 7. Select `formatNodeId` and pick `customer_email`, `id`, and `amount` with ZERO typed '{{' expressions
    await selectStep(page, formatNodeId);
    await insertPill(page, "to", trigNodeId, "record.customer_email");
    await expect(pills(page, "to")).toHaveText(["customer_email"]);
    await insertPill(page, "template", trigNodeId, "record.id");
    await insertPill(page, "template", trigNodeId, "record.amount");
    await expect(pills(page, "template")).toHaveText(["id", "amount"]);
    await saveStep(page);

    // 8. Reload page (F5) and verify BlueprintDO persisted all Data-Pill bindings
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();

    await pickProject(page, createdProjectSlug);

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await pickWorkflow(page, "wf-invoice-paid-email-flow");

    await selectStep(page, ifNodeId);
    await expect(pills(page, "field")).toHaveText(["status"]);
    const persistedIfConfig = await savedSettings(page);
    expect(persistedIfConfig.field).toBe(`{{steps.${trigNodeId}.output.record.status}}`);
    expect(persistedIfConfig.value).toBe("paid");

    await selectStep(page, formatNodeId);
    await expect(pills(page, "to")).toHaveText(["customer_email"]);
    await expect(pills(page, "template")).toHaveText(["id", "amount"]);

    const persistedFormatConfig = await savedSettings(page);
    expect(persistedFormatConfig.to).toBe(`{{steps.${trigNodeId}.output.record.customer_email}}`);
    expect(String(persistedFormatConfig.template)).toContain(`{{steps.${trigNodeId}.output.record.id}}`);
    expect(String(persistedFormatConfig.template)).toContain(`{{steps.${trigNodeId}.output.record.amount}}`);
  });
});
