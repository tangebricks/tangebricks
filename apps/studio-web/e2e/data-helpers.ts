import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

// Story 10.9: making a data table through the Data page, as a person does: "New table" (a name and the first field,
// which also turns on the Data tables brick when it is off; one revision), then "Add field" under Fields for each other
// field (one revision each).

export interface FieldSpec {
  name: string;
  type?: string;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  /** An enum's values, typed as "a, b, c". */
  values?: string;
  /** Money's currencies, typed as "INR, USD". */
  currencies?: string;
}

/** Picks an option of a ui Select by its label. */
export async function pickOption(scope: Locator, label: string, option: string): Promise<void> {
  await scope.getByRole("combobox", { name: label }).click();
  await scope.page().getByRole("option", { name: option, exact: true }).click();
}

/** Fills a field's settings in an open field sheet or the new table sheet's first field. */
async function fillField(sheet: Locator, nameTestId: string, field: FieldSpec): Promise<void> {
  await sheet.getByTestId(nameTestId).fill(field.name);
  if (field.type && field.type !== "text") await pickOption(sheet, "Type", field.type);
  if (field.values !== undefined) await sheet.getByTestId("field-values").fill(field.values);
  if (field.currencies !== undefined) await sheet.getByTestId("field-currencies").fill(field.currencies);
  const required = sheet.getByRole("checkbox", { name: "Required" });
  if (field.required !== undefined && (await required.isChecked()) !== field.required) await required.click();
  if (field.unique) await sheet.getByRole("checkbox", { name: "Unique" }).click();
  if (field.indexed) await sheet.getByRole("checkbox", { name: "Indexed" }).click();
}

/** Adds one field from the Fields tab of the open table. */
export async function addField(page: Page, field: FieldSpec): Promise<void> {
  await page.getByTestId("fields-tab").getByRole("button", { name: "Add field" }).click();
  const sheet = page.locator("[data-slot=sheet]");
  await expect(sheet.getByTestId("field-sheet")).toHaveCount(1);
  await fillField(sheet, "field-sheet-name", field);
  await sheet.getByTestId("field-sheet-save").click();
  await expect(page.locator("[data-slot=sheet]")).toHaveCount(0);
  await expect(page.getByTestId(`field-row-${field.name}`)).toBeVisible();
}

/** Creates a table from the Data page's "New table" (the first field in the sheet), then adds the other fields. */
export async function createTable(page: Page, name: string, fields: [FieldSpec, ...FieldSpec[]]): Promise<void> {
  await page.getByTestId("data-new-table").click();
  const sheet = page.locator("[data-slot=sheet]");
  await expect(sheet.getByTestId("new-table-sheet")).toHaveCount(1);
  await sheet.getByTestId("new-table-name").fill(name);
  // The first field starts as a required text field called title.
  await fillField(sheet, "new-table-field-name", { required: true, ...fields[0] });
  await sheet.getByTestId("new-table-create").click();
  await expect(page.locator("[data-slot=sheet]")).toHaveCount(0);
  await expect(page.getByTestId(`entity-list-item-${name}`)).toBeVisible();
  await expect(page.getByTestId("fields-tab")).toBeVisible();
  for (const field of fields.slice(1)) await addField(page, field);
}
