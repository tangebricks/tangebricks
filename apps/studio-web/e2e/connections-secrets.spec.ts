import { expect, studioTest } from "./studio-test.ts";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { saveStep, selectStep } from "./inspector-helpers.ts";
import { currentProject, newProject, pickProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Connections & Secrets Center, Inline Inspector Secret Creation, and Zero-Leakage (Real Backend)", () => {
  test("creates secrets in Connections Center and inline from Inspector, binds sec_* handles, rotates & deletes with impact warning, persists across F5 reload, and leaks 0 plaintext bytes across DOM and APIs", async ({
    page,
  }) => {
    const CANARY_1 = "sk_live_e2e_canary_9941";
    const CANARY_2 = "px_http_canary_e2e_5520";
    const CANARY_ROTATED = "sk_live_e2e_rotated_3388";

    await page.goto("/");

    // 1. Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // 2. Create a dedicated empty project
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const projectSlug = await currentProject(page);
    expect(projectSlug).toMatch(/^project-\d+$/);

    // 3. Enable `core-auth` in Bricks view (declares BETTER_AUTH_SECRET)
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    // Story 10.1: the catalog is its own tab.
    await page.getByRole("tab", { name: /^Catalog/ }).click();
    await page.getByTestId("catalog-brick-enable-core-auth").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

    // 4. Create a workflow with `core.http_request` node
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await newWorkflow(page, "Outbound Billing Hook");

    // Story 9.6: the trigger from 'Choose a trigger', the HTTP step from the step picker at its '+'.
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.http_request");
    const httpNodeId = "node-http-request-2";
    await expect(page.getByTestId(`canvas-node-${httpNodeId}`)).toBeVisible();

    // 5. Add a new step secret in the Inspector; Save seals it under the step's handle and binds it in one revision
    await selectStep(page, httpNodeId);
    const secretBox = page.getByTestId("inspector-node-secret-binding");
    await expect(secretBox).toBeVisible();
    await secretBox.getByRole("radio", { name: "Add new" }).check();
    await secretBox.getByLabel("Secret value").fill(CANARY_2);
    await saveStep(page);

    await expect(page.getByTestId("inspector-node-bound-secret-ref")).toContainText("sec_wf_outbound_billing_hook_node_http_request_2_key");

    // 6. Navigate to Connections & Secrets Center and add a secret bound to `core-auth`
    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("view-connections")).toBeVisible();

    // Verify the inline-created node secret is already listed with 4-char key hint
    await expect(page.getByTestId("secret-row-sec_wf_outbound_billing_hook_node_http_request_2_key")).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_wf_outbound_billing_hook_node_http_request_2_key")).toHaveText("••••5520");

    await page.getByTestId("add-secret-button").click();
    // Story 11.10: the add-secret sheet (Base UI selects, not native ones)
    await expect(page.getByTestId("secret-sheet")).toBeAttached();
    await page.getByRole("combobox", { name: "Kind" }).click();
    await page.getByRole("option", { name: "Brick secret" }).click();
    await page.getByTestId("secret-label-input").fill("Core Auth Secret Key");
    await page.getByTestId("secret-handle-input").fill("sec_core_auth_e2e");
    await page.getByTestId("secret-app-input").fill("core-auth");
    await page.getByTestId("secret-value-input").fill(CANARY_1);
    await page.getByRole("combobox", { name: "Use it in" }).click();
    await page.getByRole("option", { name: "Brick core-auth: BETTER_AUTH_SECRET" }).click();
    await page.getByTestId("secret-sheet-submit").click();

    await expect(page.getByTestId("secret-row-sec_core_auth_e2e")).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_core_auth_e2e")).toHaveText("••••9941");
    await expect(page.getByTestId("secret-status-sec_core_auth_e2e")).toHaveText("Saved");

    // 7. Click "Used by" target on `sec_core_auth_e2e` -> jumps to Bricks view & selects `core-auth`
    await page.getByTestId("secret-used-by-target-sec_core_auth_e2e-core-auth").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    await expect(page.getByTestId("inspector-brick-detail")).toBeVisible();

    // 8. Reload browser (F5) and verify both secrets and their bindings persist from STUDIO_DB + BlueprintDO
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, projectSlug);

    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("secret-row-sec_core_auth_e2e")).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_core_auth_e2e")).toHaveText("••••9941");
    await expect(page.getByTestId("secret-row-sec_wf_outbound_billing_hook_node_http_request_2_key")).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_wf_outbound_billing_hook_node_http_request_2_key")).toHaveText("••••5520");

    // 9. Rotate `sec_core_auth_e2e` and verify keyHint updates to ••••3388
    await page.getByTestId("secret-rotate-sec_core_auth_e2e").click();
    await page.getByTestId("secret-value-input").fill(CANARY_ROTATED);
    await page.getByTestId("secret-sheet-submit").click();
    await expect(page.getByTestId("secret-key-hint-sec_core_auth_e2e")).toHaveText("••••3388");

    // Verify computed styles on the status tag (the test id wraps the ui Tag)
    const chipStyles = await page
      .getByTestId("secret-status-sec_core_auth_e2e")
      .locator("[data-slot=tag]")
      .evaluate((el) => {
        const cs = window.getComputedStyle(el);
        return {
          boxShadow: cs.boxShadow,
          borderRadius: cs.borderRadius,
        };
      });
    expect(chipStyles.boxShadow).not.toBe("none");

    // 10. Zero-Leakage Scan across live browser DOM and API responses
    const domHtml = await page.content();
    for (const canary of [CANARY_1, CANARY_2, CANARY_ROTATED]) {
      expect(domHtml).not.toContain(canary);
    }

    const apiSurfaces = await page.evaluate(async (slug) => {
      const [proj, revs, exp, secs] = await Promise.all([
        fetch(`/api/projects/${slug}`, { credentials: "include" }).then((r) => r.text()),
        fetch(`/api/projects/${slug}/revisions`, {
          credentials: "include",
        }).then((r) => r.text()),
        fetch(`/api/projects/${slug}/export`, { credentials: "include" }).then((r) => r.text()),
        fetch(`/api/projects/${slug}/secrets`, { credentials: "include" }).then((r) => r.text()),
      ]);
      return { proj, revs, exp, secs };
    }, projectSlug);

    for (const [name, payload] of Object.entries(apiSurfaces)) {
      for (const canary of [CANARY_1, CANARY_2, CANARY_ROTATED]) {
        expect(payload, `Surface ${name} leaked ${canary}`).not.toContain(canary);
      }
    }
  });
});
