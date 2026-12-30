// Story 8.12: template sample data in the sandbox. A starter template's sample rows are written into the sandbox
// database on the project's first sandbox deploy, so Try your app's sample request returns real rows.
//
//   every template           -> rows that fit its own entity, in one workspace, no secret-looking field
//   first sandbox deploy     -> step sample_data succeeded; the sample request returns the rows
//   redeploy                 -> step skipped; nothing duplicated
//   rows changed or deleted  -> left as they are on the next deploy
//   table already had rows   -> nothing added, the person's rows only
//   seeding refused          -> skipped with what/why/fix, nothing half-written, the next try adds them
//   not a template project   -> no sample_data step, no rows; a template undone by a replace import -> the same
//   environment (BYOC) deploy -> never seeded
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app, ensureStudioD1Schema, getStudioSandboxPlatform, resetStudioDeployTestState } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { STUDIO_PREVIEW_WORKSPACE } from "../src/preview-workspace.ts";
import {
  SAMPLE_DATA_MARKER_TABLE,
  STARTER_TEMPLATE_SAMPLE_DATA,
  descendsFromRevision,
  sampleRowId,
  seedSandboxSampleData,
  validateSampleRows,
} from "../src/template-sample-data.ts";
import type { RevisionLink } from "../src/template-sample-data.ts";
import { DurableSandboxPlatform } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { entityDdl, parseEntities } from "@tangebricks/sdk";
import { toSdkEntity } from "@tangebricks/blueprint";
import type { EntityDefinition } from "@tangebricks/blueprint";
import picker from "../../studio-web/src/presets-data.json";
import { STARTER_TEMPLATES } from "../src/templates.ts";
import { isSecretColumnName } from "../../../packages/deploy/src/worker/data-browser.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
};

async function call(
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await app.fetch(new Request(`https://example.test${path}`, { method: rawBody !== undefined ? "POST" : "GET", headers, body: rawBody }), TEST_ENV);
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, text, body };
}

let counter = 0;

async function owner(label: string): Promise<{ token: string; orgId: string; headers: Record<string, string> }> {
  counter += 1;
  const tag = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", {
    body: { email: `sample-data-${label}-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Sample" },
  });
  expect(signup.status).toBe(201);
  const token = signup.body.token as string;
  const org = await call("/api/orgs", { token, body: { name: "Sample Data Org", slug: `sample-data-${tag}` } });
  const orgId = org.body.id as string;
  return { token, orgId, headers: { "x-org-id": orgId } };
}

/** A project made from a starter template, as the create-with-template path makes it. */
async function templateProject(label: string, templateId = "ai-credits-saas") {
  const who = await owner(label);
  const project = `sbx-sd-${label}-${counter}`;
  const created = await call("/api/projects", { token: who.token, headers: who.headers, body: { project, orgId: who.orgId, templateId } });
  expect(created.status, created.text).toBe(201);
  return { ...who, project };
}

async function deploy(w: { project: string; token: string; headers: Record<string, string> }) {
  const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} });
  expect(deployed.status, deployed.text).toBe(200);
  const read = await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: w.headers });
  expect(read.status, read.text).toBe(200);
  const steps = read.body.lastDeploy.steps as Array<{ stepName: string; status: string; action: string; summary: string; durationMs: number | null }>;
  return { deployed: deployed.body, steps, sampleStep: steps.find((s) => s.stepName === "sample_data") ?? null };
}

async function sample(w: { project: string; token: string; headers: Record<string, string> }, entity = "sample_usage_entries") {
  const read = await call(`/api/projects/${w.project}/sandbox/app/data/${entity}`, { token: w.token, headers: w.headers });
  expect(read.status, read.text).toBe(200);
  return read.body as { ok: boolean; table: string; rows: Array<Record<string, unknown>>; truncated: boolean };
}

function sandboxDb(sandboxId: string) {
  const bindings = getStudioSandboxPlatform().getDatabaseBindings(sandboxId);
  expect(bindings).not.toBeNull();
  return bindings!;
}

const AI_CREDITS_TITLES = STARTER_TEMPLATE_SAMPLE_DATA["ai-credits-saas"].tables.sample_usage_entries!.map((r) => r.title);

beforeEach(async () => {
  resetStudioDeployTestState();
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
  await ensureStudioD1Schema(studioDb);
});

afterEach(() => {
  resetStudioDeployTestState();
});

describe("Story 8.12: the templates' sample rows", () => {
  it("every starter template has sample rows for each of its data tables, and they fit its entities", () => {
    expect(Object.keys(STARTER_TEMPLATE_SAMPLE_DATA).sort()).toEqual(Object.keys(STARTER_TEMPLATES).sort());
    for (const [templateId, descriptor] of Object.entries(STARTER_TEMPLATES)) {
      const sampleData = STARTER_TEMPLATE_SAMPLE_DATA[templateId as keyof typeof STARTER_TEMPLATE_SAMPLE_DATA];
      expect(sampleData.workspaceId, templateId).toBe(STUDIO_PREVIEW_WORKSPACE);
      // Every declared table gets rows, so every template's sample request shows data.
      expect(Object.keys(sampleData.tables).sort(), templateId).toEqual(descriptor.state.entities.map((e) => e.name).sort());
      for (const entity of descriptor.state.entities) {
        const rows = sampleData.tables[entity.name]!;
        expect(rows.length, `${templateId} ${entity.name}`).toBeGreaterThanOrEqual(3);
        expect(validateSampleRows(entity, rows), `${templateId} ${entity.name}`).toEqual([]);
        for (const row of rows) {
          for (const column of Object.keys(row)) expect(isSecretColumnName(column), column).toBe(false);
          for (const value of Object.values(row)) {
            if (typeof value === "string") expect(value).not.toMatch(/sk_(live|test)_|@|https?:\/\/|password|token|secret/i);
          }
        }
      }
    }
    // The AI credits template's rows are its people and their credits.
    expect(AI_CREDITS_TITLES.join(" ")).toMatch(/credits/);
    expect(new Set(AI_CREDITS_TITLES.map((t) => String(t).split(/ |'s /).slice(0, 2).join(" "))).size).toBeGreaterThanOrEqual(3);
  });

  it("refuses rows that don't fit the entity", () => {
    const entity = {
      name: "listings",
      fields: [
        { name: "title", type: "text", required: true, maxLength: 10 },
        { name: "price_cents", type: "number", required: true },
        { name: "status", type: "enum", values: ["active", "archived"] },
        { name: "meta", type: "json" },
      ],
    };
    expect(validateSampleRows(entity, [{ title: "Mug", price_cents: 100, status: "active" }])).toEqual([]);
    expect(validateSampleRows(entity, [{ price_cents: 100 }])).toEqual(["listings row 1: title is required"]);
    expect(validateSampleRows(entity, [{ title: "A very long title", price_cents: "100" as unknown as number, status: "sold" }])).toEqual([
      "listings row 1: title is longer than 10",
      "listings row 1: price_cents must be a number",
      "listings row 1: status must be one of active, archived",
    ]);
    expect(validateSampleRows(entity, [{ title: "Mug", price_cents: 1, colour: "red", meta: "{}" }])).toEqual([
      "listings row 1: colour is not a field of listings",
      "listings row 1: meta is a json field, which sample rows don't fill",
    ]);
  });
});

describe("Story 8.12: the first sandbox deploy of a template project writes its sample rows", () => {
  it("first deploy adds them and the sample request returns them; a redeploy adds nothing", async () => {
    const w = await templateProject("first");
    const first = await deploy(w);
    const names = first.steps.map((s) => s.stepName);
    // Reported after the data tables, timed like every other step.
    expect(names.indexOf("sample_data")).toBe(names.indexOf("data_schema") + 1);
    expect(first.sampleStep).toMatchObject({
      status: "succeeded",
      action: "create",
      summary: `Added ${AI_CREDITS_TITLES.length} sample rows to sample_usage_entries.`,
    });
    expect(typeof first.sampleStep!.durationMs).toBe("number");

    const read = await sample(w);
    expect(read).toMatchObject({ ok: true, table: "ent_sample_usage_entries", truncated: false });
    expect(read.rows.map((r) => r.title).sort()).toEqual([...AI_CREDITS_TITLES].sort());
    for (const row of read.rows) {
      expect(row.workspace_id).toBe(STUDIO_PREVIEW_WORKSPACE);
      expect(String(row.id)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    }

    const again = await deploy(w);
    expect(again.sampleStep).toMatchObject({
      status: "skipped",
      action: "unchanged",
      summary: "The sample rows were added on the first deploy, so your data is left as it is.",
    });
    expect((await sample(w)).rows).toHaveLength(AI_CREDITS_TITLES.length);
  });

  it("never brings back a deleted sample row or overwrites an edited one", async () => {
    const w = await templateProject("edited");
    const first = await deploy(w);
    const db = sandboxDb(first.deployed.sandboxId as string);
    const [id1, id2] = [sampleRowId("ai-credits-saas", "sample_usage_entries", 0), sampleRowId("ai-credits-saas", "sample_usage_entries", 1)];
    await db.rawD1.prepare('DELETE FROM "ent_sample_usage_entries" WHERE "id" = ?1').bind(id1).run();
    await db.rawD1.prepare('UPDATE "ent_sample_usage_entries" SET "title" = ?1 WHERE "id" = ?2').bind("Renamed by me", id2).run();

    await deploy(w);
    const rows = (await sample(w)).rows;
    expect(rows).toHaveLength(AI_CREDITS_TITLES.length - 1);
    expect(rows.find((r) => r.id === id1)).toBeUndefined();
    expect(rows.find((r) => r.id === id2)?.title).toBe("Renamed by me");
  });

  it("adds nothing to a table that already has rows, and never seeds it later", async () => {
    const w = await templateProject("had-rows");
    const first = await deploy(w);
    const db = sandboxDb(first.deployed.sandboxId as string);
    // As if the sandbox were made before sample data existed: the person's own row, no marker.
    await db.rawD1.prepare(`DELETE FROM "${SAMPLE_DATA_MARKER_TABLE}"`).run();
    await db.rawD1.prepare('DELETE FROM "ent_sample_usage_entries"').run();
    await db.rawD1
      .prepare('INSERT INTO "ent_sample_usage_entries" ("id", "workspace_id", "title", "status") VALUES (?1, ?2, ?3, ?4)')
      .bind("mine-1", "ws_team", "My own row", "active")
      .run();

    const second = await deploy(w);
    expect(second.sampleStep).toMatchObject({ status: "skipped", summary: "sample_usage_entries already has rows, so no sample rows were added." });
    // Emptied by the person afterwards: still not seeded, and the step says why (review 8.12, fix 6: the marker's
    // rows_added is 0, so it was the person's rows, not sample rows, that were there).
    await db.rawD1.prepare('DELETE FROM "ent_sample_usage_entries"').run();
    const third = await deploy(w);
    expect(third.sampleStep?.summary).toBe("sample_usage_entries already had your rows, so no sample rows were added.");
    expect((await sample(w)).rows).toEqual([]);
  });

  it("a refused write is reported as what, why and how to retry; nothing is half-written and the next try adds the rows", async () => {
    const w = await templateProject("refused");
    const first = await deploy(w);
    const db = sandboxDb(first.deployed.sandboxId as string);
    await db.rawD1.prepare(`DELETE FROM "${SAMPLE_DATA_MARKER_TABLE}"`).run();
    await db.rawD1.prepare('DELETE FROM "ent_sample_usage_entries"').run();

    const full: D1Like = {
      prepare: (sql: string) => db.d1Binding.prepare(sql),
      batch: async () => {
        throw Object.assign(new Error("cap reached"), { name: "SandboxGuardrailError", code: "SANDBOX_STORAGE_CAP_EXCEEDED" });
      },
    } as unknown as D1Like;
    const entities = STARTER_TEMPLATES["ai-credits-saas"].state.entities;
    const refused = await seedSandboxSampleData({ templateId: "ai-credits-saas", entities, readDb: db.rawD1, writeDb: full, nowIso: new Date().toISOString() });
    expect(refused).toEqual({
      action: "unchanged",
      status: "skipped",
      summary: "Sample data wasn't added because the sandbox database is full. Your app works without it; make room and deploy again to add it.",
      rowsAdded: 0,
    });
    expect((await db.rawD1.prepare(`SELECT * FROM "${SAMPLE_DATA_MARKER_TABLE}"`).all()).results ?? []).toEqual([]);
    expect((await sample(w)).rows).toEqual([]);

    // Review 8.12, fix 3: only an error that can clear promises a retry.
    const seedWith = (batchError: Error) =>
      seedSandboxSampleData({
        templateId: "ai-credits-saas",
        entities,
        readDb: db.rawD1,
        writeDb: { ...full, batch: async () => Promise.reject(batchError) } as unknown as D1Like,
        nowIso: new Date().toISOString(),
      });
    expect((await seedWith(new Error("CHECK constraint failed: title"))).summary).toBe(
      "Sample data wasn't added because the sandbox database refused the rows. Your app works without it.",
    );
    expect((await seedWith(new Error("Network connection lost."))).summary).toBe(
      "Sample data wasn't added because the sandbox database didn't answer. Your app works without it; deploy again to try once more.",
    );

    // The deploy after a refusal tries again.
    const retried = await deploy(w);
    expect(retried.sampleStep).toMatchObject({ status: "succeeded" });
    expect((await sample(w)).rows).toHaveLength(AI_CREDITS_TITLES.length);
  });

  it("seeds every template's table on its first deploy", async () => {
    for (const [templateId, sampleData] of Object.entries(STARTER_TEMPLATE_SAMPLE_DATA)) {
      const w = await templateProject(`each-${templateId.slice(0, 8)}`, templateId);
      const first = await deploy(w);
      expect(first.sampleStep, templateId).toMatchObject({ status: "succeeded" });
      for (const [entity, rows] of Object.entries(sampleData.tables)) {
        const read = await sample(w, entity);
        expect(read.rows.map((r) => r.title).sort(), templateId).toEqual(rows.map((r) => r.title).sort());
      }
    }
  });
});

describe("Story 8.12: only template projects' sandboxes are seeded", () => {
  it("a project that is not from a template, or whose template was replaced by an import, gets no sample rows", async () => {
    const w = await owner("plain");
    const project = `sbx-sd-plain-${counter}`;
    expect((await call(`/api/orgs/${w.orgId}/projects`, { token: w.token, body: { project } })).status).toBe(201);
    // The template's bundle imported without naming the template: not recorded as a template project.
    const bundle = { ...STARTER_TEMPLATES["ai-credits-saas"].bundle, project };
    const imported = await call(`/api/projects/${project}/import`, { token: w.token, headers: w.headers, body: { bundle, mode: "replace" } });
    expect(imported.status, imported.text).toBe(200);
    const plain = await deploy({ ...w, project });
    expect(plain.sampleStep).toBeNull();
    expect((await sample({ ...w, project })).rows).toEqual([]);

    // Named by the picker: recorded, and a later deploy into the still-empty table seeds it.
    const picked = await call(`/api/projects/${project}/import`, {
      token: w.token,
      headers: w.headers,
      body: { bundle, mode: "replace", templateId: "ai-credits-saas" },
    });
    expect(picked.status, picked.text).toBe(200);
    expect((await deploy({ ...w, project })).sampleStep).toMatchObject({ status: "succeeded" });

    // A template project whose blueprint is replaced by an import naming no template is no longer one.
    const t = await templateProject("replaced");
    const replaced = await call(`/api/projects/${t.project}/import`, {
      token: t.token,
      headers: t.headers,
      body: { bundle: { ...STARTER_TEMPLATES["ai-credits-saas"].bundle, project: t.project }, mode: "replace" },
    });
    expect(replaced.status, replaced.text).toBe(200);
    const after = await deploy(t);
    expect(after.sampleStep).toBeNull();
    expect((await sample(t)).rows).toEqual([]);
  });

  it("an environment (BYOC) deploy of a template project never writes sample rows", async () => {
    const w = await templateProject("byoc");
    const token = await call(`/api/orgs/${w.orgId}/cloudflare-tokens/verify-and-save`, {
      token: w.token,
      headers: w.headers,
      body: { apiToken: "cf_valid_token_sample_data_test_1234567890", accountId: "0123456789abcdef0123456789abcdef", accountName: "Sample Data Test Account" },
    });
    expect(token.status, token.text).toBe(201);
    expect((await call(`/api/projects/${w.project}/build`, { token: w.token, headers: w.headers, body: {} })).status).toBe(200);
    const deployed = await call(`/api/projects/${w.project}/environments/preview/deploy`, { token: w.token, headers: w.headers, body: {} });
    expect(deployed.status, deployed.text).toBe(200);
    expect(deployed.text).not.toContain("sample_data");
    for (const title of AI_CREDITS_TITLES) expect(deployed.text).not.toContain(String(title));
    const steps = await studioDb.prepare("SELECT step_name FROM deployment_steps WHERE project_id = ?").bind(w.project).all<{ step_name: string }>();
    expect((steps.results ?? []).map((s) => s.step_name)).not.toContain("sample_data");
    // No sandbox was made, so there is nothing to read.
    expect((await call(`/api/projects/${w.project}/sandbox/app/data/sample_usage_entries`, { token: w.token, headers: w.headers })).status).toBe(404);
  });
});

const doNamespace = (env as unknown as { SANDBOX_DO: SandboxDoNamespace }).SANDBOX_DO;

/** A sandbox database in its Durable Object (DO SQLite, each batch one transaction), with the template's table. */
async function doSandbox(label: string, extraEntities: EntityDefinition[] = []) {
  const tag = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  const platform = new DurableSandboxPlatform(doNamespace, `sbx-sd-do-${tag}`);
  const db = await platform.ensureDatabase(`sbx-sd-do-${tag}`);
  const entities = [...STARTER_TEMPLATES["ai-credits-saas"].state.entities, ...extraEntities] as EntityDefinition[];
  const parsed = parseEntities(entities.map(toSdkEntity), new Set(), "free", { skipRelationTargets: true });
  if (!parsed.ok) throw new Error("entities did not parse");
  for (const entity of parsed.entities) await db.rawD1.exec(entityDdl(entity));
  return { db, entities };
}

const countOf = async (db: D1Like, table: string) => Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n ?? 0);

describe("Story 8.12 review fixes", () => {
  it("fix 1: a slug deleted with its org and made again blank in another org is not a template project", async () => {
    const a = await owner("org-a");
    const project = `sbx-sd-reuse-${counter}`;
    expect((await call("/api/projects", { token: a.token, headers: a.headers, body: { project, orgId: a.orgId, templateId: "ai-credits-saas" } })).status).toBe(
      201,
    );
    const deleted = await app.fetch(
      new Request(`https://example.test/api/orgs/${a.orgId}`, { method: "DELETE", headers: { authorization: `Bearer ${a.token}` } }),
      TEST_ENV,
    );
    expect(deleted.status, await deleted.text()).toBe(200);
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM studio_project_templates WHERE project_id = ?").bind(project).first()).toEqual({ n: 0 });

    const b = await owner("org-b");
    expect((await call(`/api/orgs/${b.orgId}/projects`, { token: b.token, body: { project } })).status).toBe(201);
    // The reused slug starts blank (its old state is purged). Org B then declares the same sample_usage_entries table by a plain
    // import (no template), so the template's rows would fit: only the cleared, org-scoped record keeps them out.
    const imported = await call(`/api/projects/${project}/import`, {
      token: b.token,
      headers: b.headers,
      body: { bundle: { ...STARTER_TEMPLATES["ai-credits-saas"].bundle, project }, mode: "replace" },
    });
    expect(imported.status, imported.text).toBe(200);
    const deployedB = await deploy({ ...b, project });
    expect(deployedB.sampleStep).toBeNull();
    expect(deployedB.steps.map((st) => st.stepName)).toContain("data_schema");
    expect((await sample({ ...b, project })).rows).toEqual([]);

    // The record is also scoped by org when it is read: a row left under another org is not this project's template.
    // (Of the deleted org the database takes no row any more.)
    await studioDb
      .prepare("INSERT INTO studio_project_templates (project_id, org_id, template_id, revision, applied_at) VALUES (?, ?, ?, ?, ?)")
      .bind(project, (await owner("org-c")).orgId, "ai-credits-saas", 1, new Date().toISOString())
      .run();
    expect((await deploy({ ...b, project })).sampleStep).toBeNull();
  });

  it("fix 1: a blank create clears an earlier template record of that slug", async () => {
    const w = await templateProject("blank-again");
    expect((await call(`/api/orgs/${w.orgId}/projects`, { token: w.token, body: { project: w.project } })).status).toBe(201);
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM studio_project_templates WHERE project_id = ?").bind(w.project).first()).toEqual({ n: 0 });
  });

  it("fix 2: after the template's Undo, an own entity of the same name gets no sample rows", async () => {
    const w = await owner("undo");
    const project = `sbx-sd-undo-${counter}`;
    expect((await call(`/api/orgs/${w.orgId}/projects`, { token: w.token, body: { project } })).status).toBe(201);
    const bundle = { ...STARTER_TEMPLATES["ai-credits-saas"].bundle, project };
    const applied = await call(`/api/projects/${project}/import`, {
      token: w.token,
      headers: w.headers,
      body: { bundle, mode: "replace", templateId: "ai-credits-saas" },
    });
    expect(applied.status, applied.text).toBe(200);
    const templateRevision = applied.body.revision as number;
    const undone = await call(`/api/projects/${project}/revert`, { token: w.token, headers: w.headers, body: { targetRevision: templateRevision - 1 } });
    expect(undone.status, undone.text).toBe(200);
    const own = await call(`/api/projects/${project}/ops`, {
      token: w.token,
      headers: w.headers,
      body: {
        ops: [
          { opId: "u-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
          {
            opId: "u-own",
            type: "add_entity",
            entity: {
              name: "sample_usage_entries",
              fields: [
                { name: "title", type: "text", required: true },
                { name: "status", type: "enum", values: ["active", "archived"] },
              ],
            },
          },
        ],
      },
    });
    expect(own.status, own.text).toBe(200);
    const deployed = await deploy({ ...w, project });
    expect(deployed.sampleStep).toBeNull();
    expect((await sample({ ...w, project })).rows).toEqual([]);
  });

  it("fix 2: the revision walk follows parents and reverts", () => {
    const links = new Map<number, RevisionLink>(
      [
        { revision: 3, parentRevision: 2, summary: "Import" },
        { revision: 4, parentRevision: 3, summary: "Add a field" },
        { revision: 5, parentRevision: 4, summary: "Revert to revision 2" },
        { revision: 6, parentRevision: 5, summary: "Revert to revision 4" },
      ].map((l) => [l.revision, l]),
    );
    expect(descendsFromRevision(links, 4, 3)).toBe(true);
    expect(descendsFromRevision(links, 5, 3)).toBe(false);
    expect(descendsFromRevision(links, 6, 3)).toBe(true);
    expect(descendsFromRevision(links, 2, 3)).toBe(false);
    expect(descendsFromRevision(new Map(), 9, 3)).toBe(false);
  });

  it("fix 3: an older sandbox table missing a column gets no sample rows, with its own sentence and no retry promise", async () => {
    const w = await templateProject("old-table");
    const first = await deploy(w);
    const db = sandboxDb(first.deployed.sandboxId as string);
    await db.rawD1.prepare(`DELETE FROM "${SAMPLE_DATA_MARKER_TABLE}"`).run();
    await db.rawD1.prepare('DROP TABLE "ent_sample_usage_entries"').run();
    await db.rawD1
      .prepare(
        'CREATE TABLE "ent_sample_usage_entries" ("id" TEXT PRIMARY KEY, "workspace_id" TEXT NOT NULL, "title" TEXT NOT NULL, "created_at" TEXT, "updated_at" TEXT)',
      )
      .run();
    const second = await deploy(w);
    expect(second.sampleStep).toMatchObject({
      status: "skipped",
      summary: "The sandbox's sample_usage_entries table has no status column, so no sample rows were added.",
    });
    expect(second.sampleStep!.summary).not.toMatch(/deploy again/);
    expect((await sample(w)).rows).toEqual([]);
  });

  it("fix 4: sample row ids are fixed, UUID-shaped and unique, so a relation can point at one", async () => {
    const ids = STARTER_TEMPLATE_SAMPLE_DATA["ai-credits-saas"].tables.sample_usage_entries!.map((_, i) =>
      sampleRowId("ai-credits-saas", "sample_usage_entries", i),
    );
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toHaveLength(36);
    expect(sampleRowId("ai-credits-saas", "sample_usage_entries", 0)).toBe(ids[0]);

    const invoices: EntityDefinition = {
      name: "invoices",
      workspaceScoped: true,
      fields: [
        { name: "title", type: "text", required: true, maxLength: 200 },
        { name: "ledger", type: "relation", relation: "sample_usage_entries", required: false },
      ],
    } as EntityDefinition;
    const { db, entities } = await doSandbox("relation", [invoices]);
    const seeded = await seedSandboxSampleData({
      templateId: "ai-credits-saas",
      entities,
      readDb: db.rawD1,
      writeDb: db.d1Binding,
      nowIso: new Date().toISOString(),
    });
    expect(seeded.status).toBe("succeeded");
    await db.rawD1
      .prepare('INSERT INTO "ent_invoices" ("id", "workspace_id", "title", "ledger") VALUES (?1, ?2, ?3, ?4)')
      .bind(crypto.randomUUID(), STUDIO_PREVIEW_WORKSPACE, "Invoice for the Starter plan", ids[0])
      .run();
    expect(await countOf(db.rawD1, "ent_invoices")).toBe(1);
  });

  it("fix 5: on the sandbox's Durable Object, a row refused mid-batch leaves no rows and no marker", async () => {
    const { db, entities } = await doSandbox("mid-batch");
    // The third sample row ("Ben Okafor bought ...") breaks this table's own rule; rows 1-2 and the marker go first.
    await db.rawD1.exec('DROP TABLE "ent_sample_usage_entries"');
    await db.rawD1.exec(
      `CREATE TABLE "ent_sample_usage_entries" ("id" TEXT PRIMARY KEY, "workspace_id" TEXT NOT NULL, "title" TEXT NOT NULL CHECK ("title" NOT LIKE 'Ben%'), "status" TEXT, "created_at" TEXT NOT NULL DEFAULT (datetime('now')), "updated_at" TEXT NOT NULL DEFAULT (datetime('now')))`,
    );
    const refused = await seedSandboxSampleData({
      templateId: "ai-credits-saas",
      entities,
      readDb: db.rawD1,
      writeDb: db.d1Binding,
      nowIso: new Date().toISOString(),
    });
    expect(refused).toMatchObject({
      status: "skipped",
      rowsAdded: 0,
      summary: "Sample data wasn't added because the sandbox database refused the rows. Your app works without it.",
    });
    expect(await countOf(db.rawD1, "ent_sample_usage_entries")).toBe(0);
    expect(await countOf(db.rawD1, SAMPLE_DATA_MARKER_TABLE)).toBe(0);
  });

  it("fix 7: a row written after the count and before the batch is not joined by sample rows", async () => {
    const { db, entities } = await doSandbox("race");
    // The person's write lands right after Studio counted the table empty.
    const racing: D1Like = {
      ...db.rawD1,
      prepare: (sql: string) => {
        const stmt = db.rawD1.prepare(sql);
        if (!/COUNT\(\*\)/.test(sql)) return stmt;
        return {
          ...stmt,
          first: async <T>() => {
            const counted = await stmt.first<T>();
            await db.rawD1
              .prepare('INSERT INTO "ent_sample_usage_entries" ("id", "workspace_id", "title", "status") VALUES (?1, ?2, ?3, ?4)')
              .bind(crypto.randomUUID(), "ws_team", "Written by the app", "active")
              .run();
            return counted;
          },
        } as typeof stmt;
      },
    } as D1Like;
    const outcome = await seedSandboxSampleData({
      templateId: "ai-credits-saas",
      entities,
      readDb: racing,
      writeDb: db.d1Binding,
      nowIso: new Date().toISOString(),
    });
    expect(outcome).toMatchObject({
      status: "skipped",
      rowsAdded: 0,
      summary: "sample_usage_entries got rows of its own while Studio was adding the sample rows, so none were added.",
    });
    const rows = (await db.rawD1.prepare('SELECT "title" FROM "ent_sample_usage_entries"').all<{ title: string }>()).results ?? [];
    expect(rows.map((r) => r.title)).toEqual(["Written by the app"]);
    expect(await countOf(db.rawD1, SAMPLE_DATA_MARKER_TABLE)).toBe(0);
    // The next try sees the person's row and leaves the table to them.
    const next = await seedSandboxSampleData({
      templateId: "ai-credits-saas",
      entities,
      readDb: db.rawD1,
      writeDb: db.d1Binding,
      nowIso: new Date().toISOString(),
    });
    expect(next.summary).toBe("sample_usage_entries already has rows, so no sample rows were added.");
  });

  it("fix 8: the picker's bundle is recorded; a bundle naming a template it is not is not; a metadata.source bundle never lands", async () => {
    const w = await owner("match");
    const project = `sbx-sd-match-${counter}`;
    expect((await call(`/api/orgs/${w.orgId}/projects`, { token: w.token, body: { project } })).status).toBe(201);
    const recorded = async () =>
      ((await studioDb.prepare("SELECT template_id FROM studio_project_templates WHERE project_id = ?").bind(project).first<{ template_id: string }>()) ?? null)
        ?.template_id ?? null;

    // Studio's picker sends its own copy of the preset (studio-web presets-data.json): it is the template.
    const pickerBundle = { ...(picker as Record<string, Record<string, unknown>>)["ai-credits-saas"], project };
    const viaPicker = await call(`/api/projects/${project}/import`, {
      token: w.token,
      headers: w.headers,
      body: { bundle: pickerBundle, mode: "replace", templateId: "ai-credits-saas" },
    });
    expect(viaPicker.status, viaPicker.text).toBe(200);
    expect(await recorded()).toBe("ai-credits-saas");

    // Named, but the bundle is another template's: not recorded (the record goes).
    const other = { ...STARTER_TEMPLATES.marketplace.bundle, project };
    const mismatch = await call(`/api/projects/${project}/import`, {
      token: w.token,
      headers: w.headers,
      body: { bundle: other, mode: "replace", templateId: "ai-credits-saas" },
    });
    expect(mismatch.status, mismatch.text).toBe(200);
    expect(await recorded()).toBeNull();

    // metadata.source "presets/<id>": the bundle schema refuses the key, so such an import never lands and the record
    // it would set or clear is left as it was.
    expect(
      (
        await call(`/api/projects/${project}/import`, {
          token: w.token,
          headers: w.headers,
          body: { bundle: pickerBundle, mode: "replace", templateId: "ai-credits-saas" },
        })
      ).status,
    ).toBe(200);
    const sourced = { ...other, metadata: { ...(other.metadata as Record<string, unknown>), source: "presets/marketplace" } };
    const bySource = await call(`/api/projects/${project}/import`, { token: w.token, headers: w.headers, body: { bundle: sourced, mode: "replace" } });
    expect(bySource.status).toBe(422);
    expect(await recorded()).toBe("ai-credits-saas");
  });

  it("fix 9: a create-with-template whose Blueprint DO import fails records nothing", async () => {
    const w = await owner("import-fails");
    const project = `sbx-sd-fail-${counter}`;
    const failingEnv: StudioApiEnv = {
      ...TEST_ENV,
      BLUEPRINT_DO: {
        ...rawEnv.BLUEPRINT_DO,
        idFromName: (name: string) => rawEnv.BLUEPRINT_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = rawEnv.BLUEPRINT_DO.get(id);
          return {
            fetch: (input: Request | string | URL, init?: RequestInit) =>
              String(input).includes("/import")
                ? Promise.resolve(Response.json({ error: { code: "BROKEN" } }, { status: 500 }))
                : real.fetch(input as Request, init),
          };
        },
      } as unknown as StudioApiEnv["BLUEPRINT_DO"],
    };
    const res = await app.fetch(
      new Request("https://example.test/api/projects", {
        method: "POST",
        headers: { authorization: `Bearer ${w.token}`, "content-type": "application/json", "x-org-id": w.orgId },
        body: JSON.stringify({ project, orgId: w.orgId, templateId: "ai-credits-saas" }),
      }),
      failingEnv,
    );
    await res.text();
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM studio_project_templates WHERE project_id = ?").bind(project).first()).toEqual({ n: 0 });
  });
});
