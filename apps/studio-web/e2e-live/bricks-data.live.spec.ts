// Story 10.13, live: Bricks and Data end to end on a deployed Studio. A new owner:
//  - sees the empty Bricks (In your app, Imported APIs) and Data pages, each passing axe and the tells check;
//  - imports an API from a bad URL (http, then a loopback host) and gets a sentence and a fix for each, no bare code;
//  - turns on a brick that needs another from the Catalog, and the turn-on sheet says what else turns on and what it adds;
//  - opens that brick's inspector, follows the blocking need's Fix to the missing secret, types its value and saves the
//    settings as one revision (the need is gone and the server holds the binding);
//  - turns off the brick it needed, and the turn-off sheet lists the brick that depends on it; one Ctrl+Z brings both back;
//  - in a second project with a table, edits a record in Preview (with its confirm), switches Records to Production and
//    sees it read-only with the reason;
//  - removes a field after typing its name.
// Runs only when STUDIO_LIVE_URL is set (a deployed Studio, or the local e2e stack at http://127.0.0.1:4173):
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project=live apps/studio-web/e2e-live/bricks-data.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "../e2e/shell-helpers.ts";
import { measureTells } from "../e2e/tells.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {}, actionTimeout: 60_000 });

const LONG = { timeout: 30_000 };

async function signUp(page: Page, name: string, email: string, query = "") {
  retryWhenUnreachable(page);
  await page.goto(`/${query}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible(LONG);
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible(LONG);
}

async function revision(page: Page): Promise<number> {
  return Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
}

async function waitForRevision(page: Page, want: number) {
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${want}`, LONG);
}

interface Check {
  where: string;
  scope: string;
  axeSeriousOrCritical: string[];
  tells: number | null;
}

/** Axe (serious or critical, WCAG 2.1 A/AA) on the scope, and the tells check when asked; both must be clean. */
async function pageCheck(page: Page, where: string, scope: string, tells = true): Promise<Check> {
  await page.mouse.move(0, 0);
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    `axe on ${where}: ${JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary])))}`,
  ).toEqual([]);
  let found: number | null = null;
  if (tells) {
    const t = await measureTells(page, scope);
    expect(t, `tells on ${where}`).toEqual([]);
    found = t.length;
  }
  return { where, scope, axeSeriousOrCritical: serious.map((v) => v.id), tells: found };
}

/** A mutating call from the page itself, so the browser sends the session cookie and the app's own origin. */
async function call(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, text: await res.text() };
    },
    { method, path, body },
  );
}

async function serverBrick(page: Page, project: string, brickId: string) {
  const res = await call(page, "GET", `/api/projects/${project}`);
  expect(res.status, res.text).toBe(200);
  const body = JSON.parse(res.text) as {
    state: { bricks: Array<{ id: string; config: Record<string, unknown> }>; secretRefs?: Array<{ targetId: string; secretName: string; ref: string }> };
  };
  return {
    on: body.state.bricks.map((b) => b.id).sort(),
    config: body.state.bricks.find((b) => b.id === brickId)?.config ?? null,
    secretNames: (body.state.secretRefs ?? []).filter((r) => r.targetId === brickId).map((r) => r.secretName),
  };
}

test("Bricks and Data on the deployed Studio: turn on with what it needs, Fix and save, turn off with dependents, import refusals, records by environment, typed field removal, axe", async ({
  page,
}) => {
  test.setTimeout(900_000);
  const started = Date.now();
  const suffix = randomBytes(4).toString("hex");
  const project = `bricks-data-${suffix}`;
  const dataProject = `bricks-data-tables-${suffix}`;
  const checks: Check[] = [];
  const result: Record<string, unknown> = { project: "bricks-data-<suffix>", dataProject: "bricks-data-tables-<suffix>" };

  await signUp(page, "Owner", `bricks-data-${suffix}@example.com`, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, LONG);
  await waitForRevision(page, 0);

  await test.step("empty states: Bricks (In your app, Imported APIs) and Data, with axe and the tells check", async () => {
    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "app", LONG);
    await expect(page.getByTestId("bricks-app-empty")).toBeVisible(LONG);
    checks.push(await pageCheck(page, "Bricks, In your app, empty", "[data-testid=view-bricks]"));
    await page.goto(`/p/${project}/bricks?tab=imported`);
    await expect(page.getByTestId("bricks-imported-empty")).toBeVisible(LONG);
    checks.push(await pageCheck(page, "Bricks, Imported APIs, empty", "[data-testid=view-bricks]"));
    await page.goto(`/p/${project}/data`);
    await expect(page.getByTestId("data-empty-brick-off")).toBeVisible(LONG);
    checks.push(await pageCheck(page, "Data, Data tables brick off", "[data-testid=view-data]"));
  });

  await test.step("import an API from a bad URL: a sentence and a fix, the code only in Details", async () => {
    await page.goto(`/p/${project}/bricks?tab=imported`);
    await page.getByTestId("bricks-imported-empty").getByRole("button", { name: "Import an API" }).click();
    const sheet = page.getByTestId("import-api-sheet");
    await expect(sheet).toHaveAttribute("data-step", "1");
    await page.getByTestId("import-api-app").fill("refused");
    const refusals: Array<{ url: string; sentence: string; fix: string; code: string; detailsClosed: boolean }> = [];
    for (const [url, copy] of [
      [
        "http://specs.example/openapi.json",
        { sentence: "The spec URL must start with https://.", fix: "Use the https address of the spec.", code: "IMPORT_URL_NOT_HTTPS" },
      ],
      [
        "https://127.0.0.1/openapi.json",
        {
          sentence: "That address isn't a public https address; private, loopback and metadata hosts are refused.",
          fix: "Use a public URL, or upload the file.",
          code: "IMPORT_URL_FORBIDDEN",
        },
      ],
    ] as const) {
      await page.getByTestId("import-api-url").fill(url);
      await page.getByTestId("import-api-preview").click();
      const error = page.getByTestId("import-api-error");
      await expect(error).toContainText(copy.sentence, LONG);
      await expect(error).toContainText(copy.fix);
      await expect(error.locator("details")).not.toHaveAttribute("open", "");
      await expect(error.locator("details code")).toContainText(copy.code, { useInnerText: false });
      // The code is not in the visible text: only inside the closed Details.
      expect(await error.innerText()).not.toContain(copy.code);
      refusals.push({ url, ...copy, detailsClosed: true });
    }
    await expect(sheet).toHaveAttribute("data-step", "1");
    checks.push(await pageCheck(page, "Import sheet with a refusal", "[data-slot=sheet]", false));
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("bricks-imported-empty")).toBeVisible();
    result.importRefusals = refusals;
  });

  await test.step("turn on a brick that needs another: the sheet says what else turns on and what it adds; one revision", async () => {
    await page.goto(`/p/${project}/bricks?tab=catalog`);
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", LONG);
    await page.getByTestId("catalog-brick-enable-integration-connections").click();
    const sheet = page.getByRole("dialog", { name: "Turn on Workspace Integration Connections" });
    await expect(sheet).toBeVisible(LONG);
    const requires = page.getByTestId("brick-enable-requires");
    await expect(requires).toContainText("This will also turn on: Multi-Tenant Hierarchy.");
    const alsoTurnsOn = (await requires.innerText()).trim();
    const lists = await sheet
      .getByRole("list")
      .evaluateAll((els) =>
        els.map((el) => ({ name: el.getAttribute("aria-label"), items: Array.from(el.querySelectorAll("li")).map((li) => li.textContent?.trim() ?? "") })),
      );
    const routes = lists.find((l) => l.name === "Routes");
    expect(routes?.items.length ?? 0).toBeGreaterThan(0);
    checks.push(await pageCheck(page, "Turn-on sheet", "[data-slot=sheet]"));
    const before = await revision(page);
    await page.getByTestId("brick-enable-confirm").click();
    await expect(sheet).toHaveCount(0, LONG);
    await waitForRevision(page, before + 1);
    await expect(page.getByTestId("catalog-brick-card-integration-connections")).not.toHaveAttribute("data-state", "off", LONG);
    await expect(page.getByTestId("catalog-brick-card-multi-workspace")).not.toHaveAttribute("data-state", "off");
    await page.waitForTimeout(2_000);
    const after = await revision(page);
    expect(after).toBe(before + 1);
    const server = await serverBrick(page, project, "integration-connections");
    expect(server.on).toEqual(expect.arrayContaining(["integration-connections", "multi-workspace"]));
    result.turnOn = {
      brick: "integration-connections",
      alsoTurnsOn,
      adds: lists.filter((l) => l.name),
      revisionBefore: before,
      revisionAfter: after,
      revisions: after - before,
      bricksOnAfter: server.on,
    };
  });

  await test.step("the inspector: the blocking need first, Fix lands on the secret, Save is one revision", async () => {
    await page.getByTestId("catalog-brick-card-integration-connections").click();
    await expect.poll(() => new URL(page.url()).pathname, LONG).toBe(`/p/${project}/bricks/integration-connections`);
    const inspector = page.locator("[data-slot=inspector]");
    await expect(inspector.getByRole("heading", { name: "Workspace Integration Connections" })).toBeVisible(LONG);
    const need = page.getByTestId("brick-blocking-need");
    await expect(need).toContainText("needs the secret PX_CONN_KEY.", LONG);
    const needText = (await need.innerText()).trim();
    const needFirst = (await inspector.locator("[data-slot=inspector-body] section").first().getAttribute("data-testid")) === "brick-blocking-need";
    expect(needFirst).toBe(true);
    checks.push(await pageCheck(page, "Brick inspector with the blocking need", "[data-slot=inspector]"));
    await need.getByRole("button", { name: "Fix" }).click();
    await expect(page.getByTestId("inspector-highlighted-field")).toHaveAttribute("data-field-key", "PX_CONN_KEY");
    await expect(page.locator("#brick-secret-PX_CONN_KEY")).toHaveAttribute("data-fix-highlight", "");
    // No saved secret yet: the field asks for the value, which Save seals in Studio's vault.
    const secretValue = inspector.getByRole("textbox", { name: "Secret value" });
    await expect(secretValue).toBeFocused();
    await secretValue.fill(`k_${randomBytes(16).toString("hex")}`);
    const slider = page.getByTestId("inspector-setting-refreshWindowSeconds").getByRole("slider");
    const sliderBefore = Number(await slider.getAttribute("aria-valuenow"));
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(inspector.locator("footer [role=status]")).toHaveText("2 unsaved fields");
    checks.push(await pageCheck(page, "Brick inspector with two unsaved fields", "[data-slot=inspector]"));
    const before = await revision(page);
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await waitForRevision(page, before + 1);
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0, LONG);
    await expect(page.getByTestId("brick-blocking-need")).toHaveCount(0, LONG);
    await page.waitForTimeout(2_000);
    const after = await revision(page);
    expect(after).toBe(before + 1);
    const saved = await serverBrick(page, project, "integration-connections");
    expect(saved.secretNames).toEqual(["PX_CONN_KEY"]);
    expect(saved.config?.refreshWindowSeconds).toBe(sliderBefore + 1);
    result.inspector = {
      brick: "integration-connections",
      blockingNeed: needText,
      needFirstInBody: needFirst,
      fixLandedOn: "PX_CONN_KEY",
      saved: { secretBound: saved.secretNames, refreshWindowSeconds: saved.config?.refreshWindowSeconds ?? null },
      revisionBefore: before,
      revisionAfter: after,
      revisions: after - before,
      needAfterSave: 0,
    };
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0, LONG);
  });

  await test.step("turn off the brick it needed: the sheet lists what depends on it; one revision; one Ctrl+Z brings both back", async () => {
    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("enabled-brick-card-multi-workspace")).toBeVisible(LONG);
    await page.getByTestId("enabled-brick-disable-multi-workspace").click();
    const sheet = page.locator("[data-slot=sheet]");
    await expect(sheet).toBeVisible(LONG);
    const dependent = page.getByTestId("brick-disable-dep-integration-connections");
    await expect(dependent).toBeVisible();
    const dependentText = (await dependent.innerText()).trim();
    checks.push(await pageCheck(page, "Turn-off sheet", "[data-slot=sheet]"));
    const before = await revision(page);
    await page.getByTestId("brick-disable-confirm").click();
    const step = page.locator("[data-slot=sheet-confirm]");
    await expect(step).toContainText("Ctrl+Z brings it all back.");
    checks.push(await pageCheck(page, "Turn-off sheet, confirm step", "[data-slot=sheet]"));
    await step.getByRole("button", { name: "Turn off 2 bricks" }).click();
    await expect(sheet).toHaveCount(0, LONG);
    await waitForRevision(page, before + 1);
    await expect(page.getByTestId("enabled-brick-card-multi-workspace")).toHaveCount(0);
    await expect(page.getByTestId("enabled-brick-card-integration-connections")).toHaveCount(0);
    const offServer = await serverBrick(page, project, "integration-connections");
    expect(offServer.on).not.toContain("multi-workspace");
    expect(offServer.on).not.toContain("integration-connections");
    await page.keyboard.press("Control+z");
    await waitForRevision(page, before + 2);
    await expect(page.getByTestId("enabled-brick-card-multi-workspace")).toBeVisible(LONG);
    await expect(page.getByTestId("enabled-brick-card-integration-connections")).toBeVisible();
    const backServer = await serverBrick(page, project, "integration-connections");
    expect(backServer.on).toEqual(expect.arrayContaining(["integration-connections", "multi-workspace"]));
    result.turnOff = {
      brick: "multi-workspace",
      dependentListed: dependentText,
      confirmButton: "Turn off 2 bricks",
      revisionBefore: before,
      revisionAfterTurnOff: before + 1,
      bricksOnAfterTurnOff: offServer.on,
      revisionAfterUndo: before + 2,
      bricksOnAfterUndo: backServer.on,
    };
    checks.push(await pageCheck(page, "Bricks, In your app, with bricks", "[data-testid=view-bricks]"));
  });

  const WS = "ws_live";
  await test.step("a second project: Data with the brick on and no tables, then a table, a deployed preview and its records", async () => {
    await page.goto(`/p/${project}/overview?newProject=${dataProject}`);
    await expect(page.getByTestId("studio-shell")).toBeVisible(LONG);
    await newProject(page);
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", dataProject, LONG);
    expect(await currentProject(page)).toBe(dataProject);
    const on = await call(page, "POST", `/api/projects/${dataProject}/ops`, {
      summary: "Turn on Data tables",
      ops: [
        { opId: "d-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "d-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      ],
    });
    expect(on.status, on.text).toBe(200);
    await page.goto(`/p/${dataProject}/data`);
    await expect(page.getByTestId("data-empty-no-tables")).toBeVisible(LONG);
    checks.push(await pageCheck(page, "Data, no tables yet", "[data-testid=view-data]"));

    const table = await call(page, "POST", `/api/projects/${dataProject}/ops`, {
      summary: "Add invoices",
      ops: [
        {
          opId: "d-3",
          type: "add_entity",
          entity: {
            name: "invoices",
            workspaceScoped: true,
            fields: [
              { name: "title", type: "text", required: true, maxLength: 160 },
              { name: "amount_cents", type: "number", required: true, min: 0 },
              { name: "status", type: "enum", required: false, values: ["draft", "paid"] },
            ],
          },
        },
      ],
    });
    expect(table.status, table.text).toBe(200);
    // The project's records live in its preview sandbox: deploy it, then seed a workspace of its own.
    const deployStarted = Date.now();
    const deployed = await call(page, "POST", `/api/projects/${dataProject}/sandbox/deploy`, {});
    expect(deployed.status, deployed.text.slice(0, 500)).toBe(200);
    const deploySeconds = Math.round((Date.now() - deployStarted) / 100) / 10;
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `rec_${i + 1}`,
      workspace_id: WS,
      title: `Record ${i + 1}`,
      amount_cents: (i + 1) * 100,
      created_at: `2026-12-09T10:0${i}:00Z`,
    }));
    const seeded = await call(page, "POST", `/api/projects/${dataProject}/environments/preview/data/seed`, { tables: { ent_invoices: rows } });
    expect(seeded.status, seeded.text.slice(0, 500)).toBe(200);
    result.dataSetup = { sandboxDeploy: deployed.status, sandboxDeploySeconds: deploySeconds, seed: seeded.status, seededRows: rows.length };
  });

  await test.step("Records: edit one in Preview with a confirm, then Production is read-only with the reason", async () => {
    await page.goto(`/p/${dataProject}/data/invoices?ws=${WS}`);
    const records = page.getByTestId("records-tab");
    await expect(records).toBeVisible(LONG);
    const grid = page.getByRole("table", { name: "Records in invoices" });
    const cell = (text: string) => grid.getByRole("cell", { name: text, exact: true });
    await expect(cell("rec_2")).toBeVisible(LONG);
    await expect(page.getByTestId("records-editing-on")).toHaveText("Editing is on in Preview");
    checks.push(await pageCheck(page, "Records, Preview", "[data-testid=records-tab]"));
    checks.push(await pageCheck(page, "Data, table list", "[data-testid=data-list-column]"));

    await cell("rec_2").click();
    await page.getByTestId("record-field-title").fill("Record 2 edited live");
    await page.getByTestId("record-sheet-save").click();
    await expect(page.getByText("Save the changes to rec_2?")).toBeVisible(LONG);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByTestId("record-sheet-save")).toHaveCount(0, LONG);
    const row = grid.getByRole("row").filter({ has: page.getByRole("cell", { name: "rec_2", exact: true }) });
    await expect(row).toContainText("Record 2 edited live", LONG);
    await expect(page.getByTestId("records-audit-latest")).toContainText("changed rec_2 (title)", LONG);
    const audit = (await page.getByTestId("records-audit-latest").textContent())?.trim() ?? null;
    // A reload reads the edit back from the preview's data.
    await page.reload();
    await expect(grid.getByRole("row").filter({ has: page.getByRole("cell", { name: "rec_2", exact: true }) })).toContainText("Record 2 edited live", LONG);

    const envWell = page.getByTestId("records-env");
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Production", exact: true }).click();
    await expect(envWell).toHaveAttribute("data-env", "production");
    const reason = "Production is read-only. Switch to Preview to add or edit records.";
    await expect(records).toContainText(reason, LONG);
    await expect(page.getByTestId("records-editing-on")).toHaveCount(0);
    // With no Production data store (the local stack) Add record is not shown; over Production's records (a deployed
    // Studio) it stays visible, disabled, beside the reason. Either way nothing can be added.
    const addRecord = records.getByRole("button", { name: "Add record" });
    const addShown = await addRecord.count();
    expect(addShown).toBeLessThanOrEqual(1);
    if (addShown === 1) await expect(addRecord).toBeDisabled();
    const addRecordState = addShown === 0 ? "absent" : "disabled";
    checks.push(await pageCheck(page, "Records, Production read-only", "[data-testid=records-tab]"));
    result.records = {
      table: "invoices",
      edited: { id: "rec_2", field: "title", confirm: "Save the changes to rec_2?", readBackAfterReload: true },
      auditLatest: audit,
      production: { reason, addRecord: addRecordState, editingOn: 0 },
    };
  });

  await test.step("Fields: remove a field only after typing its name; one revision", async () => {
    await page.goto(`/p/${dataProject}/data/invoices?tab=fields`);
    await expect(page.getByTestId("fields-tab")).toBeVisible(LONG);
    const order = () => page.getByTestId(/^field-row-/).allTextContents();
    await expect.poll(order, LONG).toEqual(["title", "amount_cents", "status"]);
    checks.push(await pageCheck(page, "Fields", "[data-testid=fields-tab]"));
    await page.getByRole("button", { name: "More actions for field status of invoices" }).click();
    await page.getByRole("menuitem", { name: "Remove field" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Remove the field status from invoices?");
    const confirm = dialog.getByRole("button", { name: /^Remove field/ });
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    const typed = dialog.getByRole("textbox", { name: "Type status to confirm" });
    await typed.fill("statu");
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await expect(dialog).toContainText("That doesn't match.");
    checks.push(await pageCheck(page, "Remove field confirm", "[data-slot=dialog]", false));
    await typed.fill("status");
    await expect(confirm).not.toHaveAttribute("aria-disabled", "true");
    const before = await revision(page);
    await confirm.click();
    await waitForRevision(page, before + 1);
    await expect.poll(order, LONG).toEqual(["title", "amount_cents"]);
    result.fields = {
      table: "invoices",
      removed: "status",
      disabledUntilTyped: true,
      mismatchMessage: "That doesn't match.",
      revisionBefore: before,
      revisionAfter: before + 1,
      fieldsAfter: await order(),
    };
  });

  result.checks = checks;
  result.axe = { runs: checks.length, seriousOrCritical: checks.flatMap((c) => c.axeSeriousOrCritical) };
  result.tells = { runs: checks.filter((c) => c.tells !== null).length, findings: checks.reduce((n, c) => n + (c.tells ?? 0), 0) };
  result.seconds = Math.round((Date.now() - started) / 1000);
  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
});
