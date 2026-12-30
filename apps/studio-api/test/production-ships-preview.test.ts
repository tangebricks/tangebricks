// Story 14.15: Production's plan shows what Preview runs, so nothing else ships there: not the draft by a direct deploy,
// and not the draft by a promotion when Preview has nothing.
import { beforeEach, describe, expect, it } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { notes, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());

const deployments = async (project: string) =>
  (await studioDb
    .prepare("SELECT COUNT(*) AS n FROM project_deployments WHERE project_id = ? AND env_name = 'production'")
    .bind(project)
    .first<{ n: number }>())!.n;

describe("Production", () => {
  it("a direct deploy is refused while the draft is not what Preview runs, and ships the shown build when it is", async () => {
    const p = await startProject("direct-deploy");
    expect((await p.ship("preview")).status).toBe(200);
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    const shown = (await p.plan("production")).body;

    const refused = await p.send("production", "deploy");
    expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([409, "PRODUCTION_SHIPS_PREVIEW"]);
    expect(await deployments(p.project)).toBe(0);

    expect((await p.ship("preview")).status).toBe(200);
    const planned = (await p.plan("production")).body;
    expect(planned.revision).toBeGreaterThan(shown.revision);
    // A direct deploy does not take secrets Studio made for Preview; this project saved its own, so it goes through.
    const deployed = await p.send("production", "deploy");
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect((await p.recorded("production")).buildHash).toBe((await p.recorded("preview")).buildHash);
  });

  it("a promotion with nothing on Preview is refused; the plan shows the draft, and a direct deploy ships it", async () => {
    const p = await startProject("nothing-on-preview");
    const refused = await p.send("production", "promote");
    expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([409, "NOTHING_ON_PREVIEW"]);
    expect(await deployments(p.project)).toBe(0);

    const plan = (await p.plan("production")).body;
    expect(plan).not.toHaveProperty("promotedFromEnv");
    const deployed = await p.send("production", "deploy");
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect((await p.recorded("production")).rev).toBe(plan.revision);
  });
});
