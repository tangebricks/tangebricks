// Story 14.54: the timed jobs of an app that Studio deployed before they ran start only after a person said yes to the list.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import type { StudioCaller } from "../src/auth.ts";
import { timedJobsOf, timedJobsOfAll, timedJobsRefusal } from "../src/deploy/timed-jobs.ts";
import { moveApprovalOf } from "../src/move-approval.ts";
import { notes, startProject, studioDb } from "./promotion-harness.ts";

const IDS = ["cron-alarms/due-schedules", "app/run-retention"];
const yes = { confirmTimedJobs: IDS };
type Project = Awaited<ReturnType<typeof startProject>>;

beforeEach(() => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

const withJobs = async (name: string) => {
  const p = await startProject(name);
  await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} });
  return p;
};
/** What an older Studio left: a record without jobs, and builds whose jobs the Worker leaves off. */
const deployedBefore = async (p: Project, envName = "preview") => {
  await studioDb
    .prepare("UPDATE project_environments SET deployed_state_json = json_remove(deployed_state_json, '$.timedJobs') WHERE project_id = ? AND env_name = ?")
    .bind(p.project, envName)
    .run();
  await studioDb
    .prepare("UPDATE project_deployments SET state_json = json_remove(state_json, '$.timedJobs') WHERE project_id = ? AND env_name = ?")
    .bind(p.project, envName)
    .run();
};
const silentBuilds = (p: Project) =>
  studioDb
    .prepare(
      "UPDATE builds SET files_json = replace(files_json, 'scheduled.skipsMissedSlots = true;', ''), bundle_code = replace(bundle_code, 'scheduled.skipsMissedSlots = true;', '') WHERE project_id = ?",
    )
    .bind(p.project)
    .run();
const jobsOn = async (p: Project, envName = "preview") => (await p.recorded(envName)).state.timedJobs;
const asked = (answer: { status: number; body: any }) => {
  expect(answer.status, JSON.stringify(answer.body).slice(0, 500)).toBe(422);
  expect(answer.body.error).toMatchObject({ code: "TIMED_JOBS_CONFIRMATION_REQUIRED", requiredTimedJobs: IDS });
};
const fine = (answer: { status: number; body: any }) => expect(answer.status, JSON.stringify(answer.body).slice(0, 500)).toBe(200);
const change = (p: Project, name: string) => p.edit({ type: "add_entity", entity: { ...notes("title"), name } });

describe("a deploy", () => {
  it("to a new environment is not asked, and never again", async () => {
    const p = await withJobs("jobs-new");
    expect((await p.plan("preview")).body.timedJobs).toMatchObject({ confirm: false, jobs: IDS.map((id) => ({ id })) });
    fine(await p.send("preview", "deploy"));
    expect(await jobsOn(p)).toEqual(IDS);
    await change(p, "extras");
    fine(await p.send("preview", "deploy"));
    fine(await p.send("production", "promote"));
    expect(await jobsOn(p, "production")).toEqual(IDS);
  });

  it("to an environment from before is refused until exactly the listed jobs are confirmed", async () => {
    const p = await withJobs("jobs-before");
    fine(await p.send("preview", "deploy"));
    await deployedBefore(p);
    await silentBuilds(p);
    const plan = (await p.plan("preview")).body.timedJobs;
    expect(plan).toMatchObject({ confirm: true, jobs: IDS.map((id) => ({ id })) });
    const before = (await p.recorded("preview")).state.versionId;
    asked(await p.send("preview", "deploy"));
    asked(await p.send("preview", "deploy", { confirmTimedJobs: IDS.slice(1) }));
    asked(await p.send("preview", "deploy", { confirmTimedJobs: [...IDS, "subscription-plans/plan-credits"] }));
    expect((await p.recorded("preview")).state.versionId).toBe(before);
    fine(await p.send("preview", "deploy", yes));
    expect(await jobsOn(p)).toEqual(IDS);
    await change(p, "extras");
    fine(await p.send("preview", "deploy"));
  });

  it("asks when jobs come to an app that was deployed without any before", async () => {
    const p = await startProject("jobs-later");
    fine(await p.send("preview", "deploy"));
    await deployedBefore(p);
    await change(p, "extras");
    fine(await p.send("preview", "deploy"));
    expect(await jobsOn(p)).toBeUndefined();
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} });
    asked(await p.send("preview", "deploy"));
  });

  it("asks about a job that comes to an app whose others run, or that was deployed without any, and only about that one", async () => {
    const p = await startProject("jobs-added");
    fine(await p.send("preview", "deploy"));
    expect(await jobsOn(p)).toEqual([]);
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} });
    asked(await p.send("preview", "deploy"));
    fine(await p.send("preview", "deploy", yes));
    fine(await p.send("production", "promote"));

    // The environment's record knows one of the two jobs only.
    await studioDb
      .prepare(
        "UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.timedJobs', json(?)) WHERE project_id = ? AND env_name = ?",
      )
      .bind(JSON.stringify(IDS.slice(1)), p.project, "preview")
      .run();
    await change(p, "extras");
    const plan = (await p.plan("preview")).body.timedJobs;
    expect(plan).toMatchObject({ confirm: true, jobs: [{ id: IDS[0] }], inBuild: IDS });
    const only = await p.send("preview", "deploy");
    expect(only.body.error.requiredTimedJobs).toEqual([IDS[0]]);
    fine(await p.send("preview", "deploy", { confirmTimedJobs: [IDS[0]] }));
    expect(await jobsOn(p)).toEqual(IDS);
  });

  it("asks when Studio has no record of a deploy but the account has the app's database", async () => {
    const p = await withJobs("jobs-unknown");
    fine(await p.send("preview", "deploy"));
    await studioDb
      .prepare("UPDATE project_environments SET deployed_state_json = NULL, deployed_rev = NULL, build_hash = NULL, code_hash = NULL WHERE project_id = ?")
      .bind(p.project)
      .run();
    asked(await p.send("preview", "deploy"));
    fine(await p.send("preview", "deploy", yes));
  });
});

describe("a promotion", () => {
  it("asks for Production by itself", async () => {
    const p = await withJobs("jobs-promote");
    fine(await p.send("preview", "deploy"));
    fine(await p.send("production", "promote"));
    await deployedBefore(p, "production");
    asked(await p.send("production", "promote"));
    asked(await p.send("production", "deploy"));
    fine(await p.send("production", "promote", yes));
    expect(await jobsOn(p, "production")).toEqual(IDS);
  });

  it("of a build from before starts nothing, and the next one asks", async () => {
    const p = await withJobs("jobs-promote-old");
    fine(await p.send("preview", "deploy"));
    await silentBuilds(p);
    fine(await p.send("production", "promote"));
    expect(await jobsOn(p, "production")).toBeUndefined();
    await change(p, "extras");
    fine(await p.send("preview", "deploy"));
    asked(await p.send("production", "promote"));
  });
});

describe("a rollback", () => {
  it("back to a version without the jobs starts nothing; forward to one with them asks", async () => {
    const p = await withJobs("jobs-rollback");
    fine(await p.send("preview", "deploy"));
    await silentBuilds(p);
    await deployedBefore(p);
    const history = async () => (await p.ok(`/api/projects/${p.project}/environments/preview/deployments`)).deployments as Array<{ deployId: string }>;
    const old = (await history())[0]!.deployId;
    await change(p, "extras");
    fine(await p.send("preview", "deploy", yes));
    const withThem = (await history())[0]!.deployId;
    expect(withThem).not.toBe(old);

    const back = await p.send("preview", "rollback", { targetDeploymentId: old });
    fine(back);
    expect(await jobsOn(p)).toBeUndefined();

    const review = await p.send("preview", "rollback", { targetDeploymentId: withThem, dryRun: true });
    expect(review.body.timedJobs).toMatchObject({ confirm: true, jobs: IDS.map((id) => ({ id })) });
    asked(await p.send("preview", "rollback", { targetDeploymentId: withThem }));
    fine(await p.send("preview", "rollback", { targetDeploymentId: withThem, ...yes }));
    expect(await jobsOn(p)).toEqual(IDS);
  });
});

describe("a move from the sandbox", () => {
  it("asks a person too, for Preview and Production, before anything is deployed", async () => {
    const p = await withJobs("jobs-move");
    fine(await p.send("preview", "deploy"));
    fine(await p.send("production", "promote"));
    await deployedBefore(p, "production");
    await p.ok(`/api/projects/${p.project}/sandbox/deploy`, {});
    const move = (body: object) => p.call(`/api/projects/${p.project}/sandbox/promote-to-byoc`, body);
    const before = (await p.recorded("preview")).state.versionId;
    asked(await move({ deployProduction: true }));
    expect((await p.recorded("preview")).state.versionId).toBe(before);
    fine(await move({ deployProduction: true, ...yes }));
    expect(await jobsOn(p, "production")).toEqual(IDS);
  });

  it("an agent's needs the list as well, and the approval shows what each job does", async () => {
    const jobs = [{ id: "subscription-plans/dunning-emails", does: "Emails customers." }];
    const plan = { d1: { pendingMigrations: [], destructiveWarnings: [] }, timedJobs: { jobs, confirm: true } };
    const ask = (body: object) => moveApprovalOf({ kind: "mcp_token" } as StudioCaller, body, async () => ({ ok: true, plan, deployedState: {} }));
    expect(((await ask({})) as Response).status).toBe(422);
    expect(await ask({ confirmTimedJobs: [jobs[0]!.id] })).toMatchObject({ summary: { timedJobs: jobs } });
  });
});

describe("an agent, through MCP", () => {
  const agentOf = async (p: Project) => {
    const { token } = await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { clientName: "claude-code", projectId: p.project, scopes: ["read", "edit", "deploy"] });
    const tool = async (name: string, args: object) => {
      const params = { name, arguments: { project: p.project, env: "preview", ...args } };
      const answer = await p.call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params }, token);
      const { result } = answer.body;
      if (!result) throw new Error(JSON.stringify(answer));
      return { isError: result.isError === true, json: JSON.parse(result.content[0].text) as Record<string, any> };
    };
    /** Asks, and answers with the approval request as the owner reads it. */
    const request = async (args: object) => {
      const first = await tool("deploy_apply", args);
      expect(first.json.error?.code, JSON.stringify(first.json).slice(0, 500)).toBe("APPROVAL_REQUIRED");
      const id = first.json.error.approvalId as string;
      const { approvals } = await p.ok(`/api/projects/${p.project}/approvals?status=pending`);
      return { id, summary: (approvals as Array<{ approvalId: string; summary: any }>).find((a) => a.approvalId === id)!.summary };
    };
    const approve = (id: string) => p.ok(`/api/projects/${p.project}/approvals/${id}/approve`, {});
    return { tool, request, approve };
  };
  const refused = (answer: { isError: boolean; json: Record<string, any> }) => {
    expect(answer.isError).toBe(true);
    expect(answer.json.error).toMatchObject({ code: "TIMED_JOBS_CONFIRMATION_REQUIRED", timedJobs: IDS.map((id) => ({ id })) });
    expect(answer.json.error.message).toContain("confirmTimedJobs");
  };

  it("sees the jobs in the plan, must name them, and starts them only once a person approved exactly that", async () => {
    const p = await withJobs("jobs-agent");
    fine(await p.send("preview", "deploy"));
    const agent = await agentOf(p);
    await deployedBefore(p);
    await silentBuilds(p);
    const plan = (await agent.tool("deploy_plan", {})).json.timedJobs;
    expect(plan.starting.map((j: { id: string }) => j.id)).toEqual(IDS);
    expect(plan.next).toContain("confirmTimedJobs");

    refused(await agent.tool("deploy_apply", {}));
    expect((await p.ok(`/api/projects/${p.project}/approvals?status=pending`)).approvals).toEqual([]);
    const asking = await agent.request(yes);
    expect(asking.summary.timedJobs).toEqual(plan.starting);
    expect((await agent.tool("deploy_apply", { ...yes, approvalId: asking.id })).isError).toBe(true); // nobody approved it yet
    await agent.approve(asking.id);
    refused(await agent.tool("deploy_apply", { approvalId: asking.id }));
    expect(await jobsOn(p)).toBeUndefined();
    expect((await agent.tool("deploy_apply", { ...yes, approvalId: asking.id })).json).toMatchObject({ status: expect.any(String), env: "preview" });
    expect(await jobsOn(p)).toEqual(IDS);
    // They run now: the next plan has nothing to ask.
    expect((await agent.tool("deploy_plan", {})).json.timedJobs).toBeUndefined();
  });

  it("a promotion and a rollback the same way, and an approval from before the jobs were named does not start them", async () => {
    const p = await withJobs("jobs-agent-more");
    fine(await p.send("preview", "deploy"));
    const agent = await agentOf(p);
    const production = { env: "production" };
    const without = await agent.request(production);
    await agent.approve(without.id);
    fine(await p.send("production", "promote"));
    await deployedBefore(p, "production");
    refused(await agent.tool("deploy_apply", { ...production, approvalId: without.id }));
    expect((await agent.tool("deploy_apply", { ...production, ...yes, approvalId: without.id })).isError).toBe(true);
    expect(await jobsOn(p, "production")).toBeUndefined();
    const promotion = await agent.request({ ...production, ...yes });
    expect(promotion.summary.timedJobs.map((j: { id: string }) => j.id)).toEqual(IDS);
    await agent.approve(promotion.id);
    expect((await agent.tool("deploy_apply", { ...production, ...yes, approvalId: promotion.id })).isError).toBe(false);
    expect(await jobsOn(p, "production")).toEqual(IDS);

    const rollbackTo = (await p.ok(`/api/projects/${p.project}/environments/preview/deployments`)).deployments[0].deployId as string;
    await change(p, "extras");
    fine(await p.send("preview", "deploy"));
    await deployedBefore(p);
    expect((await agent.tool("deploy_plan", { rollbackTo })).json.timedJobs.starting.map((j: { id: string }) => j.id)).toEqual(IDS);
    refused(await agent.tool("deploy_apply", { rollbackTo }));
    const back = await agent.request({ rollbackTo, ...yes });
    expect(back.summary.timedJobs.map((j: { id: string }) => j.id)).toEqual(IDS);
    await agent.approve(back.id);
    expect((await agent.tool("deploy_apply", { rollbackTo, ...yes, approvalId: back.id })).isError).toBe(false);
    expect(await jobsOn(p)).toEqual(IDS);
  });
});

it("a move asks once for the jobs that are new in either environment, and that answer is enough for both", () => {
  const job = (id: string) => ({ id, does: id });
  const preview = { timedJobs: { jobs: [job("a")], confirm: true, inBuild: ["a", "b", "c"] } };
  const production = { timedJobs: { jobs: [job("b")], confirm: true, inBuild: ["a", "b", "c"] } };
  const both = timedJobsOfAll([preview, production]);
  expect(both.timedJobs?.jobs.map((j) => j.id)).toEqual(["a", "b"]);
  for (const plan of [both, preview, production]) expect(timedJobsRefusal(plan, ["a", "b"])).toBeNull();
  expect(timedJobsRefusal(both, ["a"])?.status).toBe(422);
  expect(timedJobsRefusal(preview, ["a", "x"])?.status).toBe(422);
  expect(timedJobsOfAll([{}, {}])).toEqual({});
});

it("the list comes from the build, and a build that has jobs always has a list", () => {
  expect(timedJobsOf({ "src/index.ts": "export default app;" })).toEqual([]);
  expect(timedJobsOf({ "src/index.ts": "async function scheduled(" })).toEqual([]);
  expect(timedJobsOf({ "src/index.ts": "scheduled.skipsMissedSlots = true;" }).map((j) => j.id)).toEqual(["app/timed-jobs", "app/run-retention"]);
});
