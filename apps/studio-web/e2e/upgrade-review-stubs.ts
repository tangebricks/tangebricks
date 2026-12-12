// Story 6.3: the upgrade review of acme-saas (the e2e reference app), as Studio's GET .../upgrades answers it. Use it
// after stubMajorUpgradeStudio (story 6.2), whose plan and deploy refuse until both majors are acknowledged: the route
// registered here, later, answers the upgrades route first. The review covers every case the builder reads: a patch with
// notes and nothing else, a minor that adds a migration (one destructive) and a setting with no value and has no notes
// for its version, and the two majors, whose notes carry markup that must show as text.
import type { Page } from "@playwright/test";
import { MAJORS } from "./upgrade-ack-stubs.ts";

const PROJECT = "acme-saas";

/** Release notes with markup: Studio must show them as literal text (a script here never runs). */
export const MARKUP_NOTES = '<script>window.__upgradeReviewPwned = true</script><img src=x onerror="window.__upgradeReviewPwned = true"> breaking change';

export const PATCH = { id: "audit-trail", from: "1.3.0", to: "1.3.1", notes: "fixes the order of rows with the same timestamp" } as const;
export const MINOR = {
  id: "credit-wallet",
  from: "2.0.0",
  to: "2.1.0",
  migration: "0007_credit-wallet__0005_review_column.sql",
  destructive: "0008_credit-wallet__0006_drop_scratch.sql",
  setting: "reviewContact",
} as const;

const REVIEW = {
  bricks: [
    {
      id: PATCH.id,
      from: PATCH.from,
      to: PATCH.to,
      kind: "patch",
      acknowledgement: null,
      changelog: [{ version: PATCH.to, notes: PATCH.notes }],
      migrations: [],
      settings: [],
      settingErrors: [],
    },
    {
      id: MINOR.id,
      from: MINOR.from,
      to: MINOR.to,
      kind: "minor",
      acknowledgement: null,
      changelog: [{ version: MINOR.to, notes: null }],
      migrations: [
        { name: MINOR.migration },
        { name: MINOR.destructive, destructive: 'Drops table "cw_review_scratch", permanently deleting all stored rows.' },
      ],
      settings: [
        { setting: MINOR.setting, change: "added", to: "", needsValue: true },
        { setting: "reviewLimit", change: "added", to: 3 },
      ],
      settingErrors: [],
    },
    ...MAJORS.map((m) => ({
      id: m.brick,
      from: m.from,
      to: m.to,
      kind: "major",
      acknowledgement: { key: m.acknowledge, acknowledged: false },
      changelog: [{ version: m.to, notes: MARKUP_NOTES }],
      migrations: [],
      settings: [],
      settingErrors: [],
    })),
  ],
};

/** Answers acme-saas's upgrades route with the review above (both environments). */
export async function stubUpgradeReview(page: Page): Promise<void> {
  await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/upgrades(\?.*)?$/, (route) => {
    const envName = /\/environments\/(preview|production)\//.exec(route.request().url())![1];
    return route.fulfill({
      json: {
        project: PROJECT,
        envName,
        catalogVersion: "f".repeat(64),
        deployed: { buildHash: "a".repeat(64), revision: 8 },
        upgradeAvailable: true,
        highest: "major",
        bricks: REVIEW.bricks.map((b) => ({ id: b.id, from: b.from, to: b.to, kind: b.kind })),
        requiresAcknowledgement: MAJORS.map((m) => m.acknowledge),
        downgrades: [],
        missing: [],
        review: REVIEW,
        apply: null,
      },
    });
  });
}

/** Story 10.5: the notes of the brick inspector spec's major upgrade (markup that must show as text). */
export const INSPECTOR_MAJOR_NOTES = "<b>Breaking</b>: balances are kept in cents; read the migration guide.";

/**
 * Story 10.5: a major upgrade of one brick waiting in a project's Preview, for the brick inspector's Upgrades tab. Only
 * Preview is answered here: Production goes to the real server, so the real answer's shape is read end to end. A project
 * of the spec's own, so no other spec's state is involved.
 */
export async function stubBrickMajorUpgrade(page: Page, project: string, brick: { id: string; from: string; to: string }): Promise<void> {
  const path = `/api/projects/${encodeURIComponent(project)}/environments/preview/upgrades`;
  const major = Number(brick.to.split(".")[0]);
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.fulfill({
        json: {
          project,
          envName: "preview",
          catalogVersion: "f".repeat(64),
          deployed: { buildHash: "a".repeat(64), revision: 1 },
          upgradeAvailable: true,
          highest: "major",
          bricks: [{ id: brick.id, from: brick.from, to: brick.to, kind: "major" }],
          requiresAcknowledgement: [`${brick.id}@${major}`],
          downgrades: [],
          missing: [],
          deployedBricks: [brick.id],
          review: {
            bricks: [
              {
                id: brick.id,
                from: brick.from,
                to: brick.to,
                kind: "major",
                acknowledgement: { key: `${brick.id}@${major}`, acknowledged: false },
                changelog: [{ version: brick.to, notes: INSPECTOR_MAJOR_NOTES }],
                migrations: [],
                settings: [],
                settingErrors: [],
              },
            ],
          },
          apply: null,
        },
      }),
  );
}
