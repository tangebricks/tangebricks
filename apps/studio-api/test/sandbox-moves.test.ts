// Story 14.56: moving and running a sandbox never uses another account than the one named, and never loses a deploy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { getStudioFakeControlPlane } from "../src/deploy-client.ts";
import { getStudioSandboxPlatform } from "../src/studio-sandbox-platform.ts";
import { pruneExpiredSandboxes } from "../src/sandbox-prune.ts";
import { before } from "./before-statement.ts";
import { appWithPlaceholderExecutors as studioApp } from "./placeholder-executors.ts";
import { TEST_ENV, cronWorkflow, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());
afterEach(() => {
  vi.restoreAllMocks();
  TEST_ENV.STUDIO_DB = studioDb as typeof TEST_ENV.STUDIO_DB;
});

type Project = Awaited<ReturnType<typeof startProject>>;
const DAY = 24 * 60 * 60_000;
const at = (p: Project, action: string) => `/api/projects/${p.project}/sandbox/${action}`;
const run = (p: Project, body: object = {}) => p.ok(at(p, "deploy"), body);
const move = (p: Project, body: object = {}, as?: string) => p.call(at(p, "promote-to-byoc"), body, as);
const sandboxes = async (p: Project) =>
  (
    await studioDb
      .prepare("SELECT sandbox_id, status, build_hash, deployed_rev, created_at, expires_at FROM studio_sandboxes WHERE project_id = ? ORDER BY sandbox_id")
      .bind(p.project)
      .all<{ sandbox_id: string; status: string; build_hash: string; deployed_rev: number; created_at: string; expires_at: string }>()
  ).results!;
const count = async (p: Project, table: string) =>
  (await studioDb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).bind(p.project).first<{ n: number }>())!.n;
const lastMove = async (p: Project) => {
  const row = await studioDb
    .prepare("SELECT details_json FROM studio_audit_logs WHERE project_id = ? AND action = 'sandbox.promote_to_byoc' ORDER BY rowid DESC LIMIT 1")
    .bind(p.project)
    .first<{ details_json: string }>();
  return JSON.parse(row!.details_json);
};
const connected = async (p: Project) =>
  (
    await studioDb
      .prepare("SELECT env_name, account_id, token_ref, deployed_rev FROM project_environments WHERE project_id = ? ORDER BY env_name")
      .bind(p.project)
      .all()
  ).results!;
const tokenOf = async (p: Project) =>
  (await studioDb.prepare("SELECT token_ref FROM deploy_tokens WHERE org_id = ?").bind(p.orgId).first<{ token_ref: string }>())!.token_ref;
const agentOf = async (p: Project) =>
  (await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { clientName: "agent", projectId: p.project, scopes: ["read", "edit", "deploy"] })).token as string;
const runs = (sandboxId: string) => getStudioSandboxPlatform().getDatabase(sandboxId) !== null;
/** Runs once, when the app is uploaded to the account. */
const duringUpload = async (p: Project, then: () => Promise<unknown>) => {
  const [{ account_id }] = (await connected(p)) as [{ account_id: string }];
  const fake = getStudioFakeControlPlane(account_id, TEST_ENV);
  const put = fake.putScript.bind(fake);
  vi.spyOn(fake, "putScript").mockImplementationOnce(async (...args) => {
    await then();
    return put(...args);
  });
};

describe("a move that names a saved token", () => {
  it("is refused when the organization has no such token, in the same words when another one has it, and nothing is written", async () => {
    const other = await startProject("move-token-other");
    const p = await startProject("move-token");
    await run(p);
    const agent = await agentOf(p);
    const was = await connected(p);
    const answers = [];
    for (const tokenRef of ["tok_nowhere", await tokenOf(other)]) {
      for (const as of [undefined, agent]) answers.push(await move(p, { tokenRef }, as));
      // A token that comes along does not make up for it.
      answers.push(await move(p, { tokenRef, token: `cf_scoped_valid_token_second_${p.project}_least_privilege` }));
    }
    for (const answer of answers) {
      expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(404);
      expect(answer.body).toEqual(answers[0]!.body);
    }
    expect(answers[0]!.body.error.code).toBe("TOKEN_NOT_FOUND");
    expect(await connected(p)).toEqual(was);
    expect(await count(p, "deployments")).toBe(0);
    expect(await count(p, "studio_approval_requests")).toBe(0);
    expect((await studioDb.prepare("SELECT COUNT(*) AS n FROM deploy_tokens WHERE org_id = ?").bind(p.orgId).first<{ n: number }>())!.n).toBe(1);
    expect((await sandboxes(p))[0]!.status).toBe("active");
  });

  it("goes to that token's account when it is the organization's own", async () => {
    const p = await startProject("move-token-own");
    await run(p);
    const tokenRef = await tokenOf(p);
    const moved = await move(p, { tokenRef });
    expect(moved.status, JSON.stringify(moved.body).slice(0, 300)).toBe(200);
    expect(moved.body).toMatchObject({ oldSandboxDestroyed: true });
    expect(moved.body.sandboxKept).toBeUndefined();
    const [row] = await sandboxes(p);
    expect(row!.status).toBe("promoted");
    expect(runs(row!.sandbox_id)).toBe(false);
    // What held the sandbox while it was removed is gone.
    expect((await studioDb.prepare("SELECT COUNT(*) AS n FROM sandbox_deploys WHERE project_id = ? AND status = 'running'").bind(p.project).first<{ n: number }>())!.n).toBe(0); // prettier-ignore
  });
});

describe("a move that names another account than it would go to", () => {
  const OTHER = "d4e5f60718293a4b5c6d7e8f90a1b2c3";
  it("is refused, with the connected account, a saved token or a new token", async () => {
    const p = await startProject("move-account");
    await run(p);
    const was = await connected(p);
    const tokenRef = await tokenOf(p);
    for (const body of [{ accountId: OTHER }, { tokenRef, accountId: OTHER }, { tokenRef, token: `cf_valid_token_other_${p.project}`, accountId: OTHER }]) {
      const answer = await move(p, body);
      expect(answer.status, JSON.stringify(answer.body).slice(0, 300)).toBe(409);
      expect(answer.body.error.code).toBe("TOKEN_ACCOUNT_MISMATCH");
    }
    expect(await connected(p)).toEqual(was);
    expect(await count(p, "deployments")).toBe(0);
    expect((await move(p, { accountId: (was[0] as { account_id: string }).account_id })).status).toBe(200);
  });
});

describe("a deploy to the sandbox while it moves", () => {
  it.each([
    ["another revision", true],
    ["the same build again", false],
  ])("that ends before the move does keeps the sandbox: %s", async (_what, edited) => {
    const p = await startProject("move-meanwhile");
    await run(p);
    const [was] = await sandboxes(p);
    await duringUpload(p, async () => {
      if (edited)
        await p.edit({ type: "add_entity", entity: { name: "tasks", workspaceScoped: true, fields: [{ name: "a", type: "text", required: false }] } });
      await run(p);
    });
    const moved = await move(p);
    expect(moved.status, JSON.stringify(moved.body).slice(0, 300)).toBe(200);
    expect(moved.body).toMatchObject({ ok: true, sandboxDestroyed: false, oldSandboxDestroyed: false, sandboxKept: "newer_deploy" });
    expect(await lastMove(p)).toMatchObject({ sandboxDestroyed: false, sandboxKept: "newer_deploy" });
    const [now] = await sandboxes(p);
    expect(now!.status).toBe("active");
    expect(now!.build_hash === was!.build_hash).toBe(!edited);
    expect(runs(now!.sandbox_id)).toBe(true);
  });

  it("that still runs when the move ends keeps it too", async () => {
    const p = await startProject("move-running");
    await run(p);
    const { sandbox_id } = (await sandboxes(p))[0]!;
    await duringUpload(p, () =>
      studioDb
        .prepare("INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at) VALUES (?, ?, ?, 'preview', 'running', ?)")
        .bind(`sbxdep_${p.project}`, p.project, sandbox_id, new Date().toISOString())
        .run(),
    );
    const moved = await move(p);
    expect(moved.body).toMatchObject({ ok: true, sandboxDestroyed: false, sandboxKept: "newer_deploy" });
    expect((await sandboxes(p))[0]!.status).toBe("active");
    expect(runs(sandbox_id)).toBe(true);
  });

  it("does not start while the sandbox is being removed", async () => {
    const p = await startProject("move-removing");
    await run(p);
    const platform = getStudioSandboxPlatform();
    const destroy = platform.destroySandbox.bind(platform);
    let meanwhile: Awaited<ReturnType<Project["call"]>> | undefined;
    vi.spyOn(platform, "destroySandbox").mockImplementationOnce((async (...args: Parameters<typeof destroy>) => {
      meanwhile = await p.call(at(p, "deploy"), {});
      return destroy(...args);
    }) as never);
    expect((await move(p)).body).toMatchObject({ ok: true, sandboxDestroyed: true });
    expect(meanwhile).toMatchObject({ status: 409, body: { error: { code: "SANDBOX_DEPLOY_RUNNING" } } });
    await run(p);
    expect((await sandboxes(p))[0]!.status).toBe("active");
  });

  it("can start again after the sandbox could not be removed", async () => {
    const p = await startProject("move-not-removed");
    await run(p);
    vi.spyOn(getStudioSandboxPlatform(), "destroySandbox").mockImplementationOnce(() => {
      throw new Error("no answer");
    });
    const moved = await move(p);
    expect(moved.body).toMatchObject({ ok: true, sandboxDestroyed: false, notRecorded: true });
    expect(moved.body.sandboxKept).toBeUndefined();
    await run(p);
  });
});

describe("which sandbox moves", () => {
  it("one that moved already does not move again over a newer app; one that ended still can", async () => {
    const p = await startProject("move-twice");
    await run(p);
    expect((await move(p)).status).toBe(200);
    // No table changes, which would stop the move anyway.
    await p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
    expect((await p.ship("preview")).status).toBe(200);
    const live = await p.recorded("preview");
    const again = await move(p);
    expect(again.status, JSON.stringify(again.body).slice(0, 300)).toBe(409);
    expect(again.body.error.code).toBe("SANDBOX_ALREADY_MOVED");
    expect((await p.recorded("preview")).buildHash).toBe(live.buildHash);

    await run(p);
    await studioDb.prepare("UPDATE studio_sandboxes SET status = 'expired' WHERE project_id = ?").bind(p.project).run();
    expect((await move(p)).status).toBe(200);
  });

  it("one that another move took meanwhile does not go over the newer app", async () => {
    const p = await startProject("move-two");
    await run(p);
    let live = "";
    // While this move plans, another one ends and a newer app is deployed.
    TEST_ENV.STUDIO_DB = before(/SELECT revision, semantic_hash FROM builds/, async () => {
      TEST_ENV.STUDIO_DB = studioDb as typeof TEST_ENV.STUDIO_DB;
      expect((await move(p)).status).toBe(200);
      await p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
      expect((await p.ship("preview")).status).toBe(200);
      live = (await p.recorded("preview")).buildHash;
    }).STUDIO_DB;
    const second = await move(p);
    expect(second.status, JSON.stringify(second.body).slice(0, 300)).toBe(409);
    expect(second.body.error.code).toBe("SANDBOX_ALREADY_MOVED");
    expect((await p.recorded("preview")).buildHash).toBe(live);
  });

  it("an older one is moved over what was moved last only when the request says what it runs", async () => {
    const p = await startProject("move-older");
    const older = await run(p, { sandboxId: `a-${p.project}`.slice(0, 60) });
    await p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
    await run(p, { sandboxId: `b-${p.project}`.slice(0, 60) });
    expect((await move(p)).status).toBe(200);
    const live = await p.recorded("preview");
    for (const as of [undefined, await agentOf(p)]) {
      const again = await move(p, {}, as);
      expect([again.status, again.body.error?.code], JSON.stringify(again.body).slice(0, 300)).toEqual([409, "SANDBOX_OLDER_THAN_MOVED"]);
    }
    expect(await count(p, "studio_approval_requests")).toBe(0);
    expect((await p.recorded("preview")).buildHash).toBe(live.buildHash);
    expect((await move(p, { shown: { buildHash: older.buildHash } })).status).toBe(200);
  });

  it("an older one stays older after the moved one was deployed again and has ended", async () => {
    const p = await startProject("move-older-ended");
    const older = await run(p, { sandboxId: `a-${p.project}`.slice(0, 60) });
    await p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
    const newer = `b-${p.project}`.slice(0, 60);
    await run(p, { sandboxId: newer });
    expect((await move(p)).status).toBe(200);
    await run(p, { sandboxId: newer });
    await studioDb.prepare("UPDATE studio_sandboxes SET status = 'expired', destroyed_at = ? WHERE sandbox_id = ?").bind(new Date().toISOString(), newer).run();
    const again = await move(p);
    expect([again.status, again.body.error?.code], JSON.stringify(again.body).slice(0, 300)).toEqual([409, "SANDBOX_OLDER_THAN_MOVED"]);
    expect((await move(p, { shown: { buildHash: older.buildHash } })).status).toBe(200);
  });

  it("an older one that was deployed again since the last move needs no such word", async () => {
    const p = await startProject("move-older-again");
    const sandboxId = `a-${p.project}`.slice(0, 60);
    await run(p, { sandboxId });
    await run(p, { sandboxId: `b-${p.project}`.slice(0, 60) });
    expect((await move(p)).status).toBe(200);
    await p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
    await run(p, { sandboxId });
    const moved = await move(p);
    expect(moved.status, JSON.stringify(moved.body).slice(0, 300)).toBe(200);
  });

  it("the newest is the one made last, and a sandbox that is made again counts from then", async () => {
    const p = await startProject("newest");
    const first = `a-${p.project}`.slice(0, 60);
    const second = `b-${p.project}`.slice(0, 60);
    await run(p, { sandboxId: second });
    await run(p, { sandboxId: first });
    const shown = async () => (await p.call(`/api/projects/${p.project}/sandbox`)).body.sandbox.sandboxId;
    expect(await shown()).toBe(first);
    const [a, b] = await sandboxes(p);
    expect(a!.created_at > b!.created_at).toBe(true);
    // A deploy that names none goes there, and an active one keeps the day it was made.
    expect((await run(p)).sandboxId).toBe(first);
    expect((await sandboxes(p))[0]!.created_at).toBe(a!.created_at);

    await studioDb.prepare("UPDATE studio_sandboxes SET status = 'expired' WHERE sandbox_id = ?").bind(second).run();
    const again = await run(p, { sandboxId: second });
    expect((await sandboxes(p))[1]!.created_at).toBe(again.createdAt);
    expect(await shown()).toBe(second);
  });
});

describe("what a sandbox deploy builds", () => {
  it("a saved build that Studio no longer uses is made again, and the newest one is reused", async () => {
    const p = await startProject("sandbox-outdated");
    const fresh = (await run(p)).buildHash;
    // The check as it was before story 14.15 (outdated-build.test.ts).
    const old = `import entities from "./entities.json";
      const res = await Promise.race([query, timeout]);
        } else if (applied.get(key(m.name)) && applied.get(key(m.name)) !== m.sha256) {
          mismatched.push(m.name);
        }
`;
    await studioDb
      .prepare(
        "UPDATE builds SET build_hash = ?2, bundle_code = ?1, files_json = json_set(files_json, '$.\"src/index.ts\"', ?1), created_at = '2026-01-01 00:00:00' WHERE build_hash = ?3",
      )
      .bind(old, `old-${p.project}`, fresh)
      .run();
    expect(await run(p)).toMatchObject({ buildHash: fresh, reusedCachedBuild: false });
    expect(await run(p)).toMatchObject({ buildHash: fresh, reusedCachedBuild: true });
  });

  it("a revision that cannot be built does not take the place of a running app; without one it still gets a sandbox", async () => {
    const p = await startProject("sandbox-unbuildable");
    const built = await run(p);
    await p.edit({ type: "remove_brick", brickId: "multi-workspace" });
    const refused = await p.call(at(p, "deploy"), {});
    expect(refused.status, JSON.stringify(refused.body).slice(0, 300)).toBe(422);
    expect(refused.body.error.code).toBe("ASSEMBLE_FAILED");
    expect((await sandboxes(p)).map((s) => [s.status, s.build_hash])).toEqual([["active", built.buildHash]]);
    expect((await p.call(at(p, "deploy"), { sandboxId: `other-${p.project}`.slice(0, 60) })).status).toBe(422);
    // The refused deploy holds nothing.
    expect((await p.call(at(p, "deploy"), {})).body.error.code).toBe("ASSEMBLE_FAILED");

    // One whose days are over runs nothing.
    await studioDb.prepare("UPDATE studio_sandboxes SET expires_at = '2026-01-01T00:00:00.000Z' WHERE project_id = ?").bind(p.project).run();
    expect((await p.call(at(p, "deploy"), {})).status).toBe(200);

    // A new, empty project cannot be built either: its first sandbox answers for it, again and again.
    const empty = `empty-${crypto.randomUUID().slice(0, 8)}`;
    await p.ok(`/api/orgs/${p.orgId}/projects`, { project: empty });
    for (let i = 0; i < 2; i += 1) expect((await p.ok(`/api/projects/${empty}/sandbox/deploy`, {})).ok).toBe(true);
  });
});

describe("a body that does not fit", () => {
  it.each(["deploy", "promote-to-byoc"])("sandbox %s refuses it by the name of the field, after the access check", async (action) => {
    const p = await startProject("sandbox-body");
    await run(p);
    const deploys = await count(p, "sandbox_deploys");
    const raw = async (body: string, as = p.token) => {
      const res = await studioApp.fetch(
        new Request(`https://example.test${at(p, action)}`, {
          method: "POST",
          headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
          body,
        }),
        TEST_ENV,
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    for (const [field, body] of [
      ["body", '{"approvalId": '],
      ["body", "[]"],
      ["approvalId", '{"approvalId":""}'],
    ] as const) {
      const answer = await raw(body);
      expect(answer.status, `${body}: ${JSON.stringify(answer.body).slice(0, 300)}`).toBe(400);
      expect(answer.body.error).toMatchObject({ code: "INVALID_DEPLOY_BODY", fields: [field] });
    }
    const stranger = await startProject("sandbox-body-other");
    const denied = await raw('{"approvalId":""}', stranger.token);
    expect(denied.status).toBeGreaterThanOrEqual(403);
    expect(denied.body.error.code).not.toBe("INVALID_DEPLOY_BODY");
    expect(await count(p, "sandbox_deploys")).toBe(deploys);
    expect(await count(p, "deployments")).toBe(0);
    expect((await raw("")).status).toBe(200);
  });
});

describe("removing sandboxes that ended", () => {
  it("goes on after one that fails, says how many did, and tries them again", async () => {
    const [a, b, c] = [await startProject("prune-a"), await startProject("prune-b"), await startProject("prune-c")];
    for (const p of [a, b, c]) await run(p);
    const platform = getStudioSandboxPlatform();
    const destroy = platform.destroySandbox.bind(platform);
    const [failing] = await sandboxes(a);
    const spy = vi.spyOn(platform, "destroySandbox").mockImplementation(((space: string, id: string) => {
      if (id === failing!.sandbox_id) throw new Error("no answer");
      return destroy(space, id);
    }) as never);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.now() + 8 * DAY;
    const first = await pruneExpiredSandboxes(studioDb, { now, platform: () => platform });
    expect(first).toMatchObject({ ok: false, failedCount: 1, failedSandboxIds: [failing!.sandbox_id] });
    expect(first.prunedProjects).toEqual(expect.arrayContaining([b.project, c.project]));
    expect(said.mock.calls.flat().join(" ")).toMatch(/1 expired sandbox/);
    expect((await sandboxes(a))[0]!.status).toBe("active");
    for (const p of [b, c]) expect((await sandboxes(p))[0]!.status).toBe("expired");

    spy.mockRestore();
    expect(await pruneExpiredSandboxes(studioDb, { now, platform: () => platform })).toMatchObject({
      ok: true,
      failedCount: 0,
      prunedSandboxIds: [failing!.sandbox_id],
    });
  });

  it("a removal that could not be logged is still a removal, and a time out of range is not used", async () => {
    const p = await startProject("prune-log");
    await run(p);
    TEST_ENV.STUDIO_DB = before(/INSERT INTO studio_audit_logs/, () => Promise.reject(new Error("D1 is away"))).STUDIO_DB;
    const pruned = await pruneExpiredSandboxes(TEST_ENV.STUDIO_DB, { now: Date.now() + 8 * DAY, platform: getStudioSandboxPlatform() });
    expect(pruned).toMatchObject({ ok: true, failedCount: 0, notRecorded: true, prunedProjects: [p.project] });
    expect(await pruneExpiredSandboxes(studioDb, { now: 1e300, platform: getStudioSandboxPlatform() })).toMatchObject({ ok: true, prunedCount: 0 });
  });
});

describe("a deploy that is recorded", () => {
  it.each([
    ["preview", /FROM deployment_steps\s+WHERE deploy_id = \?/],
    ["production", /FROM deployment_steps\s+WHERE deploy_id = \?/],
  ] as const)("to %s answers that it is done, although reading the environment again fails", async (envName, read) => {
    const p = await startProject("after-deploy");
    if (envName === "production") expect((await p.ship("preview")).status).toBe(200);
    TEST_ENV.STUDIO_DB = before(read, () => Promise.reject(new Error("D1 is away"))).STUDIO_DB;
    const done = await p.ship(envName);
    expect(done.status, JSON.stringify(done.body).slice(0, 300)).toBe(200);
    expect(done.body).toMatchObject({ ok: true, envName });
    expect(done.body.environment).toBeUndefined();
    expect(done.body.status).toBe("deployed");
    expect((await p.recorded(envName)).rev).toBe(done.body.revision);
  });

  it.each(["the deploy's own", "the move's last"])("a move answers that it is done as well: %s read fails", async (which) => {
    const p = await startProject("after-move");
    await run(p);
    const away = () => Promise.reject(new Error("D1 is away"));
    if (which === "the deploy's own") TEST_ENV.STUDIO_DB = before(/FROM deployment_steps\s+WHERE deploy_id = \?/, away).STUDIO_DB;
    else {
      // Every read of the environments fails once the sandbox is gone.
      const platform = getStudioSandboxPlatform();
      const destroy = platform.destroySandbox.bind(platform);
      vi.spyOn(platform, "destroySandbox").mockImplementationOnce(((space: string, id: string) => {
        const db = studioDb as unknown as { prepare: (sql: string) => unknown };
        const prepare = db.prepare.bind(db);
        vi.spyOn(db, "prepare").mockImplementation((sql) => {
          if (/SELECT[^]*FROM project_environments/.test(sql)) throw new Error("D1 is away");
          return prepare(sql);
        });
        return destroy(space, id);
      }) as never);
    }
    const moved = await move(p);
    expect(moved.status, JSON.stringify(moved.body).slice(0, 300)).toBe(200);
    expect(moved.body).toMatchObject({ ok: true, oldSandboxDestroyed: true });
  });
});

describe("an agent's approved sandbox deploy that fails", () => {
  it.each([
    ["before it changed anything", "ensureDatabase", "approved"],
    ["after the app was uploaded", "putSecret", "consumed"],
  ] as const)("%s", async (_when, method, status) => {
    const p = await startProject("approval-spent");
    await run(p);
    await p.edit({ type: "add_entity", entity: { name: "tasks", workspaceScoped: true, fields: [{ name: "a", type: "text", required: false }] } });
    const agent = await agentOf(p);
    const body = { secrets: { NEW_ONE: "a-value" } };
    const asked = await p.call(at(p, "deploy"), body, agent);
    const approvalId = asked.body.error.approvalId as string;
    await p.ok(`/api/projects/${p.project}/approvals/${approvalId}/approve`, {});
    vi.spyOn(getStudioSandboxPlatform(), method).mockImplementationOnce(() => {
      throw new Error("no answer");
    });
    expect((await p.call(at(p, "deploy"), { ...body, approvalId }, agent)).status).toBe(500);
    const row = await studioDb.prepare("SELECT status FROM studio_approval_requests WHERE id = ?").bind(approvalId).first<{ status: string }>();
    expect(row!.status).toBe(status);
  });
});
