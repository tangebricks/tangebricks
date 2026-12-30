import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { ERROR_COPY } from "../src/copy/errors.ts";
import { knownReadinessCodes } from "../src/copy/readiness.ts";
import { bareCodesIn, visibleTextSegments } from "./bare-code.ts";
import { oversizeSpecFile, openApiSpec, specFile } from "./import-api-fixtures.ts";
import { newProject } from "./shell-helpers.ts";

const test = studioTest();

// Story 6.13, story 10.6: import your own API from Studio, through the import sheet: 1 the source (a spec file or URL,
// the app id), 2 the operations (at most 30), 3 the review, then Import, which makes the same proposal the MCP import_api
// tool makes and accepts it as this session; the import shows under Imported APIs. Each spec here is a local fixture
// uploaded to the real import service on a project of the test's own; the refused URLs are refused before any fetch.

const KNOWN = new Set([...Object.keys(ERROR_COPY), ...knownReadinessCodes()]);

async function signInAsAlice(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });
  if (await authScreen.isVisible()) {
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
  }
  await expect(shell).toBeVisible({ timeout: 15_000 });
}

/** A new project of this test's own, on its Bricks page. */
async function openOwnProjectBricks(page: Page) {
  await signInAsAlice(page);
  await newProject(page);
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0", { timeout: 15_000 });
  await page.getByTestId("sidebar-item-bricks").click();
  await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
}

async function expectAxeClean(page: Page, where: string) {
  await page.mouse.move(0, 0);
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const results = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })),
    `axe on ${where}`,
  ).toEqual([]);
}

async function expectNoBareCodes(page: Page, where: string) {
  const segments = await page.locator("[data-slot=sheet]").evaluate(visibleTextSegments, true);
  expect(bareCodesIn(segments, KNOWN), `bare codes on ${where}`).toEqual([]);
}

/** A refusal: its sentence and fix are visible, and its code is only inside the closed Details. */
async function expectSentenceAndFix(page: Page, copy: { sentence: string; fix: string; code: string }, where: string) {
  const error = page.getByTestId("import-api-error");
  await expect(error).toContainText(copy.sentence);
  await expect(error).toContainText(copy.fix);
  await expect(error.locator("details")).not.toHaveAttribute("open", "");
  await expect(error.locator("details code")).toContainText(copy.code, { useInnerText: false });
  await expectNoBareCodes(page, where);
}

test("Story 10.6: import a local spec end to end through the three steps, and see it under Imported APIs", async ({ page }) => {
  await openOwnProjectBricks(page);
  const open = page.getByTestId("import-api-open");
  await open.click();
  const sheet = page.getByTestId("import-api-sheet");
  await expect(sheet).toHaveAttribute("data-step", "1");
  await expectAxeClean(page, "step 1, the source");

  await page.getByRole("radio", { name: "Upload a file" }).click();
  await page.getByTestId("import-api-file").setInputFiles(specFile("petstore.json", openApiSpec("Petstore", 3, { approximation: true })));
  await expect(page.getByTestId("import-api-file-note")).toHaveText("Chosen: petstore.json");
  await page.getByTestId("import-api-app").fill("petstore");
  await page.getByTestId("import-api-preview").click();

  await expect(sheet).toHaveAttribute("data-step", "2", { timeout: 15_000 });
  await expect(page.getByTestId("import-api-count")).toContainText("3 of at most 30 selected, from 3 in the spec.");
  await expect(page.getByTestId("import-api-op-listPets")).toContainText("GET /pets");
  await expectAxeClean(page, "step 2, the operations");
  // Leave one out: the review is previewed again for the two that stay.
  await page.getByTestId("import-api-op-getThing02").getByRole("checkbox").click();
  await page.getByTestId("import-api-review").click();

  await expect(sheet).toHaveAttribute("data-step", "3", { timeout: 15_000 });
  await expect(page.getByTestId("import-api-report")).toContainText("https://api.petstore.example/v1");
  await expectNoBareCodes(page, "step 3, the review");
  await expectAxeClean(page, "step 3, the review");
  // The fixture's oneOf parameter imports as an approximation: Import waits for the acknowledgement.
  await expect(page.getByTestId("import-api-acknowledgements")).toContainText("List pets: Schema composition erased");
  await expect(page.getByTestId("import-api-report")).toContainText("petstore");
  await expect(page.getByTestId("import-api-approve")).toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("import-api-acknowledge").getByRole("checkbox").click();
  await expect(page.getByTestId("import-api-approve")).not.toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("import-api-approve")).toHaveText("Import 2 operations");
  await page.getByTestId("import-api-approve").click();

  // The sheet closes on Imported APIs, focus goes back to Import, and the card is the stored import.
  await expect(sheet).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("import-api-done")).toContainText("Imported petstore. Its 2 operations are now workflow steps.");
  await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "imported");
  await expect(open).toBeFocused();
  const card = page.getByTestId("imported-integration-card-petstore");
  await expect(card).toContainText("Imported");
  await expect(card).toContainText("api.petstore.example");
  await expect(card).toContainText("Uploaded file petstore.json");
  // A reload reads it back from the server.
  await page.reload();
  await expect(page.getByTestId("imported-integration-card-petstore")).toContainText("api.petstore.example", { timeout: 15_000 });
});

test("Story 10.6: an http URL, a URL with credentials, an oversize spec and 31 operations each show a sentence and a fix, with no bare code", async ({
  page,
}) => {
  await openOwnProjectBricks(page);
  await page.getByTestId("import-api-open").click();
  await page.getByTestId("import-api-app").fill("refused");

  await page.getByTestId("import-api-url").fill("http://specs.example/openapi.json");
  await page.getByTestId("import-api-preview").click();
  await expectSentenceAndFix(
    page,
    { sentence: "The spec URL must start with https://.", fix: "Use the https address of the spec.", code: "IMPORT_URL_NOT_HTTPS" },
    "an http URL",
  );
  await expectAxeClean(page, "step 1 with a refusal");

  await page.getByTestId("import-api-url").fill("https://someone:secret@specs.example/openapi.json");
  await page.getByTestId("import-api-preview").click();
  await expectSentenceAndFix(
    page,
    { sentence: "The spec URL carries a username, password, key or token.", fix: "Remove them from the URL.", code: "IMPORT_URL_CREDENTIALS" },
    "a URL with credentials",
  );

  await page.getByRole("radio", { name: "Upload a file" }).click();
  await page.getByTestId("import-api-file").setInputFiles(oversizeSpecFile());
  await page.getByTestId("import-api-preview").click();
  await expectSentenceAndFix(
    page,
    { sentence: "The spec is larger than 2 MiB.", fix: "Trim it to the operations you need and upload that.", code: "IMPORT_SPEC_TOO_LARGE" },
    "an oversize spec",
  );

  await page.getByTestId("import-api-file").setInputFiles(specFile("many.json", openApiSpec("Many", 31)));
  await expect(page.getByTestId("import-api-file-note")).toHaveText("Chosen: many.json");
  await page.getByTestId("import-api-preview").click();
  await expect(page.getByTestId("import-api-sheet")).toHaveAttribute("data-step", "2", { timeout: 15_000 });
  const cap = page.getByTestId("import-api-cap");
  await expect(cap).toContainText("This spec has 31 operations; one import holds at most 30.");
  await expect(cap).toContainText("The first 30 are selected. Untick the ones you don't need, then tick the others you want.");
  await expect(page.getByTestId("import-api-count")).toContainText("30 of at most 30 selected, from 31 in the spec.");
  // The 31st can't be ticked: it is disabled, the reason said once by the count line.
  await expect(page.getByTestId("import-api-op-getThing30").getByRole("checkbox")).toBeDisabled();
  await expectNoBareCodes(page, "31 operations");
  await expectAxeClean(page, "step 2 at the cap");
});
