// Story 14.5: a project saved while admin-console was in the catalog still opens. Its revisions are replayed from stored
// ops, so without care one "turn on admin-console" would make the history, a diff and every stale edit fail.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { defaultOwnerSessionHeaders, postOpsWithReview } from "./human-session.ts";
import { ensureTestProjectToken } from "./project-token.ts";

const studioEnv = env as unknown as StudioApiEnv;
const RETIRED = '"admin-console" was retired and is no longer in the catalog: use "platform-admin" instead';

type Json = Record<string, any>;

async function call(project: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  // A revert by an agent waits for an approval, so the owner sends it.
  const headers = path === "/revert" ? await defaultOwnerSessionHeaders(studioEnv) : (await ensureTestProjectToken(studioEnv, project)).headers;
  if (path === "/ops") {
    const res = await postOpsWithReview(studioEnv, project, headers, body as Record<string, unknown>);
    return { status: res.status, body: (await res.json()) as Json };
  }
  const res = await app.fetch(
    new Request(`http://localhost/api/projects/${project}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? null : JSON.stringify(body),
    }),
    studioEnv,
  );
  return { status: res.status, body: (await res.json()) as Json };
}

const ids = (state: { bricks: Array<{ id: string }> }) => state.bricks.map((b) => b.id);

/**
 * A project as it was stored before the brick was retired: made with a brick the catalog has, then that brick's id is
 * rewritten to admin-console in everything the project's Durable Object keeps.
 */
async function oldProject(project: string): Promise<void> {
  for (const [n, brickId] of ["multi-workspace", "scripting-sandbox", "audit-trail"].entries()) {
    const res = await call(project, "/ops", { ops: [{ opId: `old-${n + 1}`, type: "enable_brick", brickId }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const ns = studioEnv.BLUEPRINT_DO as unknown as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName(project)), (_instance, state) => {
    const swap = (table: string, column: string) =>
      state.storage.sql.exec(`UPDATE ${table} SET ${column} = REPLACE(${column}, 'scripting-sandbox', 'admin-console')`);
    swap("project_meta", "current_state");
    swap("revisions", "ops_json");
    swap("revisions", "inverse_ops_json");
  });
}

describe("a project that still lists the retired admin-console (story 14.5)", () => {
  test("opens, says what replaced the brick, and gives its history, a diff and an export", async () => {
    const project = "retired-open";
    await oldProject(project);

    const opened = await call(project, "");
    expect(opened.status).toBe(200);
    expect(ids(opened.body.state)).toContain("admin-console");
    expect(opened.body.readiness.ready).toBe(false);
    const need = opened.body.readiness.needs.find((n: Json) => n.code === "UNKNOWN_BRICK");
    expect(need.message).toContain(RETIRED);

    const at2 = await call(project, "/revisions/2");
    expect(at2.status, JSON.stringify(at2.body)).toBe(200);
    expect(ids(at2.body.state).sort()).toEqual(["admin-console", "multi-workspace"]);
    const diff = await call(project, "/diff?from=1&to=3");
    expect(diff.status, JSON.stringify(diff.body)).toBe(200);
    expect(ids({ bricks: diff.body.diff.bricks.added }).sort()).toEqual(["admin-console", "audit-trail"]);
    expect((await call(project, "/export")).status).toBe(200);
    expect((await call(project, "/openapi.json")).status).toBe(200);

    // It can't be built, and the refusal says why.
    const built = await call(project, "/build", {});
    expect(built.status).toBe(422);
    expect(JSON.stringify(built.body)).toContain("platform-admin");
  });

  test("takes an edit made on an older revision, and lets the brick be removed", async () => {
    const project = "retired-remove";
    await oldProject(project);

    // A stale base makes the server rebuild the base revision, admin-console in it.
    const stale = await call(project, "/ops", {
      baseRevision: 2,
      ops: [{ opId: "name", type: "set_metadata", metadata: { displayName: "Old app" } }],
    });
    expect(stale.status, JSON.stringify(stale.body)).toBe(200);

    const removed = await call(project, "/ops", { ops: [{ opId: "drop", type: "remove_brick", brickId: "admin-console" }] });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(ids(removed.body.state).sort()).toEqual(["audit-trail", "multi-workspace"]);
    const after = await call(project, "");
    expect(after.body.readiness.needs.filter((n: Json) => n.code === "UNKNOWN_BRICK")).toEqual([]);
    // The revisions from before still read back.
    expect((await call(project, "/revisions/3")).status).toBe(200);
  });

  test("can't turn it back on: an enable and a revert past the removal are refused, naming platform-admin", async () => {
    const project = "retired-back";
    await oldProject(project);
    const removed = await call(project, "/ops", { ops: [{ opId: "drop", type: "remove_brick", brickId: "admin-console" }] });
    expect(removed.status).toBe(200);

    const enabled = await call(project, "/ops", { ops: [{ opId: "again", type: "enable_brick", brickId: "admin-console" }] });
    expect(enabled.status).toBe(422);
    expect(JSON.stringify(enabled.body)).toContain("platform-admin");
    const reverted = await call(project, "/revert", { targetRevision: 3 });
    expect(reverted.status).toBe(422);
    expect(JSON.stringify(reverted.body)).toContain("platform-admin");
    expect((await call(project, "")).body.revision).toBe(4);
  });

  test("a revert to before the brick was ever on works, with the brick on now and with it off", async () => {
    const on = "retired-revert-on";
    await oldProject(on);
    const fromOn = await call(on, "/revert", { targetRevision: 1 });
    expect(fromOn.status, JSON.stringify(fromOn.body)).toBe(200);
    expect(ids(fromOn.body.state)).toEqual(["multi-workspace"]);

    const off = "retired-revert-off";
    await oldProject(off);
    expect((await call(off, "/ops", { ops: [{ opId: "drop", type: "remove_brick", brickId: "admin-console" }] })).status).toBe(200);
    const fromOff = await call(off, "/revert", { targetRevision: 1 });
    expect(fromOff.status, JSON.stringify(fromOff.body)).toBe(200);
    expect(ids(fromOff.body.state)).toEqual(["multi-workspace"]);
    // And a revert past that revert, which crosses the brick's time twice.
    const again = await call(off, "/revert", { targetRevision: 1 });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(ids(again.body.state)).toEqual(["multi-workspace"]);
  });
});
