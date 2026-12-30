// Story 7.6: the overlays in /_gallery. Each layer that takes focus (inspector, sheet, dialog, command palette) moves
// focus inside, keeps Tab inside, closes on Esc and gives focus back; axe passes with each one open, and the tells stay
// at zero with them open. The inspector keeps its width across a reload, clamped to 320-560px. Toasts and Inbox pop-ups
// never take focus: they are announced, and acted on by pointer or Tab.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Locator, Page } from "@playwright/test";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

// Every state the gallery shows for each overlay of story 7.6 (component-specs 11, 12, 13, 16, 19).
const OVERLAY_STATES: Record<string, string[]> = {
  inspector: ["default"],
  sheet: ["default"],
  dialog: ["confirm", "destructive", "data-loss"],
  toast: ["undo", "action", "plain", "error"],
  inbox: ["one", "queued", "ask", "below-preview", "reviewed"],
  palette: ["default"],
  diff: ["selectable", "read-only", "disabled"],
  "action-bar": ["default", "disabled"],
};

const WIDTH_KEY = "tangebricks.studio.inspector-width.gallery";

async function openGallery(page: Page) {
  await page.goto("/_gallery");
  await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
}

const cell = (page: Page, component: string, state: string) => page.getByTestId(`gallery-overlays-${component}-${state}`);

async function focusInside(layer: Locator): Promise<boolean> {
  return layer.evaluate((el) => el.contains(document.activeElement));
}

/**
 * Tab and Shift+Tab around the layer more times than it has stops: focus never leaves it. Base UI wraps through a focus
 * guard on the next frame, so each press settles before the check.
 */
async function expectTrapped(page: Page, layer: Locator, presses = 8) {
  await expect.poll(() => focusInside(layer)).toBe(true);
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < presses; i++) {
      await page.keyboard.press(key);
      await expect.poll(() => focusInside(layer), { message: `${key} ${i + 1}`, timeout: 1_000 }).toBe(true);
    }
  }
}

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page, what: string) {
  const findings = await measureTells(page);
  expect(countTells(findings), `${what}: ${findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")}`).toEqual({});
}

const inspectorWidth = (page: Page) => page.locator("[data-slot=inspector]").evaluate((el) => Math.round(el.getBoundingClientRect().width));

test.describe("overlays", () => {
  test("every overlay state shows, and the sheet, dialogs and palette trap focus, close on Esc, give focus back and pass axe", async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await openGallery(page);

    for (const [component, states] of Object.entries(OVERLAY_STATES)) {
      for (const state of states) await expect(cell(page, component, state), `${component} ${state}`).toBeVisible();
    }
    const cells = await page.locator("[data-gallery-overlay-cell]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(cells.sort()).toEqual(
      Object.entries(OVERLAY_STATES)
        .flatMap(([c, ss]) => ss.map((s) => `gallery-overlays-${c}-${s}`))
        .sort(),
    );

    // Sheet: e4 from the right, 640px; trapped; an inline confirm takes focus, and Esc closes it before the sheet.
    const sheetTrigger = page.getByRole("button", { name: "Review the deploy plan" });
    await sheetTrigger.click();
    const sheet = page.getByRole("dialog", { name: "Deploy to production" });
    await expect(sheet).toBeVisible();
    // Once it has slid in: 640px wide, against the right edge, full height.
    await expect
      .poll(async () => sheet.boundingBox().then((b) => b && [Math.round(b.width), Math.round(b.x + b.width), Math.round(b.height)]))
      .toEqual([640, 1440, 900]);
    await expect(page.locator("[data-slot=scrim]")).toHaveCSS("backdrop-filter", "blur(2px)");
    await expectTrapped(page, sheet);
    await expectAxeClean(page);
    const removeBrick = sheet.getByRole("button", { name: "Remove a brick" });
    await removeBrick.click();
    const step = sheet.getByRole("group", { name: "Remove the refunds brick from this deploy?" });
    await expect(step).toContainText("Its 3 changes stay in preview");
    await expect.poll(() => focusInside(step)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(step).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(removeBrick).toBeFocused();
    await expectNoTells(page, "sheet open");
    // The tells check moved focus around; put it back in the sheet before Esc.
    await removeBrick.focus();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(sheetTrigger).toBeFocused();

    // Dialogs: centred, at most 480px; trapped; Esc closes; focus returns.
    for (const [state, trigger, title] of [
      ["confirm", "Turn off live sync", "Turn off live sync?"],
      ["destructive", "Delete step", "Delete the step Send the receipt?"],
      ["data-loss", "Delete table", "Delete the invoices table?"],
    ] as const) {
      const opener = cell(page, "dialog", state).getByRole("button", { name: trigger });
      await opener.click();
      const dialog = page.getByRole("dialog", { name: title });
      await expect(dialog).toBeVisible();
      expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(480);
      await expectTrapped(page, dialog, 5);
      if (state !== "data-loss") await expectAxeClean(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    }

    // Data loss: the confirm stays disabled, with the reason as text, until the name is typed.
    await cell(page, "dialog", "data-loss").getByRole("button", { name: "Delete table" }).click();
    const dataLoss = page.getByRole("dialog", { name: "Delete the invoices table?" });
    const typed = dataLoss.getByRole("textbox", { name: "Type invoices to confirm" });
    await expect(typed).toBeFocused();
    const confirm = dataLoss.getByRole("button", { name: "Delete table" });
    await typed.fill("invoice");
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await expect(confirm).toHaveAccessibleDescription("That doesn't match. Type invoices exactly to confirm.");
    await expect(dataLoss.getByText("That doesn't match. Type invoices exactly to confirm.")).toBeVisible();
    await expectAxeClean(page);
    await expectNoTells(page, "data-loss dialog open");
    await typed.fill("invoices");
    await expect(confirm).not.toHaveAttribute("aria-disabled", "true");
    await confirm.click();
    await expect(dataLoss).toHaveCount(0);
    await expect(cell(page, "dialog", "data-loss").getByRole("status")).toHaveText("Table deleted");

    // Command palette: Ctrl+K, recent when empty, grouped results with shortcuts, arrows and Enter, Esc.
    const search = cell(page, "palette", "default").getByRole("button", { name: "Search" });
    await search.focus();
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const combobox = palette.getByRole("combobox");
    await expect(combobox).toBeFocused();
    const listbox = palette.getByRole("listbox");
    await expect(combobox).toHaveAttribute("aria-controls", (await listbox.getAttribute("id"))!);
    await expect(listbox.getByRole("group", { name: "Recent" })).toBeVisible();
    await expectTrapped(page, palette, 3);
    await expectAxeClean(page);
    await page.keyboard.type("in");
    await expect(listbox.getByRole("group", { name: "Recent" })).toHaveCount(0);
    await expect(listbox.getByRole("group", { name: "Pages" })).toBeVisible();
    await expect(listbox.getByRole("group", { name: "Tables" })).toBeVisible();
    await expect(listbox.getByRole("option", { name: /Inbox/ })).toContainText("G then I");
    await page.keyboard.press("ArrowDown");
    const active = await combobox.getAttribute("aria-activedescendant");
    const chosen = (await page.locator(`[id="${active}"]`).locator("span").first().textContent())!;
    await page.keyboard.press("Enter");
    await expect(palette).toHaveCount(0);
    await expect(cell(page, "palette", "default").getByRole("status")).toHaveText(`Opened ${chosen}`);
    await expect(search).toBeFocused();
    await page.keyboard.press("Control+k");
    await expect(combobox).toBeFocused();
    await expectNoTells(page, "palette open");
    await combobox.focus();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(search).toBeFocused();

    expect(errors).toEqual([]);
  });

  test("the inspector traps focus, asks before discarding edits, returns focus to the step, and passes axe", async ({ page }) => {
    await openGallery(page);
    await page.evaluate((key) => localStorage.removeItem(key), WIDTH_KEY);
    await page.reload();
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });

    const stage = page.getByTestId("gallery-inspector-stage");
    const parse = stage.getByRole("button", { name: "Parse the invoice" });
    await parse.click();
    const inspector = page.getByRole("complementary", { name: "Parse the invoice" });
    await expect(inspector).toBeFocused();
    await expect(inspector).toContainText("Step");
    await expect(inspector).toContainText("Last run ok");
    await expectTrapped(page, inspector);
    await expectAxeClean(page);
    await expectNoTells(page, "inspector open");
    // The tells check moved focus around; Esc acts while focus is in the inspector.
    await inspector.focus();
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
    await expect(parse).toBeFocused();

    // Two edits: the footer counts them, and Esc asks first. Keep editing keeps them.
    await parse.click();
    await inspector.getByRole("textbox", { name: "Model" }).fill("Workers AI, small");
    await inspector.getByRole("textbox", { name: "Output table" }).fill("parsed_invoices");
    await expect(inspector.getByRole("status")).toHaveText("2 unsaved fields");
    await expectAxeClean(page);
    await page.keyboard.press("Escape");
    const ask = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(ask).toContainText("2 unsaved fields on Parse the invoice will be lost.");
    await ask.getByRole("button", { name: "Keep editing" }).click();
    await expect(ask).toHaveCount(0);
    await expect(inspector.getByRole("textbox", { name: "Model" })).toHaveValue("Workers AI, small");
    await inspector.getByRole("button", { name: "Close the inspector" }).click();
    await page.getByRole("dialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard changes" }).click();
    await expect(inspector).toHaveCount(0);
    await expect(parse).toBeFocused();

    // A blocked save says why, as text beside the button.
    await stage.getByRole("button", { name: "Send the receipt" }).click();
    const receipt = page.getByRole("complementary", { name: "Send the receipt" });
    await receipt.getByRole("textbox", { name: "Subject" }).fill("Your invoice receipt");
    const save = receipt.getByRole("button", { name: "Save" });
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await expect(save).toHaveAccessibleDescription("Add a recipient to save");
    await expect(receipt.getByText("Add a recipient to save")).toBeVisible();
    await expectNoTells(page, "inspector with a blocked save");
  });

  test("the inspector keeps its width after a reload, clamped to 320-560px", async ({ page }) => {
    await openGallery(page);
    await page.evaluate((key) => localStorage.removeItem(key), WIDTH_KEY);
    await page.reload();
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    const stage = page.getByTestId("gallery-inspector-stage");
    const open = async () => {
      await stage.getByRole("button", { name: "Webhook received" }).click();
      await expect(page.locator("[data-slot=inspector]")).toBeVisible();
    };
    await open();
    expect(await inspectorWidth(page)).toBe(384);

    // Drag the handle 116px to the left: 500px.
    const handle = page.getByRole("separator", { name: "Resize the inspector" });
    const h = (await handle.boundingBox())!;
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + h.width / 2 - 58, h.y + h.height / 2, { steps: 5 });
    await page.mouse.move(h.x + h.width / 2 - 116, h.y + h.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => inspectorWidth(page)).toBe(500);
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), WIDTH_KEY)).toBe("500");

    // Closing and selecting another step keeps the resized width.
    await page.locator("[data-slot=inspector]").focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=inspector]")).toHaveCount(0);
    await stage.getByRole("button", { name: "Parse the invoice" }).click();
    await expect(page.locator("[data-slot=inspector]")).toBeVisible();
    expect(await inspectorWidth(page)).toBe(500);

    await page.reload();
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await open();
    expect(await inspectorWidth(page)).toBe(500);

    // Dragging past the maximum stops at 560px.
    const h2 = (await handle.boundingBox())!;
    await page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2);
    await page.mouse.down();
    await page.mouse.move(h2.x - 300, h2.y + h2.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => inspectorWidth(page)).toBe(560);

    // A stored value out of range is clamped; an unreadable one gives the default.
    for (const [stored, width] of [
      ["9000", 560],
      ["120", 320],
      ["wide", 384],
    ] as const) {
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [WIDTH_KEY, stored] as const);
      await page.reload();
      await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
      await open();
      expect(await inspectorWidth(page), stored).toBe(width);
    }
    await page.evaluate((key) => localStorage.removeItem(key), WIDTH_KEY);
  });

  test("toasts and Inbox pop-ups never take focus: Undo calls back, at most 3 cards show, and each stays until acted on", async ({ page }) => {
    await openGallery(page);

    const deleteStep = cell(page, "toast", "undo").getByRole("button", { name: "Delete a step" });
    await deleteStep.click();
    const toasts = page.getByRole("region", { name: /Notifications/ });
    const deleted = toasts.locator("[data-slot=toast]", { hasText: "Step deleted" });
    await expect(deleted).toBeVisible();
    await expect(deleteStep).toBeFocused();
    // Enter starts from 6px below (not Sonner's full-height slide); under reduced motion it only fades.
    const enterStart = () =>
      page
        .locator("[data-sonner-toast]")
        .first()
        .evaluate((el) => {
          const li = el as HTMLElement;
          li.style.setProperty("transition", "none", "important");
          li.setAttribute("data-mounted", "false");
          const { transform, translate } = getComputedStyle(li);
          li.setAttribute("data-mounted", "true");
          li.style.removeProperty("transition");
          return [transform, translate];
        });
    expect(await enterStart()).toEqual(["none", "0px 6px"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await enterStart()).toEqual(["none", "none"]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const card = (await deleted.boundingBox())!;
    expect(card.x + card.width).toBeGreaterThan(1440 - 40);
    expect(card.y + card.height).toBeGreaterThan(900 - 40);
    await deleted.getByRole("button", { name: "Undo" }).click();
    await expect(deleted).toHaveCount(0);
    await expect(toasts.locator("[data-slot=toast]", { hasText: "Step restored" })).toBeVisible();

    const four = cell(page, "inbox", "queued").getByRole("button", { name: "Simulate 4 agent changes" });
    await four.click();
    const stack = page.getByRole("region", { name: "Agent activity" });
    const cards = stack.locator("[data-slot=inbox-popup]");
    await expect(cards).toHaveCount(3);
    await expect(four).toBeFocused();
    await expect(stack).toContainText("1 more waiting in Inbox");
    const top = (await cards.first().boundingBox())!;
    expect(top.x + top.width).toBeGreaterThan(1440 - 40);
    // Story 8.6 review: under the 52px top bar (12px below it), never over its controls.
    await expect.poll(async () => (await cards.first().boundingBox())!.y).toBe(64);
    await expect(cards.first()).toContainText("Added a step to parse-invoice");
    await expectNoTells(page, "toast and Inbox pop-ups open");
    await expectAxeClean(page);

    // They stay past a toast's 5s, until acted on.
    await page.waitForTimeout(5_500);
    await expect(cards).toHaveCount(3);
    await cards
      .first()
      .getByRole("button", { name: /^Review/ })
      .click();
    await expect(cell(page, "inbox", "reviewed").getByRole("status")).toHaveText("Added a step to parse-invoice");
    await expect(cards).toHaveCount(3);
    await expect(stack).not.toContainText("more waiting");
    for (let i = 0; i < 3; i++)
      await cards
        .first()
        .getByRole("button", { name: /^Dismiss/ })
        .click();
    await expect(cards).toHaveCount(0);

    // Story 8.6: the first arrival can carry an ask (turning on browser notifications) as the stack's last card.
    await cell(page, "inbox", "ask").getByRole("button", { name: "Simulate the first agent change" }).click();
    const ask = stack.locator("[data-slot=inbox-popup-ask]");
    await expect(cards).toHaveCount(1);
    await expect(ask).toContainText("Get a browser notification when an agent needs you and this tab is in the background.");
    await expectNoTells(page, "Inbox pop-up with the notification ask");
    await expectAxeClean(page);
    await ask.getByRole("button", { name: "Not now" }).click();
    await expect(ask).toHaveCount(0);
    await expect(cell(page, "inbox", "ask").getByRole("status")).toHaveText("Not now.");
    // Under the preview strip while one shows: 12px under its measured bottom edge (story 8.13), here the 52px top bar and
    // a one-line strip of 37px.
    await cell(page, "inbox", "below-preview").getByRole("button", { name: "Place under the preview strip" }).click();
    const strip = page.getByTestId("proposal-preview-strip");
    const stripBottom = async () => {
      const box = (await strip.boundingBox())!;
      return box.y + box.height;
    };
    const gapUnderStrip = async () => Math.round((await cards.first().boundingBox())!.y - (await stripBottom()));
    expect(await stripBottom()).toBe(89);
    await expect.poll(async () => (await cards.first().boundingBox())!.y).toBe(101);
    // A narrow window wraps the strip onto more lines: the stack moves down with it and never covers it.
    await page.setViewportSize({ width: 560, height: 900 });
    await expect.poll(stripBottom).toBeGreaterThan(89);
    await expect.poll(gapUnderStrip).toBe(12);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(gapUnderStrip).toBe(12);
    await expect.poll(async () => (await cards.first().boundingBox())!.y).toBe(101);
    await cell(page, "inbox", "below-preview").getByRole("button", { name: "Place under the top bar" }).click();
    await expect.poll(async () => (await cards.first().boundingBox())!.y).toBe(64);
    await cards
      .first()
      .getByRole("button", { name: /^Dismiss/ })
      .click();
    await expect(cards).toHaveCount(0);
  });

  test("diff rows group by object, select all, and expand a long value into a diff code block", async ({ page }) => {
    await openGallery(page);
    const selectable = cell(page, "diff", "selectable");
    const table = selectable.getByRole("region", { name: "Data table invoices" });
    await expect(table).toContainText("1 of 3 changes");
    const all = table.getByRole("checkbox", { name: "Select all 3 changes in Data table invoices" });
    await expect(all).toHaveAttribute("aria-checked", "mixed");
    await all.click();
    await expect(table).toContainText("3 of 3 changes");
    await expect(table.locator("[data-slot=change-marker]").first()).toHaveText("+Added");

    const show = table.getByRole("button", { name: "Show diff" });
    await show.click();
    const block = table.getByRole("region", { name: "Setting schema, before and after" });
    await expect(block).toBeVisible();
    await expect(block.locator('[data-line="added"]')).toHaveCount(3);
    await expect(block.locator('[data-line="removed"]')).toHaveCount(2);
    await block.focus();
    await expect(block).toBeFocused();
    await expectAxeClean(page);
  });

  test("story 8.4: disabled diff rows say why once; the action bar's status line is the disabled actions' reason", async ({ page }) => {
    await openGallery(page);
    const disabled = cell(page, "diff", "disabled");
    const reason = disabled.locator("[data-slot=diff-list-reason]");
    await expect(reason).toHaveText("Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.");
    const boxes = disabled.getByRole("checkbox");
    for (const box of await boxes.all()) {
      await expect(box).toHaveAttribute("data-disabled", "");
      await expect(box).toHaveAttribute("aria-describedby", (await reason.getAttribute("id"))!);
    }
    const bar = cell(page, "action-bar", "disabled").locator("[data-slot=action-bar]");
    const status = bar.locator("[data-slot=action-bar-status]");
    const primary = bar.locator("button[data-variant=primary]");
    await expect(primary).toHaveAttribute("aria-disabled", "true");
    expect((await primary.getAttribute("aria-describedby"))?.split(" ")).toContain(await status.getAttribute("id"));
    await expectAxeClean(page);
  });

  test("under reduced motion, layers only fade", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openGallery(page);
    await page.getByRole("button", { name: "Review the deploy plan" }).click();
    const sheet = page.locator("[data-slot=sheet]");
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveCSS("transition-property", "opacity");
    await page.keyboard.press("Escape");
    await cell(page, "dialog", "confirm").getByRole("button", { name: "Turn off live sync" }).click();
    await expect(page.locator("[data-slot=dialog]")).toHaveCSS("transition-property", "opacity");
    await page.keyboard.press("Escape");

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByRole("button", { name: "Review the deploy plan" }).click();
    const moving = await sheet.evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(moving).not.toBe("opacity");
    expect(await sheet.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0.24s");
  });
});
