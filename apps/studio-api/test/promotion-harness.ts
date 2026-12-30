// A project on the fake Cloudflare control plane, driven through Studio's real routes (story 14.43).
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { applyMigration } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import type { StudioApiEnv } from "../src/index.ts";
import { appWithPlaceholderExecutors as studioApp } from "./placeholder-executors.ts";

const rawEnv = env as unknown as StudioApiEnv;
export const studioDb = rawEnv.STUDIO_DB as D1Like;
export const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
};

interface Answer {
  status: number;
  // The routes answer many shapes; each test reads the fields it is about.
  body: any;
}

let counter = 0;
const text = (name: string) => ({ name, type: "text", required: false });
export const notes = (...fields: string[]) => ({ name: "notes", workspaceScoped: true, fields: fields.map(text) });
export const cronWorkflow = (id: string, cron: string) => ({
  id,
  name: id,
  nodes: [{ id: "n_start", type: "core.webhook", label: "Start", data: { method: "post", cron } }],
  edges: [],
});

/** Signs up an owner and makes a project with core-auth, one entity (notes: title) and one cron workflow, ready to deploy. */
export async function startProject(name: string) {
  counter += 1;
  const project = `${name}-${counter}-${crypto.randomUUID().slice(0, 6)}`;
  for (const sql of [studioAuthOrgsSql, studioSecretVaultSql, cp5DeployTokensSql]) await applyMigration(studioDb, sql);
  let token = "";
  let orgId = "";
  const call = async (path: string, body?: unknown, as = token): Promise<Answer> => {
    const res = await studioApp.fetch(
      new Request(`https://example.test${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(as ? { authorization: `Bearer ${as}` } : {}),
          ...(orgId ? { "x-org-id": orgId } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      TEST_ENV,
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const ok = async (path: string, body?: unknown) => {
    const answer = await call(path, body);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)?.slice(0, 600)}`).toBeLessThan(300);
    return answer.body;
  };
  token = (await ok("/api/auth/signup", { email: `${project}@example.com`, password: "OwnerPassword123!", displayName: "Owner" })).token;
  orgId = (await ok("/api/orgs", { name: project, slug: project })).id;
  await ok(`/api/orgs/${orgId}/projects`, { project });
  await ok(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: `cf_scoped_valid_token_${project}_least_privilege`, projectId: project });

  let op = 0;
  const edit = (...ops: Array<Record<string, unknown>>) =>
    ok(`/api/projects/${project}/ops`, { summary: "edit", ops: ops.map((o) => ({ opId: `op_${counter}_${++op}`, ...o })) });
  const secret = (secretName: string, ref: string, targetId = "core-auth") =>
    ok(`/api/projects/${project}/secrets`, {
      ref,
      kind: "brick_secret",
      label: secretName,
      appOrBrick: targetId,
      value: `value-of-${ref}-0123456789`,
      bindTarget: { targetKind: "brick", targetId, secretName },
    });
  await edit(
    ...["multi-workspace", "core-auth", "dynamic-entities"].map((brickId) => ({
      type: "enable_brick",
      brickId,
      config: brickId === "core-auth" ? { authProfile: "paid" } : {},
    })),
    { type: "set_identity", identity: "core-auth" },
    { type: "add_entity", entity: notes("title") },
    { type: "add_workflow", workflow: cronWorkflow("wf-first", "0 5 * * *") },
  );
  for (const each of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) await secret(each, `sec_${each.toLowerCase()}`);

  const at = (envName: string, what: string) => `/api/projects/${project}/environments/${envName}/${what}`;
  return {
    project,
    orgId,
    call,
    ok,
    edit,
    secret,
    plan: (envName: string, body: object = {}) => call(at(envName, "plan"), body),
    /** Deploys (or, for production, promotes); a destructive change is confirmed by exactly the names the answer asks for. */
    ship: async (envName: "preview" | "production", body: object = {}) => {
      const path = at(envName, envName === "preview" ? "deploy" : "promote");
      const first = await call(path, body);
      const names = first.body?.error?.requiredMigrationNames as string[] | undefined;
      return names ? call(path, { ...body, confirmDestructive: true, confirmedMigrationNames: names }) : first;
    },
    /** One call of an environment's route, confirming nothing. */
    send: (envName: string, action: string, body: object = {}) => call(at(envName, action), body),
    /** What Studio recorded for the environment. */
    recorded: async (envName: string) => {
      const row = await studioDb
        .prepare("SELECT deployed_rev, build_hash, deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = ?")
        .bind(project, envName)
        .first<{ deployed_rev: number; build_hash: string; deployed_state_json: string | null }>();
      return { rev: row!.deployed_rev, buildHash: row!.build_hash, state: JSON.parse(row!.deployed_state_json ?? "{}") };
    },
  };
}

export type TestProject = Awaited<ReturnType<typeof startProject>>;
