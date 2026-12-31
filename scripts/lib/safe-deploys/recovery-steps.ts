// Steps 5 and 6: going back after a failed deploy with the code alone, and going back with the data.
import { LOSS_WINDOW_PATTERN } from "../rollback-drill-run.ts";
import { ADDED, TITLE, TOTAL } from "./context.ts";
import type { AppUser, Drill, Field } from "./context.ts";

/** What the failed deploy adds: every type whose column has a check, so the older app has to write beside them. */
const FAILED_FIELDS: Field[] = [
  { name: "extra", type: "text" },
  { name: "extra_day", type: "date" },
  { name: "extra_story", type: "longtext" },
  { name: "extra_client", type: "relation", relation: "clients" },
];
const NOW = [TITLE, TOTAL, ...ADDED];

export type Review = {
  kind?: string;
  dataKept?: boolean;
  dataRestore?: { available?: boolean; takenAt?: string; lossWindow?: string };
};

export async function goBackWithTheCode(d: Drill, user: AppUser, good: string) {
  const { p, must } = d;
  const before = await d.rows("preview");
  d.setPhase("failed-deploy");
  await d.setNotes("fields that a failed deploy adds", ...NOW, ...FAILED_FIELDS);
  p.app.failHealth = true;
  const failed = await d.deploy("preview").finally(() => (p.app.failHealth = false));
  const code = (failed.body.error as { code?: string } | undefined)?.code;
  const there = await d.columns("preview");
  must("the deploy failed at its check, after its migrations ran", code === "SMOKE_CHECK_FAILED" && FAILED_FIELDS.every((f) => there.includes(f.name)), {
    status: failed.status,
    code,
    columns: there,
  });

  d.setPhase("code-rollback");
  const review = ((await d.environment("preview", "rollback", { targetDeploymentId: good, dryRun: true })).body.rollback ?? {}) as Review;
  const back = await d.environment("preview", "rollback", { targetDeploymentId: good });
  must("the code alone goes back", back.status === 200 && review.kind === "code" && review.dataKept === true && d.restores() === 0, {
    status: back.status,
    error: back.body.error,
    review,
  });
  // The older app gives only the fields it knows: that shows which version answers.
  const older = await d.until(async () => {
    const items = await user.list();
    return items.length > 0 && items.every((i) => !("extra" in i));
  });
  must("the older app answers", older, {});
  await d.isReady("preview", "the code rollback");
  await user.notes({ title: "by the older app", total: 5 });
  const written = await d.noteIn("preview", "by the older app");
  must("the older app saves rows beside the newer columns", written?.total === 5 && written.extra === null, { found: written !== null });
  const rowsKept = d.kept("after the code rollback", before, await d.rows("preview"));

  // Somebody looks at a plan; another deploy ends; then the first person deploys what they saw.
  d.setPhase("another-deploy");
  await d.setNotes("one more field", ...NOW, ...FAILED_FIELDS, { name: "more", type: "text" });
  const plan = await d.environment("preview", "plan");
  must("planning before the other deploy", plan.status === 200 && Boolean(plan.body.shown), { status: plan.status, error: plan.body.error });
  const other = await d.deployed("the other deploy, after the rollback", "preview");
  const ranAgain = JSON.stringify(other.body.appliedActions ?? []).includes("notes_extra");
  must("it does not add the failed deploy's fields twice", !ranAgain, {});
  d.setPhase("stale-plan");
  const stale = d.refused("a deploy with an old plan is refused", await d.deploy("preview", { shown: plan.body.shown }), "PLAN_OUTDATED", 409);
  p.steps.failedDeploy = {
    how: "the drill answered 500 for Studio's check; the migrations and the upload were real",
    code,
    rollback: { kind: review.kind, dataKept: review.dataKept, restores: 0 },
    olderAppWrites: true,
    rowsKept,
    stalePlan: stale,
  };
  d.say("6s. after a failed deploy the code went back alone and the older app saved a row; a deploy with an old plan was refused");
  return other.id;
}

export async function goBackWithTheData(d: Drill, user: AppUser, target: string) {
  const { p, must } = d;
  const before = await d.rows("preview");
  const without = [...NOW.filter((f) => f.name !== "story"), ...FAILED_FIELDS, { name: "more", type: "text" }];
  await d.setNotes("story is removed", ...without);
  await d.asksThenDeploys("removing the long text", "preview", /drop_column__notes_story/, "remove-story");
  // The version before still knows the removed field, and could not save a row.
  const newer = await d.until(async () => {
    const items = await user.list();
    return items.length > 0 && items.every((i) => !("story" in i));
  });
  must("the app without the field answers", newer, {});
  await user.notes({ title: "after the restore point", total: 9 });

  d.setPhase("data-restore-asks");
  const rollback = (body: object) => d.environment("preview", "rollback", { targetDeploymentId: target, ...body });
  const codeOnly = d.refused("going back with the code alone is refused after a removed field", await rollback({}), "ROLLBACK_NEEDS_DATA_RESTORE", 422);
  const review = ((await rollback({ dryRun: true, restoreData: true })).body.rollback ?? {}) as Review;
  must("the review says what the restore loses", LOSS_WINDOW_PATTERN.test(review.dataRestore?.lossWindow ?? ""), review);
  const unconfirmed = d.refused("the restore asks first", await rollback({ restoreData: true }), "DATA_RESTORE_CONFIRMATION_REQUIRED", 422);

  d.setPhase("data-restore");
  const restored = await rollback({ restoreData: true, confirmDataLoss: "preview" });
  must("restoring the data", restored.status === 200 && (restored.body.restoreData as { restored?: boolean } | undefined)?.restored === true, {
    status: restored.status,
    error: restored.body.error,
  });
  // D1 may take a moment to finish a restore.
  const settled = await d.until(async () => (await d.noteIn("preview", "after the restore point")) === null);
  const rowsKept = d.kept("after the restore", before, await d.rows("preview"));
  const works = await d.until(async () => (await user.signedIn()) && (await user.list()).some((i) => i.title === "third" && "story" in i));
  p.steps.dataRestore = {
    codeOnly,
    unconfirmed,
    lossWindow: review.dataRestore?.lossWindow,
    restores: d.restores(),
    rowsKept,
    laterRowGone: settled,
    appWorks: works,
  };
  must("the later row is gone, the removed values are back and the app works", settled && works && d.restores() === 1, p.steps.dataRestore);
  await d.isReady("preview", "the restore");
  await d.setNotes("the draft is what preview runs again", ...NOW, ...FAILED_FIELDS, { name: "more", type: "text" });
  d.say("7s. the data went back to before a removed field: its values are there again, the later row is gone");
}
