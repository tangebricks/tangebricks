// Wider and narrower rules of fields on tables that have rows, and how long the copy takes when the rows are many.
import { VISITS } from "./context.ts";
import type { AppUser, Drill, Field, Row } from "./context.ts";
import type { Review } from "./recovery-steps.ts";

const LONG = "a longer code of 40 characters, or so.....";
const WIDER: Field[] = [
  { name: "ref", type: "text" },
  { name: "state", type: "enum", values: ["open", "done"] },
  { name: "code", type: "text", maxLength: 50 },
  { name: "fee", type: "money", currencies: ["INR", "USD"] },
];
/**
 * How many rows the copy has to move. Measured on workerd's D1, which counts as Cloudflare does: a new row of this table is 3
 * rows written (the row, its key, its index), and widening one field is 2 for each row that is there (the copy, and the old
 * column going). So 8,000 rows are 40,000 written, of the 100,000 a day of a free account; 20,000 would be all of them.
 */
const MANY_ROWS = 8_000;

const pendingOf = (body: Row) => ((body.d1 as { pendingMigrations?: string[] } | undefined)?.pendingMigrations ?? []).filter((n) => !n.startsWith("99"));

export async function changeRulesWithRows(d: Drill, user: AppUser, narrow: string) {
  const { p, must } = d;
  d.setPhase("rules-rows");
  const old = { ref: "old", state: "open", code: "short", fee: { amount: 500, currency: "INR" } };
  await user.save("orders", old);
  await user.save("orders", { ref: "old, almost empty" });
  const before = await d.rows("preview", "ent_orders");

  d.setPhase("rules-wider");
  await d.setFields("four rules of orders get wider", "orders", WIDER);
  const plan = await d.environment("preview", "plan");
  const planned = pendingOf(plan.body);
  must("each wider rule is planned as a copy", planned.length === 4 && planned.every((n) => n.includes("widen_column__orders_")), {
    status: plan.status,
    planned,
    error: plan.body.error,
  });
  await d.deployed("deploying the wider rules", "preview");
  const rowsKept = d.kept("rules made wider", before, await d.rows("preview", "ent_orders"));
  const fresh = { state: "done", code: LONG, fee: { amount: 700, currency: "USD" } };
  const id = await user.save("orders", fresh);
  const saved = (await d.rows("preview", "ent_orders")).find((r) => r.id === id);
  must(
    "the database holds the new values the app saved",
    saved?.ref === null && saved.state === "done" && saved.code === LONG && saved.fee === 700 && saved.fee__currency === "USD",
    { saved: saved ?? null },
  );
  const all = await d.rows("preview", "ent_orders");

  d.setPhase("rules-rollback");
  const review = ((await d.environment("preview", "rollback", { targetDeploymentId: narrow, dryRun: true })).body.rollback ?? {}) as Review;
  const back = await d.environment("preview", "rollback", { targetDeploymentId: narrow });
  must("the code alone goes back over wider rules", back.status === 200 && review.kind === "code" && review.dataKept === true && d.restores() === 0, {
    status: back.status,
    error: back.body.error,
    review,
  });
  // Only the older app refuses the new value.
  must("the older app answers", await d.until(async () => (await user.attempt("orders", { ref: "which app?", state: "done" })) === 400), {});
  await d.isReady("preview", "the rollback over wider rules");
  const olderId = await user.save("orders", { ...old, ref: "by the older app" });
  const now = await d.rows("preview", "ent_orders");
  must(
    "the older app's row is there",
    now.some((r) => r.id === olderId && r.ref === "by the older app"),
    {},
  );
  d.kept("after the rollback over wider rules", all, now);

  d.setPhase("rules-forward");
  await d.deployed("deploying the wider rules again", "preview");
  // One rule gets stricter than what is saved: the rows stay, and only new ones have to follow it.
  d.setPhase("rules-narrower");
  await d.setFields(
    "the code gets shorter again",
    "orders",
    WIDER.map((f) => (f.name === "code" ? { ...f, maxLength: 10 } : f)),
  );
  const narrower = await d.environment("preview", "plan");
  const said = JSON.stringify(narrower.body).includes("The rows that are there are not changed");
  must("a stricter rule changes no table, and the plan says so", narrower.status === 200 && pendingOf(narrower.body).length === 0 && said, {
    status: narrower.status,
    planned: pendingOf(narrower.body),
    said,
  });
  await d.deployed("deploying the stricter rule", "preview");
  must("the app refuses a new long code", await d.until(async () => (await user.attempt("orders", { ref: "too long", code: LONG })) === 400), {});
  d.kept("a rule made stricter", now, await d.rows("preview", "ent_orders"));
  p.steps.rules = {
    planned,
    rowsKept,
    newValuesSaved: true,
    rollback: { kind: review.kind, dataKept: review.dataKept, olderAppWrites: true },
    stricter: { said, refusedByTheApp: true },
  };
  d.say("4s. four rules got wider with rows there, the older app went on over them, and a stricter rule left the rows alone");
}

export async function copyManyRows(d: Drill, user: AppUser) {
  const { p, must } = d;
  // What tells two states of the table apart without reading every row out.
  const sum = async () =>
    (
      await p.select(
        "preview",
        "SELECT count(*) AS n, count(DISTINCT id) AS ids, count(state) AS states, sum(length(title)) AS letters, min(title) AS first, max(title) AS last FROM ent_visits",
      )
    )[0]!;
  d.setPhase("many-rows");
  // One statement, as a migration of the person's own: the drill itself only reads the databases.
  const sql = `INSERT INTO ent_visits (id, workspace_id, title, state) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MANY_ROWS}) SELECT printf('00000000-0000-4000-8000-%012d', i), 'ws_many_rows', 'visit ' || i, 'open' FROM n;`;
  await d.deployed("adding many rows", "preview", { migrations: [{ name: "9915_many_visits.sql", sql }] });
  const before = await sum();
  must("the many rows are there", before.n === MANY_ROWS && before.states === MANY_ROWS, before);

  d.setPhase("many-rows-copy");
  await d.setFields(
    "visits get another state",
    "visits",
    VISITS.map((f) => (f.name === "state" ? { ...f, values: ["open", "done"] } : f)),
  );
  const [written, spent, started] = [p.d1.rowsWritten, p.d1.milliseconds, Date.now()];
  await d.deployed("deploying the copy of many rows", "preview");
  const deployMs = Date.now() - started;
  const after = await sum();
  must("every one of the many rows is as it was", JSON.stringify(after) === JSON.stringify(before), { before, after });
  await user.save("visits", { title: "with the new state", state: "done" });
  p.steps.manyRows = { rows: MANY_ROWS, deployMs, databaseMs: p.d1.milliseconds - spent, rowsWritten: p.d1.rowsWritten - written };
  d.say(`5s. a rule got wider on a table with ${MANY_ROWS} rows: ${deployMs} ms for the whole deploy, ${p.d1.milliseconds - spent} ms of it in the database`);
}
