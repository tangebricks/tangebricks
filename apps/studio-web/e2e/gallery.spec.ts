// Story 7.3: the dev-only gallery at /_gallery shows the type ramp, Phosphor icons, every elevation level and the
// platinum material, all from tokens. The fonts are self-hosted, so no request leaves Studio's origin. Story 7.4 adds
// the form controls and popups of src/ui, each in every state, and story 7.5 the display components.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Locator, Page } from "@playwright/test";
import { measureTells } from "./tells.ts";

const test = studioTest();

const tokensCss = readFileSync(resolve(import.meta.dirname, "../src/design/tokens.css"), "utf8");

function themeVar(name: string): string {
  const value = tokensCss.match(new RegExp(`\\n  --${name}: ([^;]+);`))?.[1];
  if (value === undefined) throw new Error(`tokens.css has no --${name}`);
  return value;
}

function utilityDecl(utility: string, property: string): string {
  const rule = tokensCss.match(new RegExp(`@utility ${utility} \\{\\n([^}]*)\\}`))?.[1];
  const value = rule?.match(new RegExp(`  ${property}: ([^;]+);`))?.[1];
  if (value === undefined) throw new Error(`tokens.css has no ${property} in @utility ${utility}`);
  return value;
}

// The font token each role uses, as tokens.css's type-<role> utility names it.
function roleFont(role: string): string {
  const family = utilityDecl(`type-${role}`, "font-family").match(/^var\(--(font-[a-z]+)\)$/)?.[1];
  if (!family) throw new Error(`type-${role} does not use a font token`);
  return family;
}

const ROLES = ["display", "h1", "h2", "lead", "body", "label", "caption", "micro", "mono", "mono-stat"];

// Every state the gallery shows for each control of story 7.4 (component-specs 1-4, and the popups).
const CONTROL_STATES: Record<string, string[]> = {
  button: [
    "primary",
    "secondary",
    "ghost",
    "danger",
    "icon-only",
    "dense",
    "loading",
    "loading-demo",
    "disabled-primary",
    "disabled",
    "disabled-danger",
    "long-label",
  ],
  link: ["internal", "external", "in-text"],
  input: ["default", "helper", "error", "disabled", "search", "long-value", "error-timing"],
  textarea: ["default", "error", "disabled"],
  select: ["default", "chosen", "long-value", "error", "disabled", "loading", "dense"],
  combobox: ["default", "chosen", "error", "disabled", "loading"],
  expression: ["pills", "mixed", "raw", "error", "disabled", "loading"],
  secret: ["saved", "new", "none-saved", "error", "disabled", "loading"],
  checkbox: ["unchecked", "checked", "indeterminate", "description", "disabled", "error"],
  switch: ["off", "on", "disabled", "error"],
  radio: ["vertical", "horizontal", "disabled", "error"],
  slider: ["default", "step", "disabled", "error"],
  tooltip: ["default"],
  menu: ["default"],
  popover: ["default"],
};

// Every field's error cell, and the error it shows: the text is visible and the control is marked invalid.
const ERROR_CELLS: Record<string, string> = {
  input: "Use a whole number from 0 to 10.",
  textarea: "Close the quote after 'paid'.",
  select: "Choose where this deploy goes.",
  combobox: "Choose a table this step can read.",
  expression: "Pick a number field, such as amount.",
  secret: "Choose a saved secret or add a new one.",
  checkbox: "Tick this to confirm the delete.",
  switch: "Live sync needs a webhook URL. Add one above.",
  radio: "Choose what happens when a run fails.",
  slider: "A timeout of 0 stops every run. Use 1 or more.",
};

// Every state the gallery shows for each display component of story 7.5 (component-specs 5, 8, 9, 10, 14, 15, 21, 22),
// and the conflict card of story 9.3.
const DISPLAY_STATES: Record<string, string[]> = {
  tag: ["ok", "warn", "danger", "info", "neutral", "long"],
  "count-badge": ["hidden", "zero", "count", "capped"],
  card: ["default", "action", "disabled", "static", "long-title", "loading"],
  "list-row": ["compact", "two-line", "tags", "long", "empty", "loading", "loading-slow", "error"],
  "page-header": ["default", "tabs", "title-only"],
  table: ["default", "loading", "loading-slow", "empty", "error", "read-only"],
  callout: ["info", "warn", "danger", "success", "details"],
  "empty-state": ["default", "learn", "disabled"],
  skeleton: ["shapes", "loading", "slow"],
  "progress-steps": ["running", "failed", "done"],
  "error-state": ["default", "details", "retrying"],
  "bound-plan": ["full", "not-recorded"],
  "fix-it": ["default"],
  "conflict-card": ["default", "busy", "read-only"],
};

const LEVELS = ["sunk", "1", "2", "3", "4"];

/** How the browser computes an authored value: applied to a probe element, so formats compare like for like. */
async function computedFor(page: Page, declarations: Record<string, string>, properties: string[]) {
  return page.evaluate(
    ({ declarations, properties }) => {
      const probe = document.createElement("div");
      for (const [property, value] of Object.entries(declarations)) probe.style.setProperty(property, value);
      document.body.append(probe);
      const cs = window.getComputedStyle(probe);
      const out = Object.fromEntries(properties.map((p) => [p, cs.getPropertyValue(p)]));
      probe.remove();
      return out;
    },
    { declarations, properties },
  );
}

test.describe("design gallery", () => {
  test("renders the type ramp, icons, elevation and platinum from tokens, same-origin only, and passes axe", async ({ page, baseURL }) => {
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));

    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);

    // Type ramp: each role in its own family, features, optical size, size, tracking, weight and wrap.
    const optional = (name: string, fallback: string) => (tokensCss.includes(`\n  --${name}:`) ? themeVar(name) : fallback);
    for (const role of ROLES) {
      const sample = page.getByTestId(`gallery-type-${role}`);
      await expect(sample).toBeVisible();
      const font = roleFont(role);
      const declared: Record<string, string> = {
        "font-family": themeVar(font),
        "font-size": themeVar(`text-${role}`),
        "line-height": themeVar(`text-${role}--line-height`),
        "letter-spacing": optional(`text-${role}--letter-spacing`, "normal"),
        "font-weight": themeVar(`text-${role}--font-weight`),
        "font-feature-settings": optional(`${font}--font-feature-settings`, "normal"),
        "font-variation-settings": optional(`${font}--font-variation-settings`, "normal"),
        "text-wrap": /\n {2}text-wrap: /.test(tokensCss.match(new RegExp(`@utility type-${role} \\{\\n([^}]*)\\}`))?.[1] ?? "")
          ? utilityDecl(`type-${role}`, "text-wrap")
          : "wrap",
      };
      const properties = Object.keys(declared);
      const expected = await computedFor(page, declared, properties);
      const actual = await sample.evaluate((el, props) => {
        const cs = window.getComputedStyle(el);
        return Object.fromEntries(props.map((p) => [p, cs.getPropertyValue(p)]));
      }, properties);
      expect(actual, role).toEqual(expected);
    }
    // Inter Display is Inter's optical size axis at its display end; h2 and body leave it to the browser.
    await expect(page.getByTestId("gallery-type-h1")).toHaveCSS("font-variation-settings", '"opsz" 32');
    await expect(page.getByTestId("gallery-type-body")).toHaveCSS("font-variation-settings", "normal");
    // Tracking, features and heading wrap actually reach the samples (not only equal to a default).
    await expect(page.getByTestId("gallery-type-h1")).not.toHaveCSS("letter-spacing", "normal");
    await expect(page.getByTestId("gallery-type-mono-stat")).not.toHaveCSS("letter-spacing", "normal");
    await expect(page.getByTestId("gallery-type-body")).toHaveCSS("font-feature-settings", '"cv11", "ss01", "tnum"'); // Chrome lists tags sorted
    await expect(page.getByTestId("gallery-type-mono")).toHaveCSS("font-feature-settings", '"tnum"');
    await expect(page.getByTestId("gallery-type-h2")).toHaveCSS("text-wrap", "balance");

    // The self-hosted fonts are loaded, not a fallback.
    const fontsLoaded = await page.evaluate(() => ({
      inter: document.fonts.check('600 24px "Inter Variable"'),
      geist: document.fonts.check('400 12.5px "Geist Mono Variable"'),
      faces: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")),
    }));
    expect(fontsLoaded.inter).toBe(true);
    expect(fontsLoaded.geist).toBe(true);
    expect(fontsLoaded.faces).toEqual(expect.arrayContaining(["Inter Variable", "Geist Mono Variable"]));

    // Icons: Phosphor renders inline SVG.
    const icons = page.getByTestId("gallery-icons").locator("li > svg");
    expect(await icons.count()).toBeGreaterThanOrEqual(12);
    for (const svg of await icons.all()) {
      expect(await svg.evaluate((el) => el.namespaceURI === "http://www.w3.org/2000/svg" && el.querySelector("path") !== null)).toBe(true);
    }

    // Elevation: each sample's background and box-shadow are the generated elev-<level> utility's.
    for (const level of LEVELS) {
      const declared = { background: utilityDecl(`elev-${level}`, "background"), "box-shadow": utilityDecl(`elev-${level}`, "box-shadow") };
      const properties = ["background-color", "background-image", "box-shadow"];
      const expected = await computedFor(page, declared, properties);
      const actual = await page.getByTestId(`gallery-elev-${level}`).evaluate((el, props) => {
        const cs = window.getComputedStyle(el);
        return Object.fromEntries(props.map((p) => [p, cs.getPropertyValue(p)]));
      }, properties);
      expect(actual, `elev-${level}`).toEqual(expected);
      expect(actual["box-shadow"]).not.toBe("none");
    }

    // Platinum: the material's gradient.
    const platinumExpected = await computedFor(page, { background: utilityDecl("platinum", "background") }, ["background-image"]);
    const platinumActual = await page.getByTestId("gallery-platinum").evaluate((el) => window.getComputedStyle(el).backgroundImage);
    expect(platinumActual).toBe(platinumExpected["background-image"]);
    expect(platinumActual).toContain("linear-gradient");

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);

    // Every request, fonts included, went to Studio's own origin.
    const origin = new URL(baseURL!).origin;
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter((url) => !url.startsWith("data:") && new URL(url).origin !== origin)).toEqual([]);
    expect(requests.some((url) => /inter-latin-opsz-normal\.woff2/.test(url))).toBe(true);
    expect(requests.some((url) => /geist-mono-latin-wght-normal\.woff2/.test(url))).toBe(true);
  });

  // Story 7.4: the form controls and popups of src/ui, each in every state its spec names (component-specs 1-4).
  test("shows every form control and popup in every state, with the focus ring, sizes and keyboard popups, and passes axe", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);

    for (const [control, states] of Object.entries(CONTROL_STATES)) {
      for (const state of states) await expect(page.getByTestId(`gallery-state-${control}-${state}`), `${control} ${state}`).toBeVisible();
    }
    // No cell the list above does not name: a new state joins the list, so this test keeps covering it.
    const cells = await page.locator('[data-testid^="gallery-state-"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells.sort()).toEqual(
      Object.entries(CONTROL_STATES)
        .flatMap(([c, ss]) => ss.map((s) => `gallery-state-${c}-${s}`))
        .sort(),
    );

    // Every field's error cell shows its error and marks its control invalid.
    for (const [control, text] of Object.entries(ERROR_CELLS)) {
      const cell = page.getByTestId(`gallery-state-${control}-error`);
      await expect(cell.locator("[data-slot=field-error]"), control).toHaveText(text);
      await expect(cell.locator('[aria-invalid="true"]').first(), control).toBeVisible();
    }

    // A select's or combobox's popup list (the display section's lists and the Data section's table lists are listboxes
    // too, so they are left out).
    const popupList = page.getByRole("listbox").and(page.locator(':not([data-slot="list"]):not([data-slot="table-list"])'));

    // Loading: busy, a spinner, the label kept, and the list does not open.
    const loadingSelect = page.getByTestId("gallery-state-select-loading").getByRole("combobox", { name: "Environment" });
    await expect(loadingSelect).toHaveAttribute("aria-busy", "true");
    await expect(page.getByTestId("gallery-state-select-loading").locator("[data-slot=spinner]")).toBeVisible();
    await loadingSelect.focus();
    await page.keyboard.press("Enter");
    await loadingSelect.click();
    await expect(popupList).toHaveCount(0);
    const loadingCombobox = page.getByTestId("gallery-state-combobox-loading").getByRole("combobox", { name: "Data table" });
    await expect(loadingCombobox).toHaveAttribute("aria-busy", "true");
    await loadingCombobox.click();
    await page.keyboard.press("ArrowDown");
    await expect(popupList).toHaveCount(0);
    const loadingPicker = page.getByTestId("gallery-state-expression-loading").getByRole("button", { name: "Data from earlier steps" });
    await expect(loadingPicker).toHaveAttribute("aria-busy", "true");
    await loadingPicker.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("gallery-state-secret-loading").getByRole("combobox", { name: "Saved secret" })).toHaveAttribute("aria-busy", "true");

    // Sizes: controls 32px, dense 28px; the primary button is the platinum material.
    const height = (testId: string, selector: string) =>
      page
        .getByTestId(testId)
        .locator(selector)
        .first()
        .evaluate((el) => el.getBoundingClientRect().height);
    expect(await height("gallery-state-button-primary", "button")).toBe(32);
    expect(await height("gallery-state-button-dense", "button")).toBe(28);
    expect(await height("gallery-state-input-default", "input")).toBe(32);
    expect(await height("gallery-state-select-default", "[data-slot=select-trigger]")).toBe(32);
    expect(await height("gallery-state-select-dense", "[data-slot=select-trigger]")).toBe(28);
    const platinum = await computedFor(page, { background: utilityDecl("platinum", "background") }, ["background-image"]);
    const primary = page.getByTestId("gallery-state-button-primary").getByRole("button");
    expect(await primary.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe(platinum["background-image"]);

    // The focus ring: 2px platinum, offset 2px, from the keyboard.
    const secondary = page.getByTestId("gallery-state-button-secondary").getByRole("button");
    await secondary.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(secondary).toBeFocused();
    const ring = await secondary.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset, color: cs.outlineColor };
    });
    const platinumColour = await computedFor(page, { color: themeVar("color-platinum") }, ["color"]);
    expect(ring).toEqual({ style: "solid", width: "2px", offset: "2px", color: platinumColour.color });

    // Disabled main action: the reason is visible text the button is described by.
    const deployCell = page.getByTestId("gallery-state-button-disabled-primary");
    const deploy = deployCell.getByRole("button", { name: "Deploy" });
    await expect(deploy).toHaveAttribute("aria-disabled", "true");
    await expect(deploy).toHaveAccessibleDescription("Add a Stripe key to deploy");
    await expect(deployCell.getByText("Add a Stripe key to deploy")).toBeVisible();

    // Disabled with the reason in a tooltip: keyboard focus shows it.
    const addStep = page.getByTestId("gallery-state-button-disabled").getByRole("button", { name: "Add step" });
    await addStep.focus();
    await expect(page.locator("[data-slot=tooltip]", { hasText: "Viewers can't add steps" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=tooltip]")).toHaveCount(0);

    // Long label: one line, cut off with an ellipsis, the full text in a tooltip.
    const long = page.getByTestId("gallery-state-button-long-label").getByRole("button");
    const cut = await long
      .locator("span")
      .first()
      .evaluate((el) => ({ overflow: getComputedStyle(el).textOverflow, cut: el.scrollWidth > el.clientWidth }));
    expect(cut).toEqual({ overflow: "ellipsis", cut: true });
    expect(await long.evaluate((el) => el.getBoundingClientRect().height)).toBe(32);
    await long.focus();
    await expect(page.locator("[data-slot=tooltip]", { hasText: "Open the invoices received from the billing provider" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Popups open by keyboard, Esc closes them, and focus returns to the trigger.
    const menuTrigger = page.getByRole("button", { name: "More actions for invoices" });
    await menuTrigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Rename/ })).toBeFocused();
    // A disabled item's reason is its description; its name stays the label.
    const exportItem = page.getByRole("menuitem", { name: "Export as CSV", exact: true });
    await expect(exportItem).toHaveAccessibleDescription("The table is empty.");
    await expect(exportItem).toContainText("The table is empty.");
    const axeMenu = await new AxeBuilder({ page }).include("[data-slot=menu]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axeMenu.violations.map((v) => v.id)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(menuTrigger).toBeFocused();

    const popoverTrigger = page.getByRole("button", { name: "Show what changes" });
    await popoverTrigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "What this deploy changes" });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    const axePopover = await new AxeBuilder({ page }).include("[data-slot=popover]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axePopover.violations.map((v) => v.id)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(popoverTrigger).toBeFocused();

    const environment = page.getByTestId("gallery-state-select-chosen").getByRole("combobox", { name: "Environment" });
    await environment.focus();
    await page.keyboard.press("Enter");
    await expect(popupList).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popupList).toHaveCount(0);
    await expect(environment).toBeFocused();

    const copy = page.getByRole("button", { name: "Copy revision" });
    await copy.focus();
    await expect(page.locator("[data-slot=tooltip]", { hasText: "Copies rev_0042 to the clipboard" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=tooltip]")).toHaveCount(0);
    await expect(copy).toBeFocused();

    // Expression field: the picker is a tree of upstream fields the arrow keys walk; inserting makes a pill, and the raw
    // view shows the text and comes back unchanged.
    const expression = page.getByTestId("gallery-state-expression-pills");
    await expression.getByRole("button", { name: "Data from earlier steps" }).click();
    const tree = page.getByRole("tree", { name: "Upstream fields" });
    await expect(tree.getByRole("treeitem", { name: "Webhook received" })).toBeFocused();
    await page.keyboard.press("End");
    const lookupStep = tree.getByRole("treeitem", { name: "Find customer" });
    await expect(lookupStep).toBeFocused();
    await expect(lookupStep).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("ArrowRight");
    await expect(lookupStep).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowRight");
    await expect(tree.getByRole("treeitem", { name: "name" })).toBeFocused();
    const axeTree = await new AxeBuilder({ page }).include("[data-slot=popover]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axeTree.violations.map((v) => v.id)).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(tree).toHaveCount(0);
    await expect(expression.locator("[data-slot=expression-pill]")).toHaveText(["email", "name"]);
    await expression.getByRole("button", { name: "Edit as text" }).click();
    await expect(expression.getByRole("textbox", { name: "Send to" })).toHaveValue("{{steps.trigger.body.email}}{{steps.lookup.row.name}}");
    await expression.getByRole("button", { name: "Show as pills" }).click();
    await expect(expression.locator("[data-slot=expression-pill]")).toHaveText(["email", "name"]);

    // Slider and number field stay equal and clamp.
    const slider = page.getByTestId("gallery-state-slider-default");
    const number = slider.getByRole("textbox", { name: "Retry delay, seconds" });
    await number.fill("500");
    await number.press("Tab");
    await expect(number).toHaveValue("120");
    await expect(slider.getByRole("slider")).toHaveAttribute("aria-valuenow", "120");
    await slider.getByRole("slider").focus();
    await page.keyboard.press("Home");
    await expect(number).toHaveValue("0");

    // Reduced motion: the loading spinner stops turning.
    const spinner = page.getByTestId("gallery-state-button-loading").locator("[data-slot=spinner]").first();
    expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).not.toBe("none");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
    await page.emulateMedia({ reducedMotion: "no-preference" });

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  // Story 7.5: the display components of src/ui, each in every state (component-specs 5, 8, 9, 10, 14, 15, 21, 22).
  test("shows every display component in every state, with the table's sorting, filters, pages and keyboard, and passes axe", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);

    for (const [component, states] of Object.entries(DISPLAY_STATES)) {
      for (const state of states) await expect(page.getByTestId(`gallery-display-${component}-${state}`), `${component} ${state}`).toBeVisible();
    }
    const cells = await page.locator("[data-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells.sort()).toEqual(
      Object.entries(DISPLAY_STATES)
        .flatMap(([c, ss]) => ss.map((s) => `gallery-display-${c}-${s}`))
        .sort(),
    );

    const box = (locator: Locator) => locator.evaluate((el) => el.getBoundingClientRect().height);

    // Tag: 20px, a dot with its halo and a word; a long word is one line with the full text in a tooltip.
    const okTag = page.getByTestId("gallery-display-tag-ok").locator("[data-slot=tag]");
    expect(await box(okTag)).toBe(20);
    await expect(okTag).toHaveText("On");
    expect(await okTag.locator("[data-slot=status-dot]").evaluate((el) => getComputedStyle(el).boxShadow)).toContain("0px 0px 0px 3px");
    const longTag = page.getByTestId("gallery-display-tag-long").locator("[data-slot=truncated-text]");
    expect(await longTag.evaluate((el) => ({ overflow: getComputedStyle(el).textOverflow, cut: el.scrollWidth > el.clientWidth }))).toEqual({
      overflow: "ellipsis",
      cut: true,
    });
    await longTag.hover();
    await expect(page.locator("[data-slot=tooltip]", { hasText: "Waiting for the owner to approve" })).toBeVisible();
    await page.mouse.move(0, 0);

    // Count badge: 18px platinum, tabular, hidden at zero unless asked, capped at 99+.
    await expect(page.getByTestId("gallery-display-count-badge-hidden").locator("[data-slot=count-badge]")).toHaveCount(0);
    await expect(page.getByTestId("gallery-display-count-badge-zero").locator("[data-slot=count-badge]")).toHaveText("0 waiting");
    const seven = page.getByTestId("gallery-display-count-badge-count").locator("[data-slot=count-badge]");
    await expect(seven).toHaveText("7 items to review");
    expect(await box(seven)).toBe(18);
    await expect(seven).toHaveCSS("font-variant-numeric", "tabular-nums");
    await expect(page.getByTestId("gallery-display-count-badge-capped").locator("[data-slot=count-badge]")).toHaveText("99+ items to review");

    // List rows: 36px compact and 56px two-line. Up and Down move the selection; it is one tab stop.
    const compactRows = page.getByTestId("gallery-display-list-row-compact").getByRole("option");
    expect(await box(compactRows.first())).toBe(36);
    expect(await box(page.getByTestId("gallery-display-list-row-two-line").getByRole("option").first())).toBe(56);
    await compactRows.first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(compactRows.nth(1)).toBeFocused();
    await expect(compactRows.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(compactRows.first()).toHaveAttribute("aria-selected", "false");
    await page.keyboard.press("End");
    await expect(compactRows.last()).toHaveAttribute("aria-selected", "true");
    // Keyboard focus on a row with cut-off text shows the full text.
    await page.getByTestId("gallery-display-list-row-long").getByRole("option").focus();
    await expect(page.locator("[data-slot=tooltip]", { hasText: "with a copy to finance" })).toBeVisible();
    await page.keyboard.press("Escape");
    // No rows: never an empty listbox, but the empty state, skeleton rows at row height, or a sentence and Retry.
    const listEmpty = page.getByTestId("gallery-display-list-row-empty");
    await expect(listEmpty.getByRole("listbox")).toHaveCount(0);
    await expect(listEmpty.getByRole("button", { name: "Connect an agent" })).toBeVisible();
    expect(await box(page.getByTestId("gallery-display-list-row-loading").locator("[data-slot=skeleton]").first())).toBe(56);
    await expect(page.getByTestId("gallery-display-list-row-loading-slow").locator("[data-slot=loading-slow]")).toBeVisible();
    await expect(page.getByTestId("gallery-display-list-row-error").getByRole("button", { name: "Try again" })).toBeVisible();

    // Card: the whole card is one button named by its title; its explicit action is a separate button above it.
    const card = page.getByTestId("gallery-display-card-action");
    await expect(card.getByRole("button", { name: "Invoice to email" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Use template" })).toBeVisible();

    // Page header: the title is Inter Display; the tabs move with the arrow keys.
    const header = page.getByTestId("gallery-display-page-header-tabs");
    await expect(header.getByRole("heading", { level: 1, name: "invoices" })).toHaveCSS("font-variation-settings", '"opsz" 32');
    const records = header.getByRole("tab", { name: /Records/ });
    await expect(records).toHaveAttribute("aria-selected", "true");
    await records.focus();
    await page.keyboard.press("ArrowRight");
    await expect(header.getByRole("tab", { name: /Fields/ })).toHaveAttribute("aria-selected", "true");

    // Table: 25 rows a page at 36px, ids in mono, numbers right-aligned.
    const table = page.getByTestId("gallery-display-table-default");
    const rows = table.locator("[data-slot=table-row]");
    await expect(rows).toHaveCount(25);
    expect(await box(rows.first())).toBe(36);
    await expect(table.getByText("1–25 of 60")).toBeVisible();
    await expect(rows.first().locator("td").first()).toHaveText("inv_0001");
    const geist = await computedFor(page, { "font-family": themeVar("font-code") }, ["font-family"]);
    expect(
      await rows
        .first()
        .locator("td")
        .first()
        .locator("span")
        .first()
        .evaluate((el) => getComputedStyle(el).fontFamily),
    ).toBe(geist["font-family"]);
    await expect(rows.first().locator("td").nth(3)).toHaveCSS("text-align", "right");
    // The column type follows the header name, in mono.
    expect(
      await table
        .getByRole("columnheader", { name: "Amount" })
        .getByText("number", { exact: false })
        .evaluate((el) => getComputedStyle(el).fontFamily),
    ).toBe(geist["font-family"]);

    // Pages: Next and Previous; on the first page Previous is disabled with its reason.
    const previous = table.getByRole("button", { name: "Previous page" });
    const next = table.getByRole("button", { name: "Next page" });
    await expect(previous).toHaveAttribute("aria-disabled", "true");
    await expect(previous).toHaveAccessibleDescription("This is the first page.");
    await next.click();
    await expect(table.getByText("26–50 of 60")).toBeVisible();
    await expect(rows.first().locator("td").first()).toHaveText("inv_0026");
    await next.click();
    await expect(rows).toHaveCount(10);
    await expect(next).toHaveAttribute("aria-disabled", "true");
    await previous.click();
    await previous.click();
    await expect(table.getByText("1–25 of 60")).toBeVisible();

    // Sorting: the header button cycles ascending, descending and back; aria-sort says which.
    const amountHeader = table.getByRole("columnheader", { name: "Amount" });
    const amounts = async () =>
      (await rows.evaluateAll((trs) => trs.map((tr) => tr.querySelectorAll("td")[3]?.textContent ?? ""))).map((t) => Number(t.replace(/[^0-9.]/g, "")));
    await amountHeader.getByRole("button").click();
    await expect(amountHeader).toHaveAttribute("aria-sort", "ascending");
    const ascending = await amounts();
    expect(ascending).toEqual([...ascending].sort((a, b) => a - b));
    await amountHeader.getByRole("button").click();
    await expect(amountHeader).toHaveAttribute("aria-sort", "descending");
    const descending = await amounts();
    expect(descending).toEqual([...descending].sort((a, b) => b - a));
    await amountHeader.getByRole("button").click();
    await expect(amountHeader).toHaveAttribute("aria-sort", "none");

    // Filtering: a text filter on the columns that allow it, and none on the others.
    const customerFilter = table.getByRole("textbox", { name: "Filter Customer" });
    await customerFilter.fill("cobalt");
    await expect(table.getByText("10 of 60 rows")).toBeVisible();
    for (const text of await rows.locator("td:nth-child(2)").allTextContents()) expect(text).toBe("Cobalt Labs");
    await customerFilter.fill("no such customer");
    await expect(table.getByText("No rows match these filters.")).toBeVisible();
    await table.getByRole("button", { name: "Clear filters" }).click();
    await expect(rows).toHaveCount(25);
    await expect(table.getByRole("textbox", { name: "Filter Amount" })).toHaveCount(0);

    // A long cell stays on one line in a 36px row.
    const longCell = rows.nth(3).locator("td").nth(1).locator("[data-slot=truncated-text]");
    expect(await longCell.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await box(rows.nth(3))).toBe(36);

    // Keyboard: the rows are one tab stop; Up, Down, Home and End move; Enter opens. A click opens too.
    await rows.first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(1)).toBeFocused();
    await expect(rows.nth(1)).toHaveAttribute("tabindex", "0");
    await expect(rows.first()).toHaveAttribute("tabindex", "-1");
    await page.keyboard.press("End");
    await expect(rows.last()).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("gallery-table-opened")).toHaveText("Opened inv_0001");
    await rows.nth(2).locator("td").nth(2).click();
    await expect(page.getByTestId("gallery-table-opened")).toHaveText("Opened inv_0003");

    // The row menu opens without opening the row.
    await table.getByRole("button", { name: "More actions for invoice inv_0005" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByTestId("gallery-table-opened")).toHaveText("Opened inv_0003");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // The header is sticky: scrolled past, it stays at the top of the window.
    await rows.nth(20).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, 200));
    const tableTop = await table.locator("table").evaluate((el) => el.getBoundingClientRect().top);
    const thTop = await table.getByRole("columnheader", { name: "Invoice" }).evaluate((el) => el.getBoundingClientRect().top);
    expect(tableTop).toBeLessThan(0);
    expect(Math.abs(thTop)).toBeLessThan(1);
    await page.evaluate(() => window.scrollTo(0, 0));

    // Table states: skeleton rows at row height (busy), a plain message after 10s, the teaching empty state, an error with
    // Retry and Details, and read-only with a lock and the reason, its editing actions disabled with that reason.
    const loading = page.getByTestId("gallery-display-table-loading");
    await expect(loading.locator("table")).toHaveAttribute("aria-busy", "true");
    await expect(loading.locator("[data-slot=table-skeleton-row]")).toHaveCount(5);
    expect(await box(loading.locator("[data-slot=table-skeleton-row]").first())).toBe(36);
    // No plain message before 10s: on a fixed clock, in the test after this one (story 8.13).
    await expect(page.getByTestId("gallery-display-table-loading-slow").locator("[data-slot=loading-slow]")).toBeVisible();
    const empty = page.getByTestId("gallery-display-table-empty");
    await expect(empty.getByText("Invoices are the records your billing workflow writes.")).toBeVisible();
    await expect(empty.getByRole("button", { name: "Add invoice" })).toHaveAttribute("data-variant", "primary");
    await expect(empty.getByRole("link", { name: /Learn how/ })).toHaveAttribute("target", "_blank");
    const tableError = page.getByTestId("gallery-display-table-error");
    await expect(tableError.getByText("The invoices didn't load because the project is offline.")).toBeVisible();
    await expect(tableError.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(tableError.getByText("PROJECT_OFFLINE")).toBeHidden();
    await tableError.getByText("Details").click();
    await expect(tableError.getByText("PROJECT_OFFLINE")).toBeVisible();
    const readOnly = page.getByTestId("gallery-display-table-read-only");
    const reason = "Production is read-only. Switch to preview to edit.";
    await expect(readOnly.locator("[data-slot=table-read-only]")).toContainText(reason);
    const addInvoice = readOnly.getByRole("button", { name: "Add invoice" });
    await expect(addInvoice).toHaveAttribute("aria-disabled", "true");
    await expect(addInvoice).toHaveAccessibleDescription(reason);
    await expect(readOnly.getByRole("button", { name: "Export CSV" })).not.toHaveAttribute("aria-disabled", "true");
    await readOnly.getByRole("button", { name: "More actions for invoice inv_0001" }).click();
    const deleteItem = page.getByRole("menuitem", { name: "Delete invoice", exact: true });
    await expect(deleteItem).toHaveAttribute("aria-disabled", "true");
    await expect(deleteItem).toHaveAccessibleDescription(reason);
    await page.keyboard.press("Escape");

    // Skeleton: a plain message once loading is slow (and not before: on a fixed clock, in the test after this one).
    await expect(page.getByTestId("gallery-display-skeleton-slow").getByText("This is taking longer than usual.", { exact: false })).toBeVisible();

    // Progress steps: tabular elapsed time; a failed step says what, why, and offers a fix; success shows the URL and a
    // request to copy.
    const running = page.getByTestId("gallery-display-progress-steps-running");
    await expect(running.locator("[data-slot=elapsed]").last()).toHaveText("Elapsed 0:07");
    await expect(running.locator('li[aria-current="step"]')).toContainText("Deploy to preview");
    const failed = page.getByTestId("gallery-display-progress-steps-failed");
    await expect(failed.locator("[data-slot=progress-failure]")).toContainText("The API token can't edit Workers on this account.");
    await expect(failed.getByRole("button", { name: "Update the API token" })).toBeVisible();
    const done = page.getByTestId("gallery-display-progress-steps-done");
    await expect(done.getByRole("link", { name: /invoice-app\.example\.workers\.dev/ })).toBeVisible();
    await expect(done.locator("[data-slot=sample-request]")).toContainText("curl -X POST");
    await expect(done.getByRole("button", { name: "Copy request" })).toBeVisible();

    // Fix-it: Fix jumps to the field, focuses it and highlights it for 2s.
    const fixCell = page.getByTestId("gallery-display-fix-it-default");
    const recipient = fixCell.getByRole("textbox", { name: "Recipient" });
    await fixCell.getByRole("button", { name: "Fix" }).click();
    await expect(recipient).toBeFocused();
    await expect(recipient).toHaveAttribute("data-fix-highlight", "");
    expect(await recipient.evaluate((el) => getComputedStyle(el).boxShadow)).toContain("0px 0px 0px 2px");
    await expect(recipient).not.toHaveAttribute("data-fix-highlight", "", { timeout: 4_000 });

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  // Story 8.13: the 10s plain message of a loading table and a loading skeleton, on the test's own clock. On a loaded
  // machine the test above can reach them after 10s, when the message is rightly there; here time moves only when the
  // test moves it.
  test("a loading table and skeleton add their plain message once loading has lasted 10s, not before", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    const table = page.getByTestId("gallery-display-table-loading");
    await expect(table.locator("table")).toHaveAttribute("aria-busy", "true");
    await expect(table.locator("[data-slot=table-skeleton-row]")).toHaveCount(5);
    const skeleton = page.getByTestId("gallery-display-skeleton-loading");
    await expect(skeleton.locator("[data-slot=skeleton]")).toHaveCount(2);
    const slow = [table.locator("[data-slot=loading-slow]"), skeleton.locator("[data-slot=loading-slow]")];
    for (const message of slow) await expect(message).toHaveCount(0);
    await page.clock.runFor(9_999);
    for (const message of slow) await expect(message).toHaveCount(0);
    await page.clock.runFor(1);
    for (const message of slow) await expect(message).toHaveText("This is taking longer than usual. It will show here as soon as it loads.");
  });

  // Story 9.1: the step card and the canvas bar, each in every state.
  test("shows the step card and canvas bar in every state, the selected card lit, and passes axe and the tells check", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery-canvas")).toBeVisible();
    const cells = await page.locator("[data-canvas-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    const states = (component: string, list: string[]) => list.map((state) => `gallery-canvas-${component}-${state}`);
    expect(cells).toEqual([
      ...states("step-card", [
        "default",
        "selected",
        "trigger",
        "branches",
        "succeeded",
        "running",
        "failed",
        "issue",
        // Story 9.7: what a test run did with the step.
        "not-sent",
        "sent-for-real",
        "not-run",
        "skipped",
        "review-added",
        "review-changed",
        "review-removed",
        "pinned",
        "multi-selected",
        "long",
        "rename",
        "add-step",
      ]),
      ...states("canvas-bar", ["saved", "saving", "offline", "read-only"]),
      // Story 9.10: the zoom cluster and 'Connect to…'.
      ...states("zoom-cluster", ["default", "closest"]),
      ...states("connect-dialog", ["open"]),
    ]);

    const selected = page.getByTestId("gallery-canvas-step-card-selected").locator("[aria-roledescription=step]");
    await expect(selected).toHaveAttribute("data-selected", "true");
    const lit = await selected.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(lit).toContain("rgb(211, 215, 220)");
    await expect(selected.locator("[data-slot=light-pool]")).toHaveCount(1);
    const plain = page.getByTestId("gallery-canvas-step-card-default").locator("[aria-roledescription=step]");
    expect(await plain.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe(lit);

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).include("[data-testid=gallery-canvas]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
    ).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-canvas]")).toEqual([]);

    // Story 9.6: the '+' opens the step picker: search, groups, an off brick's mark and reason, the key hints.
    await page.getByTestId("step-add-gallery-add-step-true").click();
    const picker = page.getByTestId("gallery-step-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(picker.getByTestId("gallery-step-picker-off")).toContainText("Feature flags is off");
    const pickerAxe = await new AxeBuilder({ page })
      .include("[data-testid=gallery-step-picker]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(pickerAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-step-picker]")).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId("step-add-gallery-add-step-true")).toBeFocused();

    // Story 9.10: 'Connect to…' opens on the first step that can take the wire; the arrows move; it passes axe and tells.
    await page.getByTestId("gallery-connect-open").click();
    const connect = page.getByRole("dialog", { name: "Connect If balance is low to…" });
    await expect(connect).toBeVisible();
    await expect(connect.getByTestId("connect-to-option-gallery-wait-in")).toBeFocused();
    await expect(connect.getByTestId("connect-to-option-gallery-send-in")).toBeDisabled();
    await page.keyboard.press("ArrowDown");
    await expect(connect.getByTestId("connect-to-option-gallery-credits-in")).toBeFocused();
    const connectAxe = await new AxeBuilder({ page }).include("[data-slot=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(connectAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-slot=dialog]")).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(connect).toHaveCount(0);
  });

  // Story 10.1: the brick card and the filter chip, each in every state.
  test("shows the brick card and filter chip in every state, the selected card lit, and passes axe and the tells check", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery-bricks")).toBeVisible();
    const cells = await page.locator("[data-bricks-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    const states = (component: string, list: string[]) => list.map((state) => `gallery-bricks-${component}-${state}`);
    expect(cells).toEqual([
      ...states("brick-card", [
        "on",
        "needs-setup",
        "off",
        "selected",
        "experimental",
        "busy",
        "review-added",
        "review-removed",
        "author",
        "app",
        "imported",
        "long",
      ]),
      ...states("filter-chip", ["group"]),
      ...states("chip-list", ["adds"]),
    ]);

    const selected = page.getByTestId("gallery-bricks-brick-card-selected").locator("[data-slot=brick-card]");
    await expect(selected).toHaveAttribute("data-selected", "true");
    const lit = await selected.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(lit).toContain("rgb(211, 215, 220)");
    await expect(page.getByTestId("gallery-bricks-brick-card-needs-setup")).toContainText("Needs setup");
    const chip = page.getByTestId("gallery-bricks-filter-chip-group").getByRole("button", { name: "Money" });
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).include("[data-testid=gallery-bricks]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
    ).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-bricks]")).toEqual([]);
  });

  // Story 11.1: the environment card, in every state.
  test("shows the environment card in every state, the selected card lit, and passes axe and the tells check", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery-deploys")).toBeVisible();
    const cells = await page.locator("[data-deploys-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells).toEqual([
      ...["healthy", "degraded", "failing", "not-deployed", "sandbox", "busy"].map((state) => `gallery-deploys-environment-card-${state}`),
      "gallery-deploys-check-list-mixed",
      "gallery-deploys-plan-counts-default",
    ]);

    const selected = page.getByTestId("gallery-deploys-environment-card-healthy").locator("[data-slot=environment-card]");
    await expect(selected).toHaveAttribute("data-selected", "true");
    const lit = await selected.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(lit).toContain("rgb(211, 215, 220)");
    await expect(page.getByTestId("gallery-deploys-environment-card-degraded")).toContainText("Degraded");
    await expect(page.getByTestId("gallery-deploys-environment-card-not-deployed")).toContainText("Not deployed");

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).include("[data-testid=gallery-deploys]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
    ).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-deploys]")).toEqual([]);
  });

  // Story 11.6: the health card in every state, and the tab bar under content. Story 11.8: the log list.
  test("shows the health card in every state and the tab bar, and passes axe and the tells check", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery-monitor")).toBeVisible();
    const cells = await page.locator("[data-monitor-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells).toEqual([
      ...["plain", "ok", "warn", "danger", "quiet", "loading"].map((state) => `gallery-monitor-health-card-${state}`),
      "gallery-monitor-tab-bar-default",
      ...["lines", "loading", "empty", "error"].map((state) => `gallery-monitor-log-list-${state}`),
    ]);
    // The log list: Details opens a line's fields and stack.
    const lines = page.getByTestId("gallery-monitor-log-list-lines");
    await lines.getByTestId("log-expand-button-gallery_err").click();
    await expect(lines.getByTestId("log-details-gallery_err")).toContainText("[REDACTED]");
    await expect(page.getByTestId("gallery-monitor-health-card-danger")).toContainText("Failing");
    const tabs = page.getByTestId("gallery-monitor-tab-bar-default");
    await tabs.getByRole("tab", { name: "Logs" }).click();
    await expect(tabs.getByRole("tabpanel")).toContainText("The Logs tab's content.");

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).include("[data-testid=gallery-monitor]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
    ).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-monitor]")).toEqual([]);
  });

  // Story 11.13: the agent card, active with its scope switches and revoked.
  test("shows the agent card active and revoked, and passes axe and the tells check", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery-agents")).toBeVisible();
    const cells = await page.locator("[data-agents-gallery-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells).toEqual(["gallery-agents-agent-card-active", "gallery-agents-agent-card-revoked"]);
    const active = page.getByTestId("gallery-agents-agent-card-active");
    await expect(active.getByRole("switch", { name: "Deploy" })).toBeChecked();
    await active.getByRole("switch", { name: "Deploy" }).click();
    await expect(active.getByRole("switch", { name: "Deploy" })).not.toBeChecked();
    await expect(page.getByTestId("gallery-agents-agent-card-revoked")).toContainText("Revoked");
    await expect(page.getByTestId("gallery-agents-agent-card-revoked").getByRole("switch")).toHaveCount(0);

    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page }).include("[data-testid=gallery-agents]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
    ).toEqual([]);
    expect(await measureTells(page, "[data-testid=gallery-agents]")).toEqual([]);
  });

  // The JetBrains Mono stack is pinned by test/legacy-colour-aliases.node.test.ts.
  test("legacy text keeps its Inter stack, and the legacy page stays same-origin", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.goto("/");
    await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
    const legacy = await computedFor(page, { "font-family": "Inter, system-ui, -apple-system, sans-serif" }, ["font-family"]);
    expect(await page.locator("body").evaluate((el) => window.getComputedStyle(el).fontFamily)).toBe(legacy["font-family"]);
    const origin = new URL(page.url()).origin;
    expect(requests.filter((url) => !url.startsWith("data:") && new URL(url).origin !== origin)).toEqual([]);
  });
});
