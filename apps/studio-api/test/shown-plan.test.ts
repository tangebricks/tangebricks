// Story 14.15: a deploy, a promotion and a move ship what was shown when they were confirmed, or nothing.
import { beforeEach, describe, expect, it } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { notes, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());

type Project = Awaited<ReturnType<typeof startProject>>;
const secondField = { type: "update_entity", entity: notes("title", "body") };
const written = async (p: Project) => ({
  deployments: (await studioDb.prepare("SELECT COUNT(*) AS n FROM project_deployments WHERE project_id = ?").bind(p.project).first<{ n: number }>())!.n,
  environments: (await studioDb.prepare("SELECT * FROM project_environments WHERE project_id = ? ORDER BY env_name").bind(p.project).all()).results,
});
/** Refused with the reason, and nothing was written. */
async function refused(p: Project, act: () => ReturnType<Project["send"]>, why: RegExp) {
  const before = await written(p);
  const answer = await act();
  expect([answer.status, answer.body.error?.code], JSON.stringify(answer.body)).toEqual([409, "PLAN_OUTDATED"]);
  expect(answer.body.error.message).toMatch(why);
  expect(answer.body.error.message).toContain("Nothing was changed.");
  expect(await written(p)).toEqual(before);
}

describe("what was shown is what ships", () => {
  it("Production: refused when Preview was deployed again after the plan; the new plan's own goes through", async () => {
    const p = await startProject("shown-promote");
    expect((await p.ship("preview")).status).toBe(200);
    const { shown } = (await p.plan("production")).body;
    await p.edit(secondField);
    expect((await p.ship("preview")).status).toBe(200);
    for (const action of ["promote", "deploy"]) await refused(p, () => p.send("production", action, { shown }), /another build would go live now/);
    const again = (await p.plan("production")).body;
    const done = await p.send("production", "promote", { shown: again.shown });
    expect([done.status, done.body.buildHash], JSON.stringify(done.body)).toEqual([200, again.shown.buildHash]);
  });

  it("Preview: refused when the draft was edited after the plan, and a caller that says nothing deploys as before", async () => {
    const p = await startProject("shown-preview");
    const { shown } = (await p.plan("preview")).body;
    await p.edit(secondField);
    await refused(p, () => p.send("preview", "deploy", { shown }), /another build/);
    expect((await p.send("preview", "deploy", {})).status).toBe(200);
    expect((await p.send("preview", "deploy", { shown: (await p.plan("preview")).body.shown })).status).toBe(200);
  });

  it("the same build with other SQL, another account or another revision is refused too", async () => {
    const p = await startProject("shown-rest");
    const { shown } = (await p.plan("preview")).body;
    const sql = { migrations: [{ name: "9950_index.sql", sql: "CREATE INDEX IF NOT EXISTS i_title ON ent_notes (title)" }] };
    await refused(p, () => p.send("preview", "deploy", { shown, ...sql }), /database changes/);
    await refused(p, () => p.send("preview", "deploy", { shown: { ...shown, accountId: "another" } }), /another Cloudflare account/);
    await refused(p, () => p.send("preview", "deploy", { shown: { ...shown, revision: shown.revision - 1 } }), /another revision/);
    const withSql = (await p.plan("preview", sql)).body;
    expect((await p.send("preview", "deploy", { shown: withSql.shown, ...sql })).status).toBe(200);
  });

  it("one that can't be read is refused, not ignored", async () => {
    const p = await startProject("shown-unreadable");
    for (const shown of [null, "abc", {}, { buildHash: 5 }]) await refused(p, () => p.send("preview", "deploy", { shown }), /can read/);
  });

  it("the move from the sandbox: refused when the sandbox was deployed again since", async () => {
    const p = await startProject("shown-move");
    const base = `/api/projects/${p.project}`;
    await p.ok(`${base}/sandbox/deploy`, {});
    const sandbox = async () => {
      const { buildHash, deployedRev } = (await p.ok(`${base}/environments`)).sandbox;
      return { buildHash, revision: deployedRev };
    };
    const shown = await sandbox();
    await p.edit(secondField);
    await p.ok(`${base}/sandbox/deploy`, {});
    await refused(p, () => p.call(`${base}/sandbox/promote-to-byoc`, { shown }), /sandbox/);
    const moved = await p.call(`${base}/sandbox/promote-to-byoc`, { shown: await sandbox() });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  });
});
