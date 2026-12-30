import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { ensureStudioD1Schema } from "../../apps/studio-api/src/index.ts";
import { purgeProjectState } from "../../apps/studio-api/src/project-purge.ts";
import { createNodeStudioEnv } from "../lib/studio-node-env.ts";

// The in-process Studio (scripts/live-studio-deploy.ts, the offline drills, mcp-interop) runs the real BlueprintDO on a
// node:sqlite stand-in for its storage. Project create purges the slug's leftover state, so the stand-in has to offer
// what a purge uses (blockConcurrencyWhile, deleteAll, the alarm), and a fresh slug must purge as a no-op.

const studio = createNodeStudioEnv({ rootSecret: randomBytes(32).toString("hex") });
afterAll(() => studio.close());

describe("project purge in the in-process Studio environment", () => {
  test("a fresh slug has nothing to purge; a deleted project's blueprint is wiped", async () => {
    const { env } = studio;
    await ensureStudioD1Schema(env.STUDIO_DB);

    await purgeProjectState(env, "fresh-slug");
    const fresh = env.BLUEPRINT_DO.get(env.BLUEPRINT_DO.idFromName("fresh-slug"));
    const answer = await fresh.fetch("http://blueprint-do/purge?project=fresh-slug", {
      method: "POST",
      body: JSON.stringify({ project: "fresh-slug" }),
    });
    expect(await answer.json()).toEqual({ ok: true, project: "fresh-slug", purged: false });

    // A project's blueprint whose projects row is gone (its org was deleted).
    const stub = env.BLUEPRINT_DO.get(env.BLUEPRINT_DO.idFromName("old-slug"));
    await env.STUDIO_DB.prepare(
      "INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES ('old-slug', 'org_gone', 0, 'h', '2026-01-01')",
    ).run();
    const init = await stub.fetch("http://blueprint-do/init?project=old-slug", {
      method: "POST",
      body: JSON.stringify({ project: "old-slug", orgId: "org_gone" }),
    });
    expect(init.status).toBe(200);
    await env.STUDIO_DB.prepare("DELETE FROM projects WHERE project_id = 'old-slug'").run();
    await purgeProjectState(env, "old-slug");
    const dump = (await (await stub.fetch("http://blueprint-do/sqlite-dump?project=old-slug")).json()) as Record<string, unknown[]>;
    expect(dump.project_meta).toEqual([]);
  });
});
