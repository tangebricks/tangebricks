// Story 14.30: removing deploy settings that are recorded under another organization, on the Connections page. No API
// makes such a row, so the page's answers come from a stand-in here; the real answers are proved in studio-api's
// project-ownership-leftovers.test.ts.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

test("an owner reads what is lost, removes the settings, and the notice is gone", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
  await newProject(page);
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
  const project = await currentProject(page);

  let environments = ["preview", "production"];
  const sent: unknown[] = [];
  await page.route(`**/api/projects/${project}/environments?**`, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as Record<string, unknown>;
    await route.fulfill({
      response: answer,
      json: { ...body, activeToken: null, environments: [], ...(environments.length ? { environmentsToRepair: environments } : {}) },
    });
  });
  await page.route(`**/api/projects/${project}/environment-repair`, async (route) => {
    if (route.request().method() === "POST") {
      sent.push(route.request().postDataJSON());
      const removed = environments;
      environments = [];
      return route.fulfill({ json: { ok: true, project, removed } });
    }
    return route.fulfill({
      json: {
        project,
        needed: environments.length > 0,
        environments,
        lost: [
          "The saved Cloudflare account and token of these environments. Connect Cloudflare again to deploy.",
          "Studio's record of what is deployed there: the revision, the build, the applied migrations and which secrets were sent. The next deploy is planned as a first deploy, so read its plan before you apply it.",
        ],
        kept: [
          "The project, its history of revisions, its connections and its secrets.",
          "Everything in Cloudflare. Studio deletes no app and no database, and an app that runs keeps running.",
        ],
      },
    });
  });

  await page.goto(`/p/${project}/connections`);
  const notice = page.getByTestId("environment-repair-notice");
  await expect(notice).toContainText("Preview and Production", { timeout: 15_000 });
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  expect(await measureTells(page, "[data-testid=view-connections]")).toEqual([]);
  await notice.getByTestId("environment-repair-open").click();
  const dialog = page.getByRole("dialog", { name: "Remove the saved deploy settings?" });
  await expect(dialog.getByTestId("environment-repair-lost")).toContainText("planned as a first deploy");
  await expect(dialog).toContainText("This can't be undone.");
  const axe = await new AxeBuilder({ page }).include("[data-slot=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
  // A narrow window too: the whole dialog stays on the screen, with its buttons.
  for (const [name, viewport] of [
    ["narrow", { width: 390, height: 844 }],
    ["wide", { width: 1440, height: 900 }],
  ] as const) {
    await page.setViewportSize(viewport);
    if (name === "narrow" && !(await dialog.isVisible())) continue; // the phone frame has no Connections page
    const box = (await dialog.boundingBox())!;
    expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `${name}: ${JSON.stringify(box)}`).toBe(
      true,
    );
  }
  await dialog.getByTestId("environment-repair-confirm").click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([{ confirm: true, environments: ["preview", "production"] }]);
  await expect(notice).toHaveCount(0);
});
