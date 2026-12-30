// Connecting a Cloudflare token names a project in the body, and the organization is in the path. These tests use the
// assembled app with two organizations and check that the two agree: on the routes, in the write itself, and in the reads
// of project_environments.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { promotedKitHash } from "../src/deploy-kits.ts";
import { FUNNEL_METADATA_MAX_BYTES } from "../src/security/funnel-metadata.ts";
import {
  connectPendingDeployToken,
  listPendingDeployTokenRefs,
  listProjectDeployEnvironments,
  markDeployTokenVerificationStatus,
  revokePendingDeployToken,
  sealDeployToken,
  upsertProjectDeployEnvironments,
} from "../src/security/token-vault.ts";
import { before } from "./before-statement.ts";
import { joinOrgDirectly } from "./org-member.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB as D1Like;
const ACCOUNT_A = "a".repeat(32);
const ACCOUNT_B = "b".repeat(32);
const GOOD_TOKEN = "cf_valid_least_privilege_token_5544";
const PENDING_TOKEN = "cf_missing_d1_fixed_on_recheck_token_1111";

interface Answer {
  status: number;
  text: string;
  body: Record<string, any>;
}

async function call(path: string, options: { token?: string; body?: unknown; raw?: string; method?: string; env?: StudioApiEnv } = {}): Promise<Answer> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const res = await app.request(
    path,
    { method: options.method ?? (payload === undefined ? "GET" : "POST"), headers, ...(payload === undefined ? {} : { body: payload }) },
    options.env ?? studioEnv,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    body = {};
  }
  return { status: res.status, text, body };
}

const tag = () => crypto.randomUUID().slice(0, 8);

async function person(label: string): Promise<{ token: string; id: string }> {
  const res = await call("/api/auth/signup", { body: { email: `${label}-${tag()}@example.test`, password: "Password12345!", name: label } });
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, id: res.body.user.id as string };
}

interface World {
  orgA: string;
  orgB: string;
  ownerA: { token: string; id: string };
  a: Record<"owner" | "admin" | "builder" | "viewer", { token: string; id: string }>;
  b: { token: string; id: string };
  ownProject: string;
  project: string;
  mcpA: string;
}

const envRows = async (project: string) =>
  (await db.prepare("SELECT * FROM project_environments WHERE project_id = ? ORDER BY env_name").bind(project).all<Record<string, unknown>>()).results ?? [];
const tokenRows = async (orgId: string) =>
  (await db.prepare("SELECT * FROM deploy_tokens WHERE org_id = ? ORDER BY token_ref").bind(orgId).all<Record<string, unknown>>()).results ?? [];
const funnelRows = async (orgId: string) =>
  (await db.prepare("SELECT * FROM onboarding_funnel_events WHERE org_id = ?").bind(orgId).all<Record<string, unknown>>()).results ?? [];

/** Two organizations. B's project is connected and has a deployed Preview. A has a member of every role and an agent token. */
async function world(): Promise<World> {
  const ownerA = await person("a-owner");
  const b = await person("b-owner");
  const orgA = (await call("/api/orgs", { token: ownerA.token, body: { name: "Org A", slug: `org-a-${tag()}` } })).body.id as string;
  const orgB = (await call("/api/orgs", { token: b.token, body: { name: "Org B", slug: `org-b-${tag()}` } })).body.id as string;
  const a: World["a"] = { owner: ownerA, admin: await person("a-admin"), builder: await person("a-builder"), viewer: await person("a-viewer") };
  for (const role of ["admin", "builder", "viewer"] as const) await joinOrgDirectly(db, orgA, a[role].id, role);
  const ownProject = `a-app-${tag()}`;
  const project = `b-app-${tag()}`;
  expect((await call(`/api/orgs/${orgA}/projects`, { token: ownerA.token, body: { project: ownProject } })).status).toBe(201);
  expect((await call(`/api/orgs/${orgB}/projects`, { token: b.token, body: { project } })).status).toBe(201);
  const connected = await call(`/api/orgs/${orgB}/cloudflare-tokens/verify-and-save`, {
    token: b.token,
    body: { token: GOOD_TOKEN, accountId: ACCOUNT_B, projectId: project },
  });
  expect(connected.status, connected.text).toBe(201);
  await db
    .prepare(
      "UPDATE project_environments SET deployed_rev = 7, build_hash = 'build-b', deployed_state_json = ?, status = 'deployed' WHERE project_id = ? AND env_name = 'preview'",
    )
    .bind(JSON.stringify({ workerUrl: "https://b-app.example.test", kitHash: "kit-b" }), project)
    .run();
  const mcp = await call(`/api/orgs/${orgA}/mcp-tokens`, {
    token: ownerA.token,
    body: { userId: ownerA.id, clientName: "agent-a", projectId: ownProject, scopes: ["read", "edit", "connect"] },
  });
  expect(mcp.status, mcp.text).toBe(201);
  return { orgA, orgB, ownerA, a, b, ownProject, project, mcpA: mcp.body.token as string };
}

async function pendingRef(w: World, who: { token: string }): Promise<string> {
  const saved = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
    token: who.token,
    body: { token: PENDING_TOKEN, accountId: ACCOUNT_A, keepPending: true },
  });
  expect(saved.status, saved.text).toBe(422);
  return saved.body.pendingTokenRef as string;
}

/** Records the rows of B's project under A. */
async function mismatch(w: World): Promise<void> {
  await db.prepare("UPDATE project_environments SET org_id = ? WHERE project_id = ?").bind(w.orgA, w.project).run();
}

/** An active token of the organization, sealed directly. */
async function usableToken(orgId: string): Promise<string> {
  const sealed = await sealDeployToken(
    db,
    { orgId, accountId: ACCOUNT_A, accountName: "A", plaintextToken: GOOD_TOKEN, scopes: [], createdBy: "test" },
    studioEnv,
  );
  return sealed.tokenRef;
}

beforeAll(async () => {
  await ensureStudioD1Schema(db);
});

describe("the project of a connect request belongs to the organization in the path", () => {
  test("verify-and-save refuses another organization's project at every role, before anything is checked or written", async () => {
    const w = await world();
    const before = { rows: await envRows(w.project), own: await envRows(w.ownProject), tokens: await tokenRows(w.orgA), funnel: await funnelRows(w.orgA) };
    for (const role of ["owner", "admin", "builder"] as const) {
      for (const field of ["projectId", "project"]) {
        const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
          token: w.a[role].token,
          body: { token: GOOD_TOKEN, accountId: ACCOUNT_A, [field]: ` ${w.project} ` },
        });
        expect(res.status, `${role} ${field}: ${res.text}`).toBe(403);
        expect(res.body.error.code).toBe("FORBIDDEN_PROJECT");
        expect(res.text).not.toContain(w.orgB);
      }
    }
    const viewer = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.viewer.token,
      body: { token: GOOD_TOKEN, projectId: w.project },
    });
    expect(viewer.body.error.code).toBe("FORBIDDEN_ROLE");
    const agent = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, { token: w.mcpA, body: { token: GOOD_TOKEN, projectId: w.project } });
    expect(agent.body.error.code).toBe("HUMAN_CONSENT_REQUIRED");

    expect({ rows: await envRows(w.project), own: await envRows(w.ownProject), tokens: await tokenRows(w.orgA), funnel: await funnelRows(w.orgA) }).toEqual(
      before,
    );
    // The owner's side: still connected, still deployed.
    const own = await call(`/api/projects/${w.project}/environments`, { token: w.b.token });
    expect(own.body.environments.map((e: any) => [e.envName, e.target.accountId, e.deployedRev])).toEqual([
      ["preview", ACCOUNT_B, 7],
      ["production", ACCOUNT_B, null],
    ]);
  });

  test("a pending token's Re-check refuses it too, and the token stays pending; with its own project it connects", async () => {
    const w = await world();
    const ref = await pendingRef(w, w.a.builder);
    const before = { rows: await envRows(w.project), tokens: await tokenRows(w.orgA) };
    const refused = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${ref}/recheck`, { token: w.a.builder.token, body: { projectId: w.project } });
    expect(refused.status, refused.text).toBe(403);
    expect(refused.body.error.code).toBe("FORBIDDEN_PROJECT");
    expect({ rows: await envRows(w.project), tokens: await tokenRows(w.orgA) }).toEqual(before);

    const passed = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${ref}/recheck`, { token: w.a.builder.token, body: { projectId: w.ownProject } });
    expect(passed.status, passed.text).toBe(200);
    expect(passed.body.environments.map((e: any) => [e.projectId, e.envName])).toEqual([
      [w.ownProject, "preview"],
      [w.ownProject, "production"],
    ]);
    expect(await envRows(w.project)).toEqual(before.rows);
  });

  test("a project that does not exist is 404 on both, and writes nothing", async () => {
    const w = await world();
    const slug = `later-${tag()}`;
    const ref = await pendingRef(w, w.a.builder);
    const tokens = await tokenRows(w.orgA);
    for (const path of ["verify-and-save", `${ref}/recheck`]) {
      const body = path === "verify-and-save" ? { token: GOOD_TOKEN, accountId: ACCOUNT_A, projectId: slug } : { projectId: slug };
      const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${path}`, { token: w.a.builder.token, body });
      expect(res.status, res.text).toBe(404);
      expect(res.body.error.code).toBe("PROJECT_NOT_FOUND");
    }
    expect(await envRows(slug)).toEqual([]);
    expect(await tokenRows(w.orgA)).toEqual(tokens);
    // A first write still claims the slug: nothing was left behind that would stop it.
    const first = await call(`/api/projects/${slug}/ops`, {
      token: w.b.token,
      body: { summary: "first", ops: [{ opId: "one", type: "set_identity", identity: "stub" }] },
    });
    expect(first.status, first.text).toBe(200);
  });

  test("an organization with no project connects its token and gets no environment until it has one", async () => {
    const p = await person("no-project");
    const orgId = (await call("/api/orgs", { token: p.token, body: { name: "Empty", slug: `empty-${tag()}` } })).body.id as string;
    const saved = await call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: p.token, body: { token: GOOD_TOKEN, accountId: ACCOUNT_A } });
    expect(saved.status, saved.text).toBe(201);
    expect(saved.body.environments).toEqual([]);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM project_environments WHERE org_id = ?").bind(orgId).first<{ n: number }>())?.n).toBe(0);
    const project = `first-${tag()}`;
    expect((await call(`/api/orgs/${orgId}/projects`, { token: p.token, body: { project } })).status).toBe(201);
    const opened = await call(`/api/projects/${project}/environments`, { token: p.token });
    expect(opened.body.environments.map((e: any) => [e.envName, e.target.accountId])).toEqual([
      ["preview", ACCOUNT_A],
      ["production", ACCOUNT_A],
    ]);
  });

  test("events name only the organization's own projects, or one with no row yet", async () => {
    const w = await world();
    for (const [path, step] of [
      ["cloudflare-tokens/funnel-event", "wizard_opened"],
      ["onboarding-events", "project_created"],
    ]) {
      const send = (projectId: string) => call(`/api/orgs/${w.orgA}/${path}`, { token: w.a.viewer.token, body: { step, projectId } });
      const other = await send(w.project);
      expect(other.status, other.text).toBe(403);
      expect(other.body.error.code).toBe("FORBIDDEN_PROJECT");
      expect((await send(w.ownProject)).status).toBe(201);
      expect((await send(`not-yet-${tag()}`)).status).toBe(201);
    }
    const alias = await call(`/api/orgs/${w.orgA}/onboarding-events`, { token: w.a.viewer.token, body: { step: "project_created", project: w.project } });
    expect(alias.status).toBe(403);
  });
});

describe("the write keeps the organization of a row", () => {
  test("it writes only projects of that organization, and says which it wrote", async () => {
    const w = await world();
    const before = await envRows(w.project);
    const written = await upsertProjectDeployEnvironments(db, {
      orgId: w.orgA,
      projectIds: [w.project, w.ownProject, `nobody-${tag()}`],
      accountId: ACCOUNT_A,
      accountName: "A",
      tokenRef: await usableToken(w.orgA),
    });
    expect(written.map((e) => [e.projectId, e.envName])).toEqual([
      [w.ownProject, "preview"],
      [w.ownProject, "production"],
    ]);
    expect(await envRows(w.project)).toEqual(before);
  });

  test("a row recorded under another organization is left as it is, even for the project's own organization", async () => {
    const w = await world();
    await mismatch(w);
    const before = await envRows(w.project);
    const written = await upsertProjectDeployEnvironments(db, {
      orgId: w.orgB,
      projectIds: [w.project],
      accountId: ACCOUNT_B,
      accountName: "B",
      tokenRef: await usableToken(w.orgB),
    });
    expect(written).toEqual([]);
    expect(await envRows(w.project)).toEqual(before);
  });

  test("an organization with many projects gets them all in one write", async () => {
    const w = await world();
    const projects = Array.from({ length: 30 }, (_, i) => `many-${i}-${tag()}`);
    await db.batch(
      projects.map((p) =>
        db
          .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, 0, 'h', '2026-01-01')")
          .bind(p, w.orgA),
      ),
    );
    const written = await upsertProjectDeployEnvironments(db, {
      orgId: w.orgA,
      projectIds: projects,
      accountId: ACCOUNT_A,
      accountName: "A",
      tokenRef: await usableToken(w.orgA),
    });
    expect(written).toHaveLength(60);
  });
});

describe("a row whose organization is not its project's", () => {
  test("is read by neither organization", async () => {
    const w = await world();
    await mismatch(w);
    const overview = await call(`/api/orgs/${w.orgA}/environments`, { token: w.a.owner.token });
    expect(overview.status).toBe(200);
    expect(overview.text).not.toContain(w.project);
    expect(overview.text).not.toContain("b-app.example.test");
    expect(await listProjectDeployEnvironments(db, { projectId: w.project })).toEqual([]);
    expect(await promotedKitHash(db as never, w.project, "preview", "build-b")).toBeUndefined();
    const own = await call(`/api/projects/${w.project}/environments`, { token: w.b.token });
    expect(own.status).toBe(200);
    expect(own.body.environments).toEqual([]);
  });

  test("is not changed by a revoke of the token it names", async () => {
    const w = await world();
    const saved = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.owner.token,
      body: { token: GOOD_TOKEN, accountId: ACCOUNT_A },
    });
    await db.prepare("UPDATE project_environments SET org_id = ?, token_ref = ? WHERE project_id = ?").bind(w.orgA, saved.body.tokenRef, w.project).run();
    const before = await envRows(w.project);
    expect((await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${saved.body.tokenRef}`, { token: w.a.owner.token, method: "DELETE" })).status).toBe(200);
    expect(await envRows(w.project)).toEqual(before);
    expect((await envRows(w.ownProject)).map((r) => r.status)).toEqual(["token_revoked", "token_revoked"]);
  });

  test("the project's organization is told when it connects that project, and named the project when it connects another", async () => {
    const w = await world();
    await mismatch(w);
    const before = await envRows(w.project);
    const named = await call(`/api/orgs/${w.orgB}/cloudflare-tokens/verify-and-save`, { token: w.b.token, body: { token: GOOD_TOKEN, projectId: w.project } });
    expect(named.status, named.text).toBe(409);
    expect(named.body.error.code).toBe("ENVIRONMENT_ORG_CONFLICT");
    expect(named.text).not.toContain(w.orgA);
    const unnamed = await call(`/api/orgs/${w.orgB}/cloudflare-tokens/verify-and-save`, { token: w.b.token, body: { token: GOOD_TOKEN } });
    expect(unnamed.status, unnamed.text).toBe(201);
    expect(unnamed.body.notConnected).toEqual([w.project]);
    expect(unnamed.body.environments).toEqual([]);
    expect(await envRows(w.project)).toEqual(before);
  });
});

describe("a stored token says only what Studio knows", () => {
  const list = async (w: World) => (await call(`/api/orgs/${w.orgA}/cloudflare-tokens`, { token: w.a.owner.token })).body.tokens as Array<Record<string, any>>;

  test("a token saved without a check has no check time and no scopes of its own, and no deploy picks it until a Re-check passes", async () => {
    const w = await world();
    const saved = await call(`/api/orgs/${w.orgA}/cloudflare-tokens`, { token: w.a.owner.token, body: { token: GOOD_TOKEN, accountId: ACCOUNT_A } });
    expect(saved.status, saved.text).toBe(201);
    expect(saved.body.token).toMatchObject({ status: "active", lastVerifiedAt: null, lastCheck: null, scopes: [] });
    const open = () => call(`/api/projects/${w.ownProject}/environments`, { token: w.a.owner.token });
    const unchecked = await open();
    expect(unchecked.body.activeToken).toBeNull();
    expect(unchecked.body.environments).toEqual([]);
    const checked = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${saved.body.tokenRef}/recheck`, { token: w.a.owner.token, body: {} });
    expect(checked.body.ok).toBe(true);
    expect((await open()).body.environments).toHaveLength(2);
  });

  test("a Re-check of an expired token asks again: it stays expired, or works again when it was extended", async () => {
    const w = await world();
    const seal = (plaintextToken: string) => sealDeployToken(db, { orgId: w.orgA, accountId: ACCOUNT_A, plaintextToken, createdBy: w.a.owner.id }, studioEnv);
    const dead = await seal("cf_expired_token_0001");
    const extended = await seal(GOOD_TOKEN);
    for (const t of [dead, extended]) await markDeployTokenVerificationStatus(db, t.tokenRef, "expired");
    const recheck = (ref: string) => call(`/api/orgs/${w.orgA}/cloudflare-tokens/${ref}/recheck`, { token: w.a.owner.token, method: "POST" });
    const still = await recheck(dead.tokenRef);
    expect(still.status, still.text).toBe(200);
    expect([still.body.ok, still.body.token.status]).toEqual([false, "expired"]);
    const again = await recheck(extended.tokenRef);
    expect([again.status, again.body.ok, again.body.token.status]).toEqual([200, true, "active"]);
  });

  test("a stored token that can't be opened any more answers 409", async () => {
    const w = await world();
    const t = await sealDeployToken(db, { orgId: w.orgA, accountId: ACCOUNT_A, plaintextToken: GOOD_TOKEN, createdBy: w.a.owner.id }, studioEnv);
    await db.prepare("UPDATE deploy_tokens SET ciphertext = 'AAAA' WHERE token_ref = ?").bind(t.tokenRef).run();
    const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${t.tokenRef}/recheck`, { token: w.a.owner.token, body: {} });
    expect([res.status, res.body.error.code]).toEqual([409, "TOKEN_TAMPERED"]);
  });

  test("a Re-check takes no other token, and records nothing for one", async () => {
    const w = await world();
    const saved = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.owner.token,
      body: { token: GOOD_TOKEN, accountId: ACCOUNT_A },
    });
    const before = await list(w);
    for (const token of ["cf_expired_token_0001", "cf_missing_d1_edit_token_1234", GOOD_TOKEN, "", 5]) {
      const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${saved.body.tokenRef}/recheck`, { token: w.a.owner.token, body: { token } });
      expect([res.status, res.body.error.code]).toEqual([400, "RECHECK_TAKES_NO_TOKEN"]);
    }
    expect(await list(w)).toEqual(before);
  });
});

describe("bodies, replaced tokens and event metadata", () => {
  test("a malformed body is 400 before anything is written", async () => {
    const w = await world();
    const ref = await pendingRef(w, w.a.owner);
    const before = { tokens: await tokenRows(w.orgA), funnel: await funnelRows(w.orgA) };
    for (const raw of ["{", "null", "[]", '"x"', '{"projectId":5}', '{"replaceTokenRef":{}}', '{"simulatedStatus":"maybe"}']) {
      const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/${ref}/recheck`, { token: w.a.owner.token, raw });
      expect([res.status, res.body.error.code], raw).toEqual([400, "INVALID_RECHECK_BODY"]);
    }
    for (const [raw, code] of [
      ["{", "INVALID_VERIFY_BODY"],
      ['{"token":"x","projectId":5}', "INVALID_VERIFY_BODY"],
      ['{"token":"   "}', "MISSING_TOKEN"],
      ["{}", "MISSING_TOKEN"],
    ]) {
      const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, { token: w.a.owner.token, raw });
      expect([res.status, res.body.error.code], raw).toEqual([400, code]);
    }
    expect({ tokens: await tokenRows(w.orgA), funnel: await funnelRows(w.orgA) }).toEqual(before);
  });

  /** STUDIO_DB where preparing a statement that matches fails `failures` times. */
  function dbFails(failures: number, statement = /UPDATE deploy_tokens\s+SET status = 'revoked'/): StudioApiEnv {
    let left = failures;
    const failing = new Proxy(studioEnv.STUDIO_DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (left > 0 && statement.test(sql)) {
              left -= 1;
              throw new Error("database is busy");
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...studioEnv, STUDIO_DB: failing } as StudioApiEnv;
  }

  /** STUDIO_DB that runs `meanwhile` once, right before a statement that matches is run (one sent alone, not in a batch). */
  function dbMeanwhile(statement: RegExp, meanwhile: () => Promise<unknown>): StudioApiEnv {
    let fired = false;
    let armed = false;
    const fire = async () => {
      if (!armed || fired) return;
      fired = true;
      await meanwhile();
    };
    const wrapped = new Proxy(studioEnv.STUDIO_DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const prepared = target.prepare(sql);
            if (fired || !statement.test(sql)) return prepared;
            return {
              bind: (...values: unknown[]) => {
                armed = true;
                const bound = prepared.bind(...values);
                return new Proxy(bound, {
                  get(inner, name) {
                    if (name === "run") return async () => (await fire(), inner.run());
                    const value = Reflect.get(inner, name) as unknown;
                    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
                  },
                });
              },
            };
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...studioEnv, STUDIO_DB: wrapped } as StudioApiEnv;
  }

  test("a project that changed organization during the check is not connected, and no event is filed under it", async () => {
    const w = await world();
    const useEnv = dbMeanwhile(/SET last_check_json/, () => db.prepare("UPDATE projects SET org_id = ? WHERE project_id = ?").bind(w.orgB, w.ownProject).run());
    const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.owner.token,
      body: { token: GOOD_TOKEN, accountId: ACCOUNT_A, projectId: w.ownProject },
      env: useEnv,
    });
    expect(res.status, res.text).toBe(201);
    expect([res.body.environments, res.body.notConnected]).toEqual([[], [w.ownProject]]);
    expect(await envRows(w.ownProject)).toEqual([]);
    const audit = await db
      .prepare("SELECT project_id FROM studio_audit_log WHERE org_id = ? AND action = 'cloudflare_token.verify_and_save' AND status = 'succeeded'")
      .bind(w.orgA)
      .all<{ project_id: string | null }>();
    expect(audit.results).toEqual([{ project_id: null }]);
    expect((await funnelRows(w.orgA)).filter((r) => r.step === "verification_succeeded").map((r) => r.project_id)).toEqual([null]);
  });

  test("a token removed during its check is not connected, on a save and on a Re-check", async () => {
    const w = await world();
    const path = `/api/orgs/${w.orgA}/cloudflare-tokens`;
    const removed = () =>
      dbMeanwhile(/SET last_check_json/, async () => {
        for (const ref of await listPendingDeployTokenRefs(db, w.orgA, w.a.owner.id)) await revokePendingDeployToken(db, ref, { orgId: w.orgA, actor: "test" });
      });
    const save = await call(`${path}/verify-and-save`, { token: w.a.owner.token, body: { token: GOOD_TOKEN, accountId: ACCOUNT_A }, env: removed() });
    expect([save.status, save.body.error?.code]).toEqual([409, "PENDING_TOKEN_DISCARDED"]);
    const ref = await pendingRef(w, w.a.owner);
    const recheck = await call(`${path}/${ref}/recheck`, { token: w.a.owner.token, body: {}, env: removed() });
    expect([recheck.status, recheck.body.error?.code]).toEqual([409, "PENDING_TOKEN_DISCARDED"]);
    expect(await envRows(w.ownProject)).toEqual([]);
  });

  test("a second save does not revoke a token that another tab connected meanwhile", async () => {
    const w = await world();
    const first = await pendingRef(w, w.a.owner);
    const connect = () => connectPendingDeployToken(db, { orgId: w.orgA, projectIds: [w.ownProject], accountId: ACCOUNT_A, accountName: "A", tokenRef: first });
    const second = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.owner.token,
      body: { token: PENDING_TOKEN, accountId: ACCOUNT_A, keepPending: true },
      env: dbMeanwhile(/UPDATE deploy_tokens\s+SET status = 'revoked'/, connect),
    });
    expect(second.status, second.text).toBe(422);
    const row = (await tokenRows(w.orgA)).find((t) => t.token_ref === first)!;
    expect([row.status, row.pending_at]).toEqual(["active", null]);
    expect((await envRows(w.ownProject)).map((r) => r.token_ref)).toEqual([first, first]);
  });

  test("environments are never written with a token that is pending or revoked", async () => {
    const w = await world();
    const ref = await pendingRef(w, w.a.owner);
    const write = () =>
      upsertProjectDeployEnvironments(db, { orgId: w.orgA, projectIds: [w.ownProject], accountId: ACCOUNT_A, accountName: "A", tokenRef: ref });
    expect(await write()).toEqual([]);
    await revokePendingDeployToken(db, ref, { orgId: w.orgA, actor: "test" });
    expect(await write()).toEqual([]);
    expect(await envRows(w.ownProject)).toEqual([]);
  });

  test("a deploy records its result only on a row of its own organization", async () => {
    const w = await world();
    const saved = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
      token: w.a.owner.token,
      body: { token: GOOD_TOKEN, accountId: ACCOUNT_A },
    });
    expect(saved.status, saved.text).toBe(201);
    const seeded = await call(`/api/projects/${w.ownProject}/ops`, {
      token: w.a.owner.token,
      body: {
        summary: "seed",
        ops: [
          { opId: "ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "wallet", type: "enable_brick", brickId: "credit-wallet", config: {} },
        ],
      },
    });
    expect(seeded.status, seeded.text).toBe(200);
    const moved = () => db.prepare("UPDATE project_environments SET org_id = ? WHERE project_id = ?").bind(w.orgB, w.ownProject).run();
    await call(`/api/projects/${w.ownProject}/environments/preview/deploy`, {
      token: w.a.owner.token,
      body: {},
      env: before(/UPDATE project_environments\s+SET deployed_rev/, moved),
    });
    const [preview] = await envRows(w.ownProject);
    expect([preview!.org_id, preview!.deployed_rev, preview!.deployed_state_json]).toEqual([w.orgB, null, null]);
  });

  test("a failed write connects nothing: a save leaves no usable token, and a Re-check can be run again", async () => {
    const w = await world();
    // The write fails inside the batch, after the statement that connects the token.
    const trigger = `fail_${tag()}`;
    const whileWritesFail = async (run: () => Promise<Answer>) => {
      await db
        .prepare(
          `CREATE TRIGGER ${trigger} BEFORE INSERT ON project_environments WHEN NEW.project_id = '${w.ownProject}' BEGIN SELECT RAISE(ABORT, 'write failed'); END`,
        )
        .run();
      try {
        return await run();
      } finally {
        await db.prepare(`DROP TRIGGER ${trigger}`).run();
      }
    };
    const path = `/api/orgs/${w.orgA}/cloudflare-tokens`;
    const save = await whileWritesFail(() => call(`${path}/verify-and-save`, { token: w.a.owner.token, body: { token: GOOD_TOKEN, accountId: ACCOUNT_A } }));
    expect(save.status).toBe(500);
    expect((await call(path, { token: w.a.owner.token })).body.tokens).toEqual([]);
    const ref = await pendingRef(w, w.a.owner);
    const recheck = () => call(`${path}/${ref}/recheck`, { token: w.a.owner.token, body: { projectId: w.ownProject } });
    expect((await whileWritesFail(recheck)).status).toBe(500);
    expect(await envRows(w.ownProject)).toEqual([]);
    const again = await recheck();
    expect([again.status, again.body.environments?.length]).toEqual([200, 2]);
  });

  test("replacing a token retries its revoke once, and says so when it is still active", async () => {
    const w = await world();
    const save = (extra: Record<string, unknown>, useEnv?: StudioApiEnv) =>
      call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
        token: w.a.owner.token,
        body: { token: GOOD_TOKEN, accountId: ACCOUNT_A, ...extra },
        env: useEnv,
      });
    const status = async (ref: string) =>
      (await db.prepare("SELECT status FROM deploy_tokens WHERE token_ref = ?").bind(ref).first<{ status: string }>())?.status;
    const first = (await save({})).body.tokenRef as string;
    const second = await save({ replaceTokenRef: first }, dbFails(1));
    expect(second.status, second.text).toBe(201);
    expect(second.body.replacedTokenNotRevoked).toBeUndefined();
    expect(await status(first)).toBe("revoked");

    const third = await save({ replaceTokenRef: second.body.tokenRef }, dbFails(2));
    expect(third.status, third.text).toBe(201);
    expect(third.body.replacedTokenNotRevoked).toEqual({ tokenRef: second.body.tokenRef, code: "REVOKE_FAILED" });
    expect(await status(second.body.tokenRef as string)).toBe("active");
    // The projects deploy with the new token either way.
    expect((await envRows(w.ownProject)).map((r) => r.token_ref)).toEqual([third.body.tokenRef, third.body.tokenRef]);
  });

  test("only a token of the organization is replaced, and not another member's pending one", async () => {
    const w = await world();
    const bToken = (await tokenRows(w.orgB))[0]!.token_ref as string;
    const pending = await pendingRef(w, w.a.admin);
    for (const replaceTokenRef of [bToken, pending]) {
      const res = await call(`/api/orgs/${w.orgA}/cloudflare-tokens/verify-and-save`, {
        token: w.a.builder.token,
        body: { token: GOOD_TOKEN, accountId: ACCOUNT_A, replaceTokenRef },
      });
      expect(res.body.replacedTokenNotRevoked).toEqual({ tokenRef: replaceTokenRef, code: "TOKEN_NOT_FOUND" });
      expect((await db.prepare("SELECT status FROM deploy_tokens WHERE token_ref = ?").bind(replaceTokenRef).first<{ status: string }>())?.status).toBe(
        "active",
      );
    }
  });

  test("event metadata is small, and what looks like a credential is redacted", async () => {
    const w = await world();
    // Made up, in the shape of a Cloudflare token (40 characters); built here so no scanner reads it as one.
    const opaque = "Ab3-".repeat(10);
    for (const [path, step] of [
      ["cloudflare-tokens/funnel-event", "wizard_opened"],
      ["onboarding-events", "project_created"],
    ]) {
      const send = (metadata: unknown) =>
        call(`/api/orgs/${w.orgA}/${path}`, {
          token: w.a.viewer.token,
          body: { step, metadata, ...(path === "onboarding-events" ? { source: opaque, templateId: opaque } : {}) },
        });
      const tooBig = await send({ note: "x ".repeat(FUNNEL_METADATA_MAX_BYTES) });
      expect(tooBig.status).toBe(400);
      const kept = await send({ from: "home", count: 2, note: `pasted ${opaque} here`, nested: { list: [opaque] }, [opaque]: true, apiToken: "short" });
      expect(kept.status, kept.text).toBe(201);
      expect(kept.body.event.metadata).toMatchObject({ from: "home", count: 2 });
      expect(kept.text).not.toContain(opaque);
      expect(kept.text).not.toContain('"short"');
    }
    const stored = JSON.stringify([
      await funnelRows(w.orgA),
      (await db.prepare("SELECT * FROM studio_onboarding_events WHERE org_id = ?").bind(w.orgA).all()).results,
    ]);
    expect(stored).not.toContain(opaque);
  });
});
