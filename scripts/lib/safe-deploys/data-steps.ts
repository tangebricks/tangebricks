// Steps 1 to 4: a sandbox moves to the account, and the fields of a deployed app change while it has rows.
import { ADDED, AMOUNT, TABLE, TITLE, TOTAL, safeDeploysOps } from "./context.ts";
import type { AppUser, Drill } from "./context.ts";

const SANDBOX_WORKSPACE = "ws_sandbox_drill";

export async function moveTheSandbox(d: Drill) {
  const { p, must } = d;
  d.setPhase("sandbox");
  await d.change("the drill's app", safeDeploysOps());
  const sandbox = await d.post("/sandbox/deploy", {});
  must("deploying the sandbox", sandbox.status === 200 || sandbox.status === 201, { status: sandbox.status, error: sandbox.body.error });
  const path = `/environments/preview/data/tables/notes/rows?workspaceId=${SANDBOX_WORKSPACE}`;
  for (const title of ["sandbox one", "sandbox two"]) {
    const added = await d.post(path, { row: { title, amount: 1 }, confirmWrite: true });
    must("adding a row in the sandbox", added.status === 201, { status: added.status, error: added.body.error });
  }

  d.setPhase("move");
  const moved = await d.post("/sandbox/promote-to-byoc", { deployProduction: true });
  must("moving the sandbox to preview and production", moved.status === 200 && moved.body.ok === true, { status: moved.status, error: moved.body.error });
  d.noteOrigin("preview", (moved.body.byocDeploy as { url?: string } | undefined)?.url);
  d.noteOrigin("production", (moved.body.byocProductionDeployment as { deployment?: { url?: string } } | undefined)?.deployment?.url);
  const generated = await p.readGeneratedSecret();
  must("the move made the app's own secret", generated !== null, {});
  p.secrets.generatedBetterAuthSecret = generated!;
  await Promise.all([d.isReady("preview", "the move"), d.isReady("production", "the move")]);
  const copied = (await Promise.all([d.rows("preview"), d.rows("production")])).flat().length;
  const step = {
    sandboxRows: 2,
    sameBuild: moved.body.buildHashMatched === true,
    sandboxRemoved: moved.body.sandboxDestroyed === true,
    // By design (docs): the app and its tables move, the sandbox's test rows do not.
    sandboxRowsCopied: copied,
  };
  must("the same build moved, and the sandbox's rows stayed behind", step.sameBuild && step.sandboxRemoved && copied === 0, step);
  // Nothing is deployed in between: what moved is what people sign in to.
  // One after the other, so that a run that fails here always names the same environment.
  const preview = await d.signUp("preview");
  const production = await d.signUp("production");
  p.steps.move = { ...step, signedInAfterMove: { preview: await preview.signedIn(), production: await production.signedIn() } };
  p.steps.unchanged = await d.nothingToDo("an unchanged redeploy", "unchanged");
  d.say("1s. the sandbox moved to preview and production; people sign in on both; an unchanged redeploy of both wrote nothing");
  return { preview, production };
}

export async function changeFieldsWithRows(d: Drill, { preview, production }: { preview: AppUser; production: AppUser }) {
  const { p, must } = d;
  d.setPhase("rows");
  await preview.notes({ title: "first", amount: 12 });
  await preview.notes({ title: "second", amount: 7 });
  await production.notes({ title: "live", amount: 3 });
  let before = await d.rows("preview");

  d.setPhase("add-fields");
  await d.setNotes("a text, a date, a long text and a relation are added", TITLE, AMOUNT, ...ADDED);
  await d.deployed("deploying the new fields", "preview");
  const added = { columns: await d.columns("preview"), rowsKept: d.kept("fields added", before, await d.rows("preview")) };
  must(
    "the new columns are there",
    ["title", "amount", ...ADDED.map((f) => f.name)].every((c) => added.columns.includes(c)),
    added,
  );
  const client = await preview.clients("Client");
  const values = { body: "text", due: "2026-12-31", story: "A long text.\nWith two lines.", client };
  await preview.notes({ title: "third", amount: 1, ...values });
  const third = await d.noteIn("preview", "third");
  must(
    "the new fields hold what the app saved",
    Object.entries(values).every(([k, v]) => third?.[k] === v),
    { third: Object.keys(third ?? {}) },
  );

  // Studio's page changes the name in one step, which deletes the old column: it has to ask.
  before = await d.rows("preview");
  d.setPhase("rename-asks");
  await d.setNotes("amount is renamed to total in one step", TITLE, TOTAL, ...ADDED);
  const renameAsks = d.refused("a rename asks first", await d.deploy("preview"), "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", 422);
  must("the refused rename changed no column", (await d.columns("preview")).includes("amount"), {});

  // The way that keeps the values: the new field beside the old one, a copy, and then the old one goes.
  d.setPhase("rename-copy");
  const migrations = [{ name: "9910_copy_amount.sql", sql: `UPDATE ${TABLE} SET total = amount;` }];
  await d.setNotes("total is added beside amount", TITLE, AMOUNT, TOTAL, ...ADDED);
  await d.deployed("deploying total with a copy of amount", "preview", { migrations });
  await d.deployed("promoting total with a copy of amount", "production", { migrations });
  const copied = [...(await d.rows("preview")), ...(await d.rows("production"))];
  must("total has the values of amount", copied.length === 4 && copied.every((r) => r.total === r.amount && r.total !== null), { rows: copied.length });
  before = await d.rows("preview");
  await d.setNotes("amount is removed", TITLE, TOTAL, ...ADDED);
  const removed = await d.asksThenDeploys("removing a field", "preview", /drop_column__notes_amount/, "remove-field");
  must("the removed column is gone", !(await d.columns("preview")).includes("amount"), {});
  const rowsKept = d.kept("a field removed", before, await d.rows("preview"), ["amount"]);
  p.steps.fields = { added, renameAsks, renamed: { copied: copied.length }, removed: { asked: removed.asked, rowsKept } };
  d.say("2s. fields added, renamed and removed on a preview with rows; the rows keep their values; what deletes data asked first");

  d.setPhase("migration-only");
  const { healthChecks } = p.app;
  await d.deployed("a deploy that only runs a migration", "preview", {
    migrations: [{ name: "9920_extra.sql", sql: "CREATE TABLE drill_extra (id TEXT PRIMARY KEY);" }],
  });
  const step = {
    checks: p.app.healthChecks - healthChecks,
    uploads: d.writes().filter((c) => /\/workers\/scripts\/[^/]+(\/versions)?$/.test(c.path)).length,
    ran: (await p.select("preview", "SELECT name FROM sqlite_master WHERE name = 'drill_extra'")).length === 1,
  };
  must("the deploy that only ran a migration asked whether the app answers", step.checks > 0 && step.ran, step);
  p.steps.migrationOnly = step;
  d.say("3s. a deploy that only ran a migration checked the app");
}
