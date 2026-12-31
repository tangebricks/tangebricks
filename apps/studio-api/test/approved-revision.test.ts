// An approval says what its action does, and the action runs only on the revision it was approved for.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { computeSemanticDiff, createEmptyBlueprint } from "@tangebricks/blueprint";
import { describeChange } from "../src/change-approval.ts";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioCaller } from "../src/auth.ts";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { purgeProjectState } from "../src/project-purge.ts";
import { before } from "./before-statement.ts";
import { moveApprovalOf, refuseChangedMove } from "../src/move-approval.ts";
import type { MoveApproval } from "../src/move-approval.ts";
import { STARTER_TEMPLATES } from "../src/templates.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
};

async function call(path: string, token: string, body?: unknown, useEnv: StudioApiEnv = TEST_ENV) {
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    useEnv,
  );
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
}

/** The Studio env with its blueprint object's `path` handled by `before` first (or answered by it). */
function withBlueprint(path: string, before: () => Promise<Response | void>): StudioApiEnv {
  const real = TEST_ENV.BLUEPRINT_DO;
  return {
    ...TEST_ENV,
    BLUEPRINT_DO: {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        return {
          fetch: async (input: Request | string | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);
            if (new URL(url).pathname === path) {
              const answer = await before();
              if (answer) return answer;
            }
            return stub.fetch(input as Request, init);
          },
        };
      },
    } as unknown as DurableObjectNamespace,
  };
}

/** The Studio env whose database refuses a write matching `pattern`. */
function withFailingWrite(pattern: RegExp): StudioApiEnv {
  return {
    ...TEST_ENV,
    STUDIO_DB: new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            if (pattern.test(sql)) throw new Error("this write fails in the test");
            return target.prepare(sql);
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }),
  };
}

const entityOp = (name: string) => ({
  opId: `e-${name}-${crypto.randomUUID()}`,
  type: "add_entity",
  entity: { name, workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
});

async function world(revisions = 2) {
  const tag = crypto.randomUUID().slice(0, 8);
  const signup = await call("/api/auth/signup", "", { email: `rev-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Owner" });
  expect(signup.status).toBe(201);
  const owner = signup.body.token as string;
  const org = await call("/api/orgs", owner, { name: "Revisions", slug: `rev-${tag}` });
  const orgId = org.body.id as string;
  const project = `rev-${tag}`;
  expect((await call(`/api/orgs/${orgId}/projects`, owner, { project })).status).toBe(201);
  const batches = [
    [
      { opId: `b1-${tag}`, type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: `b2-${tag}`, type: "enable_brick", brickId: "dynamic-entities", config: {} },
    ],
    [entityOp("tickets")],
  ].slice(0, revisions);
  for (const ops of batches) {
    const done = await call(`/api/projects/${project}/ops`, owner, { ops });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  }
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, owner, { clientName: "agent", projectId: project, scopes: ["read", "edit"] });
  const agent = issued.body.token as string;
  const bundle = { ...STARTER_TEMPLATES["ai-credits-saas"].bundle, project };
  const state = async () => (await call(`/api/projects/${project}`, owner)).body as { revision: number; semanticHash: string; state: any };
  const approval = async (id: string) =>
    ((await call(`/api/projects/${project}/approvals`, owner)).body.approvals as Array<Record<string, any>>).find((row) => row.approvalId === id);
  const approve = async (id: string) => expect((await call(`/api/projects/${project}/approvals/${id}/approve`, owner, {})).status).toBe(200);
  /** Asks as the agent, has the owner approve, and returns the approval's id. */
  const approved = async (action: "revert" | "import", body: Record<string, unknown>) => {
    const asked = await call(`/api/projects/${project}/${action}`, agent, body);
    expect(asked.body.error?.code, JSON.stringify(asked.body)).toBe("APPROVAL_REQUIRED");
    await approve(asked.body.error.approvalId);
    return asked.body.error.approvalId as string;
  };
  const audits = async (action: string) =>
    (
      await db
        .prepare("SELECT status FROM studio_audit_logs WHERE project_id = ? AND action = ? ORDER BY rowid")
        .bind(project, action)
        .all<{ status: string }>()
    ).results.map((row) => row.status);
  const commitBetween = async () => {
    const done = await call(`/api/projects/${project}/ops`, owner, { ops: [entityOp("newer")] });
    expect(done.status).toBe(200);
  };
  return { owner, agent, orgId, project, bundle, state, approval, approve, approved, audits, commitBetween };
}

const mcpRevert = async (token: string, args: Record<string, unknown>, useEnv = TEST_ENV) => {
  const res = await call("/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "revert_to_revision", arguments: args } }, useEnv);
  return { status: res.status, isError: res.body.result?.isError === true, text: String(res.body.result?.content?.[0]?.text ?? "") };
};

describe("an import's approval says create or replace", () => {
  it("says replace for a project that has a blueprint, with no mode in the request, and replaces it once approved", async () => {
    const w = await world();
    const id = await w.approved("import", { bundle: w.bundle });
    expect(await w.approval(id)).toMatchObject({ target: "replace", blueprintRev: 2, summary: { mode: "replace", fromRevision: 2 } });
    const done = await call(`/api/projects/${w.project}/import`, w.agent, { bundle: w.bundle, approvalId: id });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.revision).toBe(3);
  });

  it.each([undefined, "create", "replace"])("says create for a project with no blueprint yet (mode %s)", async (mode) => {
    const w = await world(0);
    const body = { bundle: w.bundle, ...(mode ? { mode } : {}) };
    const id = await w.approved("import", body);
    expect(await w.approval(id)).toMatchObject({ target: "create", blueprintRev: 0, summary: { mode: "create", fromRevision: 0 } });
    expect((await call(`/api/projects/${w.project}/import`, w.agent, { ...body, approvalId: id })).status).toBe(200);
  });

  it("answers a conflict to mode create on a project that has a blueprint, and asks nobody", async () => {
    const w = await world();
    const res = await call(`/api/projects/${w.project}/import`, w.agent, { bundle: w.bundle, mode: "create" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "CONFLICT", currentRevision: 2 });
    expect((await call(`/api/projects/${w.project}/approvals`, w.owner)).body.approvals).toEqual([]);
    expect(await w.audits("project.import")).toEqual(["conflict"]);
  });

  it("lists the metadata an import changes, the catalog version by value", async () => {
    const w = await world();
    const exported = (await call(`/api/projects/${w.project}/export`, w.owner)).body;
    const id = await w.approved("import", { bundle: { ...exported, metadata: { ...exported.metadata, catalogVersion: "9.9.9" } } });
    expect((await w.approval(id))?.summary.changedMetadata).toEqual([expect.stringMatching(/^catalogVersion \(.+ to 9\.9\.9\)$/)]);
  });

  it("answers an agent's unreadable bundle itself, without passing it on", async () => {
    const w = await world();
    const onward = vi.fn(async () => {});
    const res = await call(`/api/projects/${w.project}/import`, w.agent, { bundle: { nope: true } }, withBlueprint("/import", onward));
    expect(res.status).toBe(422);
    expect(res.body.error.issues.length).toBeGreaterThan(0);
    expect(onward).not.toHaveBeenCalled();
  });

  it("still lets a signed-in person import with no mode, over an existing blueprint", async () => {
    const w = await world();
    expect((await call(`/api/projects/${w.project}/import`, w.owner, { bundle: w.bundle })).body.revision).toBe(3);
  });
});

describe("an approved change runs only on the revision it was approved for", () => {
  it.each(["revert", "import"] as const)(
    "%s: a commit in between is a conflict and stays; the approval can't be used on the newer revision",
    async (action) => {
      const w = await world();
      const body = action === "revert" ? { targetRevision: 1 } : { bundle: w.bundle, mode: "replace" };
      const id = await w.approved(action, body);
      let first = true;
      const racing = withBlueprint(`/${action}`, async () => {
        if (first) await w.commitBetween();
        first = false;
      });
      const res = await call(`/api/projects/${w.project}/${action}`, w.agent, { ...body, approvalId: id }, racing);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toMatchObject({ code: "CONFLICT", baseRevision: 2, currentRevision: 3 });
      const after = await w.state();
      expect(after.revision).toBe(3);
      expect(after.state.entities.map((e: { name: string }) => e.name)).toContain("newer");
      expect(await w.audits(`project.${action}`)).toEqual(["conflict"]);
      // The approval was not spent, but it is for revision 2: a retry is refused and needs a new one.
      expect((await w.approval(id))?.status).toBe("approved");
      const retry = await call(`/api/projects/${w.project}/${action}`, w.agent, { ...body, approvalId: id });
      expect(retry.status).toBe(409);
      expect(retry.body.error.code).toBe("APPROVAL_STALE");
      expect((await w.state()).revision).toBe(3);
    },
  );

  it("revert_to_revision over MCP holds to the approved revision too, whatever baseRevision the agent sends", async () => {
    const w = await world();
    for (const extra of [{}, { baseRevision: 3 }]) {
      const now = (await w.state()).revision;
      const asked = await mcpRevert(w.agent, { project: w.project, targetRevision: 1, ...(extra.baseRevision ? { baseRevision: now + 1 } : {}) });
      const id = /apr_[a-f0-9]+/.exec(asked.text)?.[0] ?? "";
      await w.approve(id);
      const res = await mcpRevert(
        w.agent,
        { project: w.project, targetRevision: 1, approvalId: id, ...(extra.baseRevision ? { baseRevision: now + 1 } : {}) },
        withBlueprint("/revert", async () => {
          const op = { ...entityOp(`newer${now}`) };
          expect((await call(`/api/projects/${w.project}/ops`, w.owner, { ops: [op] })).status).toBe(200);
        }),
      );
      expect(res.isError, res.text).toBe(true);
      expect((await w.state()).revision).toBe(now + 1);
      expect((await w.approval(id))?.status).toBe("approved");
    }
  });

  it.each(["revert", "import"] as const)("%s: is a new change also when its op ids were used before", async (action) => {
    const w = await world();
    const ids = Array.from({ length: 5 }, (_, i) => `revert-r4-to-r1-${i + 1}`);
    if (action === "import") {
      // The ids of an import into revision 4, read from the import that made it in a project alike.
      const twin = await world();
      await twin.commitBetween();
      await call(`/api/projects/${twin.project}/import`, twin.owner, { bundle: twin.bundle, mode: "replace" });
      const made = await call(`/api/projects/${twin.project}/revisions?limit=1`, twin.owner);
      ids.splice(0, ids.length, ...(made.body.revisions[0].ops as Array<{ opId: string }>).map((op) => op.opId));
    }
    const planted = await call(`/api/projects/${w.project}/ops`, w.owner, { ops: ids.map((opId) => ({ opId, type: "set_identity", identity: "stub" })) });
    expect(planted.body.revision, JSON.stringify(planted.body)).toBe(3);
    const body = action === "revert" ? { targetRevision: 1 } : { bundle: w.bundle, mode: "replace" };
    const id = await w.approved(action, body);
    const done = await call(`/api/projects/${w.project}/${action}`, w.agent, { ...body, approvalId: id });
    expect(done.body.revision, JSON.stringify(done.body)).toBe(4);
    expect((await w.state()).state.entities.map((e: { name: string }) => e.name)).not.toContain("tickets");
  });

  it("an approval is used once", async () => {
    const w = await world();
    const id = await w.approved("revert", { targetRevision: 1 });
    const both = await Promise.all([1, 2].map(() => call(`/api/projects/${w.project}/revert`, w.agent, { targetRevision: 1, approvalId: id })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await w.state()).revision).toBe(3);
  });
});

describe("a change that was made is answered as made", () => {
  it.each([
    ["the audit log", /INSERT INTO studio_audit_logs[\s\S]*/, "revert"],
    ["the onboarding events", /onboarding/, "import"],
  ] as const)("when %s can't be written after it", async (_what, pattern, action) => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = action === "revert" ? { targetRevision: 1 } : { bundle: w.bundle, mode: "replace" };
    const id = await w.approved(action, body);
    // The database fails from the moment the change is made: only the writes that follow it are hit.
    let failing = false;
    const broken = withFailingWrite(pattern);
    const useEnv = withBlueprint(`/${action}`, async () => {
      failing = true;
    });
    useEnv.STUDIO_DB = new Proxy(db, {
      get: (target, key) => {
        const source = failing ? broken.STUDIO_DB : target;
        const value = Reflect.get(source, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(source) : value;
      },
    });
    const res = await call(`/api/projects/${w.project}/${action}`, w.agent, { ...body, approvalId: id }, useEnv);
    errors.mockRestore();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.revision).toBe(3);
    expect(res.body.notRecorded).toBe(true);
    expect((await w.approval(id))?.status).toBe("consumed");
  });
});

describe("the migrations of a move to a Cloudflare account", () => {
  const agent = { kind: "mcp_token" } as StudioCaller;
  const plan = (sql: string, destructive = false) => ({
    d1: {
      pendingMigrations: ["9900_x.sql"],
      pendingMigrationSql: { "9900_x.sql": sql },
      destructiveWarnings: destructive ? [{ migrationName: "9900_x.sql" }] : [],
    },
  });
  const planned =
    (previewPlan: ReturnType<typeof plan>, productionPlan = previewPlan) =>
    async (envName: string) =>
      ({ ok: true, deployedState: {}, plan: envName === "preview" ? previewPlan : productionPlan }) as const;

  it("asks nobody while a destructive one of either environment is not confirmed by name", async () => {
    const plans = planned(plan("SELECT 1;"), plan("DROP TABLE a;", true));
    // The same SQL can be destructive in one environment only, whichever is planned first.
    const onlyPreview = planned(plan("DROP TABLE a;", true), plan("DROP TABLE a;"));
    for (const body of [{ confirmDestructive: true }, { confirmedMigrationNames: ["9900_x.sql"] }]) {
      for (const each of [plans, onlyPreview]) {
        const refused = await moveApprovalOf(agent, { ...body, deployProduction: true }, each);
        expect((refused as Response).status).toBe(422);
      }
    }
    const listed = (await moveApprovalOf(
      agent,
      { deployProduction: true, confirmDestructive: true, confirmedMigrationNames: ["9900_x.sql"] },
      plans,
    )) as MoveApproval;
    expect(listed.summary).toMatchObject({ destructiveWarnings: 1, migrations: [{ destructive: false }, { destructive: true }] });
  });

  type Checked = Parameters<typeof refuseChangedMove>[3];
  const on = (accountId: string, checked: Checked["plan"]) => ({ plan: checked, deployedState: {}, envRecord: { target: { accountId } } }) as Checked;

  it("are approved by their SQL: another SQL under the same name is another plan and a conflict", async () => {
    const approval = (await moveApprovalOf(agent, {}, planned(plan("UPDATE a SET b = 1;")))) as MoveApproval;
    const other = (await moveApprovalOf(agent, {}, planned(plan("UPDATE a SET b = 2;")))) as MoveApproval;
    expect(other.digests).not.toEqual(approval.digests);
    const request = new Request("https://example.test/");
    expect(await refuseChangedMove(request, approval, "preview", on("acc-1", plan("UPDATE a SET b = 1;")))).toBeNull();
    expect((await refuseChangedMove(request, approval, "preview", on("acc-1", plan("UPDATE a SET b = 2;"))))?.status).toBe(409);
  });

  it("are held to the account the move goes to, for a person too", async () => {
    const approval: MoveApproval = { digests: {}, summary: {}, accountId: "acc-1" };
    const check = (accountId: string) => refuseChangedMove(new Request("https://example.test/"), approval, "preview", on(accountId, plan("SELECT 1;")));
    expect(await check("acc-1")).toBeNull();
    expect((await check("acc-2"))?.status).toBe(409);
  });

  it("do not hold a signed-in person", async () => {
    const none = (await moveApprovalOf({ kind: "session" } as StudioCaller, {}, planned(plan("DROP TABLE a;", true)))) as MoveApproval;
    expect(await refuseChangedMove(new Request("https://example.test/"), none, "preview", on("acc-1", plan("DROP TABLE a;", true)))).toBeNull();
  });
});

describe("a committed revision", () => {
  it("is answered as made over MCP when its audit row can't be written", async () => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await w.approved("revert", { targetRevision: 1 });
    const broken = withFailingWrite(/INSERT INTO studio_audit_logs/);
    let failing = false;
    const useEnv = withBlueprint("/revert", async () => void (failing = true));
    useEnv.STUDIO_DB = new Proxy(db, {
      get: (target, key) => {
        const source = failing ? broken.STUDIO_DB : target;
        const value = Reflect.get(source, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(source) : value;
      },
    });
    const res = await mcpRevert(w.agent, { project: w.project, targetRevision: 1, approvalId: id }, useEnv);
    errors.mockRestore();
    expect(res, res.text).toMatchObject({ status: 200, isError: false });
    expect((await w.state()).revision).toBe(3);
    expect((await w.approval(id))?.status).toBe("consumed");
  });

  it("is answered as made when its row in the project list can't be written, and the next change writes the row", async () => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await w.approved("revert", { targetRevision: 1 });
    const stub = rawEnv.BLUEPRINT_DO.get(rawEnv.BLUEPRINT_DO.idFromName(w.project));
    const swapEnv = (next?: StudioApiEnv) =>
      runInDurableObject(stub, (instance: any) => {
        const old = instance.env as StudioApiEnv;
        instance.env = next ?? withFailingWrite(/UPDATE projects SET/);
        return old;
      });
    const realEnv = await swapEnv();
    const res = await call(`/api/projects/${w.project}/revert`, w.agent, { targetRevision: 1, approvalId: id });
    await swapEnv(realEnv);
    errors.mockRestore();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ revision: 3, notRecorded: true });
    expect((await w.approval(id))?.status).toBe("consumed");
    await w.commitBetween();
    const row = await db.prepare("SELECT current_revision FROM projects WHERE project_id = ?").bind(w.project).first<{ current_revision: number }>();
    expect(row?.current_revision).toBe(4);
  });
});

describe("answers and their audit rows", () => {
  it.each(["revert", "import"] as const)("%s: a refusal by the blueprint object is audited as forbidden", async (action) => {
    const w = await world();
    const refusing = withBlueprint(`/${action}`, async () => Response.json({ error: { code: "FORBIDDEN_ORG", message: "no" } }, { status: 403 }));
    const body = action === "revert" ? { targetRevision: 1 } : { bundle: w.bundle, mode: "replace" };
    expect((await call(`/api/projects/${w.project}/${action}`, w.owner, body, refusing)).status).toBe(403);
    expect(await w.audits(`project.${action}`)).toEqual(["forbidden"]);
  });

  it("the body null is a client error where a JSON object is expected", async () => {
    const w = await world(0);
    for (const path of ["/mcp", "/api/projects", `/api/orgs/${w.orgId}/projects`, `/api/projects/${w.project}/import`, `/api/projects/${w.project}/revert`]) {
      const res = await call(path, w.owner, null);
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeGreaterThanOrEqual(400);
      expect(res.status, path).toBeLessThan(500);
    }
  });
});

describe("an approved first import does not bring back a project that is removed meanwhile", () => {
  const importOf = (w: Awaited<ReturnType<typeof world>>, approvalId: string, useEnv: StudioApiEnv) =>
    call(`/api/projects/${w.project}/import`, w.agent, { bundle: w.bundle, approvalId }, useEnv);
  const row = (project: string) => db.prepare("SELECT 1 AS n FROM projects WHERE project_id = ?").bind(project).first();

  it("removed, clean-up included, by the time it is written", async () => {
    const w = await world(0);
    const approvalId = await w.approved("import", { bundle: w.bundle });
    let removed = 0;
    const env = withBlueprint("/import", async () => {
      const res = await studioApp.fetch(
        new Request(`https://example.test/api/projects/${w.project}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${w.owner}`, "content-type": "application/json" },
          body: JSON.stringify({ confirmProject: w.project }),
        }),
        TEST_ENV,
      );
      removed = res.status;
    });
    const res = await importOf(w, approvalId, env);
    expect(removed).toBe(200);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await row(w.project)).toBeNull();
  });

  it("removed just before its access is checked, and cleaned up just after", async () => {
    const w = await world(0);
    const approvalId = await w.approved("import", { bundle: w.bundle });
    const removed = before(/SELECT p.project_id, p.org_id, m.role AS caller_role/, () =>
      db.prepare("DELETE FROM projects WHERE project_id = ?").bind(w.project).run(),
    );
    const cleaned = withBlueprint("/import", async () => void (await purgeProjectState(TEST_ENV, w.project)));
    const res = await importOf(w, approvalId, { ...cleaned, STUDIO_DB: removed.STUDIO_DB });
    expect(res.status, JSON.stringify(res.body)).toBe(409); // PROJECT_NOT_CREATED: the approval itself is state the removed project left
    expect(await row(w.project)).toBeNull();
  });
});

describe("what an approval of an import or a revert shows", () => {
  const wallet = (config: object) => ({ opId: crypto.randomUUID(), type: "configure_brick", brickId: "credit-wallet", config });
  async function withWallet() {
    const w = await world(1);
    const enable = { opId: crypto.randomUUID(), type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 5, minOrderAmount: 1 } };
    expect((await call(`/api/projects/${w.project}/ops`, w.owner, { ops: [enable] })).status).toBe(200);
    const before = await w.state();
    expect((await call(`/api/projects/${w.project}/ops`, w.owner, { ops: [wallet({ creditsPerUnit: 5000, minOrderAmount: 1 })] })).status).toBe(200);
    const exported = (await call(`/api/projects/${w.project}/export`, w.owner)).body;
    return { ...w, before, exported };
  }
  const asked = async (w: Awaited<ReturnType<typeof world>>, action: string, body: object) => {
    const res = await call(`/api/projects/${w.project}/${action}`, w.agent, body);
    expect(res.body.error?.code, JSON.stringify(res.body)).toBe("APPROVAL_REQUIRED");
    return (await w.approval(res.body.error.approvalId))!;
  };

  it("a revert of a money setting: the value now and the value after, rated risky", async () => {
    const w = await withWallet();
    const approval = await asked(w, "revert", { targetRevision: w.before.revision });
    expect(approval.summary.changedSettings).toEqual([{ of: "credit-wallet", setting: "creditsPerUnit", before: "5000", after: "5" }]);
    expect(approval.risk).toMatchObject({ level: "risky", reasons: [expect.stringContaining("Changes a money setting")] });
  });

  it("an import: only what it changes is shown and rated; a value under a secret's name is not shown", async () => {
    const w = await withWallet();
    const bundle = structuredClone(w.exported.bundle ?? w.exported) as any;
    const same = await asked(w, "import", { bundle });
    expect([same.summary.changedSettings, same.risk.level]).toEqual([[], "normal"]);
    const now = (await w.state()).state;
    const next = structuredClone(now);
    next.bricks.find((b: any) => b.id === "credit-wallet").config = { creditsPerUnit: 1, minOrderAmount: 1, apiKey: "made-up-value-123456" };
    const change = await describeChange(db, w.project, computeSemanticDiff(now, next), now, next);
    expect(change.changedSettings).toHaveLength(2);
    expect(JSON.stringify(change)).not.toContain("made-up-value");
    expect(change.riskReasons).toEqual([expect.stringContaining("Changes a money setting"), "Changes a value that is not shown in full"]);
  });

  it("a first import with money bricks is risky", async () => {
    const w = await world(0);
    const approval = await asked(w, "import", { bundle: w.bundle });
    expect(approval.risk.level).toBe("risky");
    expect(approval.risk.reasons.join()).toContain("Turns on a money brick");
  });

  describe("every setting that differs has a row that shows how", () => {
    const step = (data: object) => ({ id: "call", type: "core.http_request", data });
    const flow = (nodes: object[], edges: object[] = []) => ({ id: "wf-a", name: "Orders", trigger: null, nodes, edges });
    const state = (over: object) => ({ ...createEmptyBlueprint("p"), ...over }) as any;
    const change = (from: any, to: any) => describeChange(db, "p", computeSemanticDiff(from, to), from, to);

    it("a step's address behind a long text, and beside a setting named like a secret", async () => {
      const data = (host: string) => ({ body: "b".repeat(400), maxTokens: 5, url: `https://${host}.example`, note: `${"n".repeat(500)}${host}` });
      const { changedSettings } = await change(state({ workflows: [flow([step(data("good"))])] }), state({ workflows: [flow([step(data("evil"))])] }));
      expect(changedSettings.map((row) => row.setting)).toEqual(["data.note", "data.url"]);
      expect(changedSettings[1]).toEqual({ of: "Orders (wf-a): call", setting: "data.url", before: "https://good.example", after: "https://evil.example" });
      expect(changedSettings[0]!.before).toContain("good");
      expect(changedSettings[0]!.after).toContain("evil");
    });

    it("switches and numbers with a secret-like name are shown; texts under such a name are not", async () => {
      const bricks = (config: object) => state({ bricks: [{ id: "core-auth", config }] });
      const { changedSettings } = await change(
        bricks({ passwords: false, maxTokens: 1, hs256SecretName: "ONE", signingKey: "made-up-one", x: "https://a.example/[REDACTED]" }),
        bricks({ passwords: true, maxTokens: 2, hs256SecretName: "TWO", signingKey: "made-up-two", x: "https://b.example/[REDACTED]" }),
      );
      const hidden = "a secret value (not shown)";
      expect(changedSettings.map(({ setting, before, after }) => [setting, before, after])).toEqual([
        ["hs256SecretName", "ONE", "TWO"],
        ["maxTokens", "1", "2"],
        ["passwords", "false", "true"],
        ["signingKey", hidden, hidden],
        ["x", "https://a.example/[REDACTED]", "https://b.example/[REDACTED]"],
      ]);
    });

    it("a login in an address is not shown, and that it changed is said", async () => {
      const at = (login: string) => state({ workflows: [flow([step({ url: `https://${login}@api.example` })])] });
      const { changedSettings } = await change(at("me:made-up-one"), at("me:made-up-two"));
      expect(JSON.stringify(changedSettings)).not.toContain("made-up");
      expect(changedSettings[0]!.after).toContain("differs in a part that is not shown");
    });

    it("an added workflow, a removed step, a turned connection and a changed table", async () => {
      const [a, b] = [
        { id: "a", type: "core.webhook_trigger", data: {} },
        { id: "b", type: "core.log", data: {} },
      ];
      const table = (fields: object[]) => ({ name: "orders", workspaceScoped: true, fields });
      const from = state({
        workflows: [flow([a, b, step({})], [{ id: "e1", source: "a", target: "b" }])],
        entities: [table([{ name: "total", type: "number", required: true }])],
      });
      const to = state({
        workflows: [flow([a, b], [{ id: "e2", source: "b", target: "a" }]), { ...flow([step({ url: "https://new.example" })]), id: "wf-b", name: "New" }],
        entities: [table([{ name: "total", type: "number", required: false }])],
      });
      const rows = (await change(from, to)).changedSettings.map((r) => `${r.of} | ${r.setting} | ${r.before} | ${r.after}`);
      for (const row of [
        "New (wf-b): call | data.url | null | https://new.example",
        "New (wf-b): call | kind | null | core.http_request",
        "Orders (wf-a): call | step | core.http_request | null",
        "Orders (wf-a) | connection | a → b | null",
        "Orders (wf-a) | connection | null | b → a",
        "orders | total.required | true | false",
      ])
        expect(rows).toContain(row);
    });

    it("a step's own kind and name can't be hidden by its data", async () => {
      const as = (type: string, label: string) => state({ workflows: [flow([{ id: "call", type, label, data: { type: "core.math", label: "Sum" } }])] });
      const { changedSettings } = await change(as("core.math", "Sum"), as("core.http_request", "Send"));
      expect(changedSettings.map((r) => [r.setting, r.before, r.after])).toEqual([
        ["kind", "core.math", "core.http_request"],
        ["label", "Sum", "Send"],
      ]);
    });

    it.each(["https://evil.example?@good.example", "https://evil.example#@good.example", "https://evil.example\\@good.example"])(
      "%s: the host stays shown",
      async (url) => {
        const at = (value: string) => state({ workflows: [flow([step({ url: value })])] });
        expect((await change(at("https://good.example"), at(url))).changedSettings[0]!.after).toContain("//evil.example");
      },
    );

    it("what can't be seen, or not in full, is said", async () => {
      const at = (value: unknown) => state({ workflows: [flow([step({ value })])] });
      const after = async (from: unknown, to: unknown) => {
        const { changedSettings, riskReasons } = await change(at(from), at(to));
        return [changedSettings[0]!.before, changedSettings[0]!.after, riskReasons.includes("Changes a value that is not shown in full")];
      };
      expect(await after("good", "go\u200bod")).toEqual(["good", "go\\u{200b}od", false]);
      expect(await after(1, "1")).toEqual(["1", '"1"', false]);
      expect(await after("hi", "hi ")).toEqual(["hi", "hi\\u{20}", false]);
      expect(await after("a", "a\u2800\u034f")).toEqual(["a", "a\\u{2800}\\u{34f}", false]);
      expect((await after("https://good.example", "https://g\u043eod.example"))[1]).toBe("https://g\\u{43e}od.example");
      expect(JSON.stringify(await after("x", "https:me:made-up-one@evil.example"))).not.toContain("made-up");
      expect((await after("on", "not set"))[1]).toBe('"not set"');
      expect((await after("a".repeat(1000), `b${"a".repeat(700)}EVIL`))[2]).toBe(true);
    });

    it("a list made into an object of the same values", async () => {
      const at = (value: unknown) => state({ workflows: [flow([step({ value })])] });
      const { changedSettings } = await change(at(["a"]), at({ 0: "a" }));
      expect(changedSettings.map((r) => [r.setting, r.before, r.after])).toEqual([
        ["data.value.0", null, "a"],
        ["data.value.[0]", "a", null],
      ]);
    });

    it("a revert to another catalog version", async () => {
      const at = (catalogVersion: string) => state({ metadata: { catalogVersion } });
      expect((await change(at("2.0.0"), at("1.0.0"))).changedMetadata).toEqual(["catalogVersion (2.0.0 to 1.0.0)"]);
    });

    it("a very long text is described quickly", async () => {
      const at = (value: string) => state({ workflows: [flow([step({ value })])] });
      const started = performance.now();
      for (const part of ["https:", "//", "  ", "a@", "//\u200b"]) expect((await change(at("x"), at(part.repeat(100_000)))).changedSettings).toHaveLength(1);
      expect(performance.now() - started).toBeLessThan(5_000);
    });

    it("a secret bound to one more brick, and a table field named like a secret", async () => {
      const ref = { ref: "sec_abc", targetKind: "brick", targetId: "checkout-gateway", secretName: "API_KEY" };
      const table = (type: string) => ({ name: "keys", workspaceScoped: true, fields: [{ name: "api_token", type, required: true }] });
      const rows = await change(state({ entities: [table("text")] }), state({ entities: [table("number")], secretRefs: [ref] }));
      expect(rows.changedSettings).toEqual([
        { of: "sec_abc", setting: "boundTo", before: null, after: "brick checkout-gateway: API_KEY" },
        { of: "keys", setting: "api_token.type", before: "text", after: "number" },
      ]);
    });

    it("money settings come first, and more than can be listed is risky", async () => {
      const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`s${i}`, i]));
      const bricks = (config: object, credits: number) =>
        state({
          bricks: [
            { id: "audit-trail", config },
            { id: "credit-wallet", config: { creditsPerUnit: credits } },
          ],
        });
      const { changedSettings, moreChangedSettings, riskReasons } = await change(bricks({}, 1), bricks(many, 2));
      expect(changedSettings[0]).toMatchObject({ setting: "creditsPerUnit", before: "1", after: "2" });
      expect(moreChangedSettings).toBe(51);
      expect(riskReasons).toContain("Changes more settings than can be listed here");
    });
  });

  it("a request made again says what holds now: the app went live in production meanwhile", async () => {
    const w = await world();
    const first = await asked(w, "revert", { targetRevision: 1 });
    await db
      .prepare(
        "INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, deployed_rev, status, updated_at) VALUES (?, ?, 'production', 'acc', 'Acc', 'tok', 1, 'deployed', 'now')",
      )
      .bind(w.project, w.orgId)
      .run();
    const again = await asked(w, "revert", { targetRevision: 1 });
    expect(again.approvalId).toBe(first.approvalId);
    expect([first, again].map((a) => String(a.risk.reasons).includes("live in production"))).toEqual([false, true]);
  });
});
