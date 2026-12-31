import { describe, expect, test, vi } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { secretDeclarations } from "@tangebricks/assembler";
import { ACCOUNT, PROJECT, WORKER, studioWithApp } from "./after-failure-studio.ts";
import type { Answer } from "./after-failure-studio.ts";
import { claimEnvironment } from "../src/deploy/environment-claim.ts";
import type { PersistedDeployedState } from "../src/deploy/deployed-state.ts";
import { secretValueHashes } from "../src/deploy-secrets.ts";
import { failRealDeploy } from "../src/deploy/real-deploy.ts";
import { RESERVED_SECRET_NAMES } from "../src/reserved-secret-names.ts";
import { STARTER_TEMPLATES } from "../src/templates.ts";
import { listProjectDeployEnvironments } from "../src/security/token-vault.ts";

// Story 14.45: a deploy or rollback that stops at any point, or is overtaken by another one, and what the next one does.

type Studio = Awaited<ReturnType<typeof studioWithApp>>;
const code = (answer: Answer) => answer.body.error?.code;

/** A deployed app with two secrets, then a change to its code and to every secret, not deployed yet. */
async function changedApp() {
  const s = await studioWithApp();
  await s.store("cred_kept", "kept-old");
  await s.store("cred_gone", "gone-value");
  await s.store("cred_new", "new-value");
  await s.ok(s.bind("KEPT_KEY", "cred_kept"));
  await s.ok(s.bind("GONE_KEY", "cred_gone"));
  await s.ok(s.deploy());
  s.control.code = "v2";
  await s.store("cred_kept", "kept-new");
  await s.ok(s.unbind("GONE_KEY"));
  await s.ok(s.bind("NEW_KEY", "cred_new"));
  return s;
}

const workflow = {
  opId: "op_wf",
  type: "add_workflow",
  workflow: {
    id: "wf_alert",
    name: "Alert",
    trigger: "core.brick_event",
    nodes: [
      { id: "trig", type: "core.brick_event", label: "Balance changed", data: {} },
      { id: "check", type: "core.if", label: "Below", data: { field: "balance", operator: "lt", value: 50 } },
    ],
    edges: [{ id: "e1", source: "trig", sourceHandle: "out", target: "check", targetHandle: "in" }],
  },
};
let change = 0;
const threshold = (s: Studio, value: number) =>
  s.ops([{ opId: `op_thr_${(change += 1)}`, type: "update_node", workflowId: "wf_alert", nodeId: "check", data: { field: "balance", operator: "lt", value } }]);
/** The compared number in the graph the app's database holds. */
const stored = (graphs: string) => graphs.match(/value[^0-9]+(\d+)/)?.[1];

/** The nth request from now that is not a GET fails. */
function failAt(s: Studio, n: number, lost: boolean): () => boolean {
  let seen = 0;
  let hit = false;
  const when = (method: string) => {
    if (method === "GET" || hit) return false;
    seen += 1;
    return (hit = seen === n);
  };
  s.fake.fail(lost ? { when, respond: "network-error", afterHandling: true } : { when, respond: { status: 500 } });
  return () => hit;
}

/** Deploying again without a change does nothing, asks nothing of the app and leaves no mark. */
async function settled(s: Studio) {
  const { checks } = s.control;
  const again = await s.ok(s.deploy());
  expect(again.noChanges, JSON.stringify(again.appliedActions)).toBe(true);
  expect(s.control.checks).toBe(checks);
  expect((await s.recorded()).claim).toBeNull();
}

describe("a deploy that stops at any request", { timeout: 300_000 }, () => {
  test.each([
    { how: "refused", lost: false },
    { how: "done, but the answer lost", lost: true },
  ])("the next one puts the app right ($how)", async ({ lost }) => {
    const s = await studioWithApp();
    for (const ref of ["kept", "gone", "new"]) await s.store(`cred_${ref}`, `${ref}-old`);
    await s.ok(s.bind("KEPT_KEY", "cred_kept"));
    await s.ok(s.ops([workflow]));
    let stops = 0;
    for (let n = 1; ; n += 1) {
      s.control.code = `before ${n}`;
      await s.ok(s.bind("GONE_KEY", "cred_gone"));
      await s.ok(s.deploy());
      const graphs = await s.graphs();

      s.control.code = `after ${n}`;
      await s.store("cred_kept", "kept-new");
      await s.ok(s.unbind("GONE_KEY"));
      await s.ok(s.bind("NEW_KEY", "cred_new"));
      await s.ok(threshold(s, 99));
      const { deploys } = await s.recorded();
      const hit = failAt(s, n, lost);
      const first = await s.deploy();
      s.fake.clearFaults();
      const at = `request ${n}: ${JSON.stringify(first.body).slice(0, 300)}`;
      if (first.status !== 200) {
        stops += 1;
        expect((await s.recorded()).deploys, at).toBe(deploys);
      }
      // What was chosen changes again: back to the old value and the old workflow, and the new secret is not wanted any more.
      await s.store("cred_kept", "kept-old");
      await s.ok(s.unbind("NEW_KEY"));
      await s.ok(threshold(s, 50));
      const { checks } = s.control;
      await s.ok(s.deploy());
      expect(s.control.checks, at).toBeGreaterThan(checks);
      expect([s.fake.secretOf(WORKER, "KEPT_KEY"), s.fake.secretOf(WORKER, "GONE_KEY"), s.fake.secretOf(WORKER, "NEW_KEY")], at).toEqual([
        "kept-old",
        undefined,
        undefined,
      ]);
      expect(stored(await s.graphs()), at).toEqual(stored(graphs));
      await settled(s);
      if (!hit()) break;
    }
    expect(stops).toBeGreaterThan(3);
  });

  test("its result can't be saved: the next one sends and checks everything again", async () => {
    const s = await changedApp();
    const { deploys } = await s.recorded();
    await s.db.prepare("CREATE TRIGGER no_history BEFORE INSERT ON deployments BEGIN SELECT RAISE(ABORT, 'full'); END").run();
    expect(code(await s.deploy())).toBe("DEPLOYMENT_SAVE_FAILED");
    await s.db.prepare("DROP TRIGGER no_history").run();
    expect(await s.recorded()).toMatchObject({ deploys, claim: { lease_until: null } });
    await s.store("cred_kept", "kept-old");
    const { checks } = s.control;
    await s.ok(s.deploy());
    expect(s.control.checks).toBeGreaterThan(checks);
    expect(s.fake.secretOf(WORKER, "KEPT_KEY")).toBe("kept-old");
    await settled(s);
  });

  test("the mark can't be saved: nothing is written to Cloudflare", async () => {
    const s = await changedApp();
    await s.db.prepare("CREATE TRIGGER no_mark BEFORE UPDATE ON environment_deploy_claims BEGIN SELECT RAISE(ABORT, 'full'); END").run();
    const uploads = () => s.fake.requests.filter((r) => r.method === "PUT").length;
    const before = uploads();
    expect(code(await s.deploy())).toBe("DEPLOY_STATE_NOT_SAVED");
    expect(uploads()).toBe(before);
    await s.db.prepare("DROP TRIGGER no_mark").run();
    await s.db.prepare("UPDATE environment_deploy_claims SET lease_until = '2020-01-01T00:00:00.000Z'").run();
    await s.ok(s.deploy());
    await settled(s);
  });

  test("a failed deploy of an older Studio, which left no mark, is checked too", async () => {
    const s = await changedApp();
    s.control.healthy = false;
    expect(code(await s.deploy())).toBe("SMOKE_CHECK_FAILED");
    await s.db.prepare("DELETE FROM environment_deploy_claims").run();
    expect(code(await s.deploy())).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    await s.ok(s.deploy());
    await settled(s);
  });

  test("the plan says so until a deploy passes", async () => {
    const s = await changedApp();
    expect((await s.ok(s.plan())).lastDeployDidNotPass).toBeUndefined();
    s.control.healthy = false;
    await s.deploy();
    expect((await s.ok(s.plan())).lastDeployDidNotPass).toEqual({ since: expect.any(String) });
    s.control.healthy = true;
    await s.ok(s.deploy());
    expect((await s.ok(s.plan())).lastDeployDidNotPass).toBeUndefined();
  });

  test("a deploy with nothing to do writes nothing to Cloudflare", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    s.fake.fail({ when: (method, path) => method !== "GET" && !path.endsWith("/query"), respond: { status: 500 } });
    await settled(s);
  });

  test("a promotion ships the build that passed on Preview, not the one that failed there", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    const passed = (await s.ok(s.plan("production"))).shown;
    await s.ok(s.ops([{ opId: "op_audit", type: "enable_brick", brickId: "audit-trail", config: {} }]));
    s.control.code = "v2";
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    s.control.healthy = true;
    expect((await s.ok(s.plan("production"))).shown).toEqual(passed);
  });
});

describe("a rollback next to a failed deploy", { timeout: 120_000 }, () => {
  test("after a failed deploy it puts the app back, and the next deploy removes what that one added", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    s.control.code = "v3";
    await s.store("cred_extra", "extra-value");
    await s.ok(s.bind("EXTRA_KEY", "cred_extra"));
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    expect(s.fake.secretOf(WORKER, "EXTRA_KEY")).toBe("extra-value");
    s.control.healthy = true;
    s.control.code = "v1";
    await s.ok(s.rollback());
    expect((await s.recorded()).claim).toBeNull();
    await s.ok(s.unbind("EXTRA_KEY"));
    s.control.code = "v3";
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "EXTRA_KEY")).toBeUndefined();
    await settled(s);
  });

  test.each([false, true])("one that stops at any request: the next deploy puts the app right (answer lost: %s)", async (lost) => {
    const s = await changedApp();
    let marks = 0;
    for (let n = 1; ; n += 1) {
      await s.store("cred_new", "new-value");
      s.control.code = `first ${n}`;
      await s.ok(s.deploy());
      s.control.code = `second ${n}`;
      await s.ok(s.deploy());
      await s.store("cred_new", "new-again");
      const { deploys } = await s.recorded();
      s.control.code = `first ${n}`;
      const hit = failAt(s, n, lost);
      const first = await s.rollback();
      s.fake.clearFaults();
      const after = await s.recorded();
      if (first.status !== 200) expect(after.deploys, `request ${n}`).toBe(deploys);
      expect(after.claim?.lease_until ?? null, `request ${n}`).toBeNull();
      if (after.claim) marks += 1;
      await s.store("cred_new", "new-value");
      s.control.code = `second ${n}`;
      await s.ok(s.deploy());
      expect(s.fake.secretOf(WORKER, "NEW_KEY"), `request ${n}`).toBe("new-value");
      await settled(s);
      if (!hit()) break;
    }
    expect(marks).toBeGreaterThan(1);
  });

  test("its review counts the migrations a failed deploy ran, and a failed deploy after the review stops it", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    // Not only additive: its SQL is on record since story 14.15, and one that only adds lets the rollback run.
    const migrations = [{ name: "0900_extra.sql", sql: "CREATE TABLE extra (id TEXT PRIMARY KEY);\nCREATE UNIQUE INDEX extra_idx ON extra(id);" }];
    s.control.code = "v3";
    s.control.healthy = false;
    expect((await s.deploy("preview", { migrations })).status).toBe(502);
    s.control.healthy = true;
    const { deploys } = await s.recorded();
    const refused = await s.rollback();
    expect(code(refused), JSON.stringify(refused.body).slice(0, 300)).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
    expect((await s.recorded()).deploys).toBe(deploys);
    s.fake.fail({ when: (method, path) => method === "POST" && path.endsWith("/query"), respond: { status: 500 } });
    expect(code(await s.rollback(1, { dryRun: true }))).toBe("ENVIRONMENT_STATE_UNKNOWN");
    s.fake.clearFaults();
  });

  test("a deploy that ran a migration and failed after its review stops it before anything is written", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    s.control.code = "v1";
    let writes = 0;
    s.beforeClaim(async () => {
      s.control.healthy = false;
      s.control.code = "v3";
      expect((await s.deploy("preview", { migrations: [{ name: "0900_extra.sql", sql: "CREATE TABLE extra (id TEXT PRIMARY KEY);" }] })).status).toBe(502);
      s.control.healthy = true;
      writes = s.fake.requests.filter((r) => r.method === "PUT").length;
    });
    expect(code(await s.rollback())).toBe("ENVIRONMENT_PLAN_OUTDATED");
    expect(s.fake.requests.filter((r) => r.method === "PUT").length).toBe(writes);
  });

  test("a brick's own additive migration of a failed deploy does not stand in its way", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    await s.ok(s.ops([{ opId: "op_more", type: "enable_brick", brickId: "product-analytics", config: {} }]));
    s.control.code = "v3";
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    s.control.healthy = true;
    s.control.code = "v1";
    await s.ok(s.rollback());
    s.control.code = "v3";
    await s.ok(s.deploy());
    await settled(s);
  });

  test("it does not start while a deploy runs, and a deploy does not start while it runs", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    let other: Answer | undefined;
    const during = (start: () => Promise<Answer>) => {
      s.control.onBundle = async () => {
        s.control.onBundle = async () => {};
        other = await start();
      };
    };
    s.control.code = "v3";
    during(() => s.rollback());
    await s.ok(s.deploy());
    expect(code(other!)).toBe("ENVIRONMENT_DEPLOY_RUNNING");
    during(() => s.deploy());
    await s.ok(s.rollback());
    expect(code(other!)).toBe("ENVIRONMENT_DEPLOY_RUNNING");
  });
});

describe("a deploy that takes longer than its claim", { timeout: 120_000 }, () => {
  const expire = (s: Studio) => s.db.prepare("UPDATE environment_deploy_claims SET lease_until = '2020-01-01T00:00:00.000Z'").run();

  test("overtaken before its first write, it writes nothing", async () => {
    const s = await changedApp();
    let writes = 0;
    s.control.onBundle = async () => {
      s.control.onBundle = async () => {};
      await expire(s);
      await s.ok(s.deploy());
      writes = s.fake.requests.filter((r) => r.method === "PUT").length;
    };
    const { deploys } = await s.recorded();
    s.control.code = "v2";
    const slow = await s.deploy();
    // The other one deployed the same build, so this one may find nothing to write; it is not recorded either way.
    expect(code(slow), JSON.stringify(slow.body).slice(0, 300)).toBe("DEPLOY_TAKEN_OVER");
    expect(s.fake.requests.filter((r) => r.method === "PUT").length).toBe(writes);
    expect((await s.recorded()).deploys).toBe(deploys + 1);
  });

  test("overtaken after it wrote, it does not record its result over the newer one, and the next deploy checks", async () => {
    const s = await changedApp();
    let newer: Answer["body"] | undefined;
    s.control.onCheck = async () => {
      s.control.onCheck = async () => {};
      await expire(s);
      newer = await s.ok(s.deploy());
    };
    const { deploys } = await s.recorded();
    expect(code(await s.deploy())).toBe("DEPLOY_TAKEN_OVER");
    expect((await s.recorded()).deploys).toBe(deploys + 1);
    const last = await s.db.prepare("SELECT deploy_id FROM deployments ORDER BY created_at DESC, rowid DESC").first<{ deploy_id: string }>();
    expect(last?.deploy_id).toBe(newer?.deployId);
    const { checks } = s.control;
    await s.ok(s.deploy());
    expect(s.control.checks).toBeGreaterThan(checks);
    await settled(s);
  });

  test("one planned before another ended is refused and leaves nothing behind", async () => {
    const s = await changedApp();
    const read = async () => (await listProjectDeployEnvironments(s.db, { orgId: s.orgId, projectId: PROJECT })).find((e) => e.envName === "preview")!;
    const planned = await read();
    await s.ok(s.deploy());
    await expect(claimEnvironment(s.db, planned, "dep_late", true)).rejects.toMatchObject({ code: "ENVIRONMENT_PLAN_OUTDATED", status: 409 });
    expect((await s.recorded()).claim).toBeNull();
    const claim = await claimEnvironment(s.db, await read(), "dep_next", true);
    expect(claim.unproven).toBe(false);
    await claim.release();
  });

  test("a project is not deleted while one runs, and its row goes with the project", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    let during: Answer | undefined;
    s.control.code = "v2";
    s.control.onBundle = async () => {
      s.control.onBundle = async () => {};
      during = await s.remove();
    };
    s.control.healthy = false;
    await s.deploy();
    expect(during!.status, JSON.stringify(during!.body)).toBe(409);
    await s.db.prepare("DELETE FROM deployment_steps").run(); // a failed deploy's steps hold off a delete for five minutes
    await s.ok(s.remove());
    expect((await s.recorded()).claim).toBeNull();
  });
});

describe("an environment connected to another account", { timeout: 120_000 }, () => {
  const OTHER = "0123456789abcdef0123456789abcdef";

  test("while a deploy ran, and back: a secret put back to its old value reaches the app", async () => {
    const s = await changedApp();
    s.control.onCheck = async () => {
      s.control.onCheck = async () => {};
      await s.connect(OTHER);
    };
    expect(code(await s.deploy())).toBe("DEPLOYMENT_ACCOUNT_CHANGED");
    await s.connect(ACCOUNT);
    expect(s.fake.secretOf(WORKER, "KEPT_KEY")).toBe("kept-new");
    await s.store("cred_kept", "kept-old");
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "KEPT_KEY")).toBe("kept-old");
    await settled(s);
  });

  test("with a deploy there, and back: what is recorded of the other account is not taken for this one", async () => {
    const s = await changedApp();
    await s.ok(s.deploy());
    // The state a deploy in the other account leaves: the hash of a new value, and no trace of NEW_KEY, unbound there.
    const env = (await listProjectDeployEnvironments(s.db, { orgId: s.orgId, projectId: PROJECT })).find((e) => e.envName === "preview")!;
    const before = env.deployedState as PersistedDeployedState;
    expect(before.accountId).toBe(ACCOUNT);
    // One an older Studio saved says no account: connecting another one writes it down.
    await s.db.prepare("UPDATE project_environments SET deployed_state_json = json_remove(deployed_state_json, '$.accountId')").run();
    await s.connect(OTHER);
    const moved = (await listProjectDeployEnvironments(s.db, { orgId: s.orgId, projectId: PROJECT })).find((e) => e.envName === "preview")!;
    expect(moved.deployedState).toEqual(before);
    await s.connect(ACCOUNT);
    const claim = await claimEnvironment(s.db, { ...env, target: { ...env.target, accountId: OTHER } }, "dep_there", false);
    const there = claim.account(before);
    expect(there).toEqual({ accountId: OTHER, secretsElsewhere: { [ACCOUNT]: Object.keys(before.secretHashes!) } });
    await claim.release();
    await s.store("cred_kept", "kept-there");
    const { NEW_KEY: _gone, ...left } = before.secretHashes!;
    const hashes = await secretValueHashes("after-failure-root-secret-0123456789", PROJECT, "preview", { KEPT_KEY: "kept-there" });
    const state = { ...before, ...there, secretHashes: { ...left, ...hashes } };
    await s.db.prepare("UPDATE project_environments SET deployed_state_json = ? WHERE env_name = 'preview'").bind(JSON.stringify(state)).run();
    await s.ok(s.unbind("NEW_KEY"));
    // A rollback reads this account's database: it does not have the table the record speaks of.
    const there2 = { ...state, appliedMigrations: [...(state.appliedMigrations ?? []), "0900_there.sql"] };
    const save = (value: object) =>
      s.db.prepare("UPDATE project_environments SET deployed_state_json = ? WHERE env_name = 'preview'").bind(JSON.stringify(value)).run();
    await save(there2);
    const review = await s.ok(s.rollback(1, { dryRun: true }));
    expect(JSON.stringify(review)).not.toContain("0900_there.sql");
    // An account without the database has run none of the target's migrations.
    const none = { success: true, errors: [], messages: [], result: [] };
    s.fake.fail({ when: (method, path) => method === "GET" && path.endsWith("/d1/database"), respond: { status: 200, body: none } });
    expect(code(await s.rollback())).toBe("ROLLBACK_TARGET_NEEDS_MIGRATIONS");
    s.fake.clearFaults();
    await save(state);
    await s.ok(s.deploy());
    expect([s.fake.secretOf(WORKER, "KEPT_KEY"), s.fake.secretOf(WORKER, "NEW_KEY")]).toEqual(["kept-there", undefined]);
    await settled(s);
  });
});

describe("names Studio sets itself", { timeout: 120_000 }, () => {
  test("no brick and no template has a secret with one", () => {
    const names = Object.values(catalog.bricks).flatMap((b) => secretDeclarations(b.manifest).map((d) => d.name));
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((n) => RESERVED_SECRET_NAMES.has(n))).toEqual([]);
    expect(Object.values(STARTER_TEMPLATES).flatMap((t) => t.state.secretRefs.filter((r) => RESERVED_SECRET_NAMES.has(r.secretName)))).toEqual([]);
  });

  test("saving a secret for one is refused before it is saved, and so is an import", async () => {
    const s = await studioWithApp();
    const bindTarget = { targetKind: "brick", targetId: "credit-wallet", secretName: "PX_PROJECT_ID" };
    const saved = await s.call(`/api/projects/${PROJECT}/secrets`, { ref: "cred_mine", label: "mine", kind: "brick_secret", value: "v", bindTarget });
    expect([saved.status, code(saved)]).toEqual([422, "VALIDATION_FAILED"]);
    expect(JSON.stringify(await s.ok(s.call(`/api/projects/${PROJECT}/secrets`)))).not.toContain("cred_mine");
  });

  test("a project that has one from before is told by its plan, nothing is written, and it can be removed", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    await s.store("cred_mine", "chosen-by-the-project");
    await s.ok(s.bind("MY_KEY", "cred_mine"));
    const stub = s.env.BLUEPRINT_DO.get(s.env.BLUEPRINT_DO.idFromName(PROJECT));
    const now = (await (await stub.fetch(`http://blueprint-do/state?project=${PROJECT}`)).json()) as { revision: number; state: { secretRefs: object[] } };
    const state = { ...now.state, secretRefs: now.state.secretRefs.map((r) => ({ ...r, secretName: "PX_TELEMETRY_SECRET" })) };
    const seed = { method: "POST", body: JSON.stringify({ project: PROJECT, state, revision: now.revision }) };
    expect((await stub.fetch(`http://blueprint-do/seed?project=${PROJECT}`, seed)).status).toBe(200);

    const writes = s.fake.requests.filter((r) => r.method === "PUT").length;
    const refused = await s.deploy();
    expect([refused.status, code(refused)]).toEqual([422, "SECRET_NAME_RESERVED"]);
    expect(refused.body.error?.message).toContain("PX_TELEMETRY_SECRET (cred_mine, used by credit-wallet)");
    expect(s.fake.requests.filter((r) => r.method === "PUT").length).toBe(writes);
    expect((await s.recorded()).claim).toBeNull();

    const bundle = await s.ok(s.call(`/api/projects/${PROJECT}/export`));
    const imported = await s.call(`/api/projects/${PROJECT}/import`, { bundle, mode: "replace" });
    expect([imported.status, JSON.stringify(imported.body)]).toEqual([422, expect.stringContaining("SECRET_NAME_RESERVED")]);

    await s.ok(s.unbind("PX_TELEMETRY_SECRET"));
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "PX_TELEMETRY_SECRET")).not.toBe("chosen-by-the-project");
  });
});

test("a failed deploy that can't be logged says so in Studio's own log, without the cause's text", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const db = { prepare: () => { throw new RangeError("a-value-that-was-being-saved"); } } as never; // prettier-ignore
  const caller = { author: { type: "human", id: "u1" } } as never;
  const p = { db, orgId: "o", project: PROJECT, envName: "preview", deployId: "dep_x", caller, controlPlane: null, steps: [] };
  await expect(failRealDeploy(new Error(`broken in ${ACCOUNT}`), p)).rejects.toMatchObject({ code: "DEPLOY_FAILED" });
  const text = JSON.stringify(logged.mock.calls);
  logged.mockRestore();
  expect(text).toContain("RangeError");
  expect(text).not.toContain("a-value-that-was-being-saved");
});

test.each(["person", "organization"] as const)("a suspended %s can't start a deploy or a rollback, or take over one that was cut off", async (kind) => {
  const s = await changedApp();
  await s.ok(s.deploy());
  s.control.healthy = false;
  s.control.code = "v3";
  expect((await s.deploy()).status).toBe(502);
  s.control.healthy = true;
  // As a deploy that was cut off leaves it: the time it held the environment for has passed.
  await s.db.prepare("UPDATE environment_deploy_claims SET lease_until = '2020-01-01T00:00:00.000Z'").run();
  const { claim } = await s.recorded();
  expect(claim).not.toBeNull();

  const member = await s.db.prepare("SELECT user_id FROM studio_org_members WHERE org_id = ?").bind(s.orgId).first<{ user_id: string }>();
  await s.db
    .prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES (?, ?, 'test', '2026-01-01T00:00:00.000Z', 'operator')")
    .bind(kind, kind === "person" ? member!.user_id : s.orgId)
    .run();
  const sent = s.fake.requests.length;
  const promote = () => s.call(`/api/projects/${PROJECT}/environments/production/promote`, {});
  const refused = [await s.deploy(), await s.deploy("production"), await promote(), await s.rollback()];
  expect(refused.map((r) => code(r))).toEqual(Array(4).fill(kind === "person" ? "ACCOUNT_SUSPENDED" : "ORGANIZATION_SUSPENDED"));
  expect(s.fake.requests.length).toBe(sent);
  expect((await s.recorded()).claim).toEqual(claim);

  await s.db.prepare("DELETE FROM studio_suspensions").run();
  await s.ok(s.deploy());
  await settled(s);
});
