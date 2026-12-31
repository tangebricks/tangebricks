// Issue #218: the secrets Studio derives for one project from its root PX_TELEMETRY_SECRET, and the answer when it has none.
//
// Story 14.37: they belong to one project, not to its name. A name can be used again after a delete, so each project gets an
// id of its own when its row is made (`projects.unique_id`), and every secret comes from the root secret, the name and that id.
// The id goes with the row; a new display name or another Cloudflare account does not change it.
//
// An app that was deployed before projects had ids keeps working with the secrets it was given until its environment is
// next deployed: the project's own record of that environment says which those are.
//
// Story 16.10: the same goes for a new root secret. While the one before it is set as PX_TELEMETRY_SECRET_OLD, Studio also
// accepts what was derived from that, and appsToDeployAgain says how many apps may still hold it.
import { heldProjectOf, projectGone } from "./held-project.ts";
import type { HeldProject } from "./held-project.ts";
import type { D1Like } from "@tangebricks/sdk";
import { deriveProjectSecret } from "@tangebricks/telemetry";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import { deriveWorkerAccessKey } from "./deploy-client.ts";
import { secretValueHashes } from "./deploy-secrets.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";
import { firstRowOnCurrentSchema } from "./studio-schema-check.ts";
import { orgStoppedSql } from "./suspension-sql.ts";

/** What the id of a project made by a Studio that gave no ids starts with; it is given on first use. */
export const MADE_BEFORE_IDS = "before-";

type SigningEnv = { STUDIO_DB: D1Like; PX_TELEMETRY_SECRET?: string; PX_TELEMETRY_SECRET_OLD?: string };
/** `stopped`: its organization is suspended, or everybody in it is. */
type ProjectId = { orgId: string; uniqueId: string; stopped?: boolean };

/** The HMAC key shared with deployed workers' /__px routes. No source fallback: a missing key fails the request. */
export function requireTelemetrySecret(env: { PX_TELEMETRY_SECRET?: string }): string {
  const secret = env.PX_TELEMETRY_SECRET;
  if (!secret || secret.trim().length === 0) {
    throw new Error("Missing required secret PX_TELEMETRY_SECRET");
  }
  return secret;
}

/** Studio's root secret, or null when it has none (never BETTER_AUTH_SECRET or another fallback). */
function rootSecretOf(env: SigningEnv): string | null {
  const root = env.PX_TELEMETRY_SECRET;
  return typeof root === "string" && root.trim().length > 0 ? root : null;
}

/** The root secrets an app's secrets may come from, the current one first; none when Studio has no current one. */
function rootSecretsOf(env: SigningEnv): string[] {
  const root = rootSecretOf(env);
  const old = env.PX_TELEMETRY_SECRET_OLD;
  return root === null ? [] : old?.trim() && old !== root ? [root, old] : [root];
}

/** The project that has this name now, or null. */
async function projectIdOf(db: D1Like, project: string): Promise<ProjectId | null> {
  type Row = { org_id: string; unique_id: string | null; stopped: number };
  const read = db.prepare(`SELECT org_id, unique_id, ${orgStoppedSql("projects.org_id")} AS stopped FROM projects WHERE project_id = ? LIMIT 1`).bind(project);
  let row = await firstRowOnCurrentSchema<Row>(db, ensureStudioD1Schema, read);
  if (row && !row.unique_id) {
    // Of two requests at once, one gives the id and both read it.
    await db
      .prepare(`UPDATE projects SET unique_id = '${MADE_BEFORE_IDS}' || lower(hex(randomblob(16))) WHERE project_id = ? AND unique_id IS NULL`)
      .bind(project)
      .run();
    row = await read.first<Row>();
  }
  return row?.unique_id ? { orgId: row.org_id, uniqueId: row.unique_id, ...(Number(row.stopped) === 1 ? { stopped: true } : {}) } : null;
}

/** What a project's secrets are derived for. A project name has no colon, so this is never another project's name. */
const signingName = (project: string, id: ProjectId) => `${project}:${id.uniqueId}`;

export interface ProjectSecrets extends HeldProject {
  /** What Studio signs a request to the project's app with, and the app checks (its PX_TELEMETRY_SECRET). */
  controlPlane: string;
  /** What the app signs its run reports with. */
  webhook: string;
  /** The key of the app's access gate in one environment. */
  accessKey(envName: string): Promise<string>;
  /**
   * The bindings a run inside Studio gets, as the project's deployed Worker has them: the derived secrets (the control-plane
   * one under the PX_TELEMETRY_SECRET name) and the project's name. Never the root secret.
   */
  bindings: { PX_PROJECT_ID: string; PX_TELEMETRY_SECRET: string; PX_TELEMETRY_WEBHOOK_SECRET: string };
}

/**
 * The secrets of `orgId`'s project (story 1.17); null when Studio has no root secret. The root secret itself never goes on the
 * wire or into a Worker. When the name is not `orgId`'s any more this answers 404: a request that began before the name
 * changed hands never gets the secrets of the project that has it now. A request that already holds the project gives that.
 */
export async function projectSecrets(env: SigningEnv, project: string, of: string | HeldProject): Promise<ProjectSecrets | null> {
  const root = rootSecretOf(env);
  if (root === null) return null;
  return secretsFor(env.STUDIO_DB, root, project, typeof of === "string" ? await heldProjectId(env.STUDIO_DB, project, of) : of);
}

async function heldProjectId(db: D1Like, project: string, orgId: string): Promise<ProjectId> {
  const id = await projectIdOf(db, project);
  if (id?.orgId === orgId) return id;
  throw projectGone(project);
}

async function secretsFor(db: D1Like, root: string, project: string, id: ProjectId): Promise<ProjectSecrets> {
  const name = signingName(project, id);
  const controlPlane = await deriveProjectSecret(root, name, "control-plane");
  const webhook = await deriveProjectSecret(root, name, "telemetry-webhook");
  return {
    ...heldProjectOf(db, project, id),
    controlPlane,
    webhook,
    accessKey: (envName) => deriveWorkerAccessKey(root, name, envName),
    bindings: { PX_PROJECT_ID: project, PX_TELEMETRY_SECRET: controlPlane, PX_TELEMETRY_WEBHOOK_SECRET: webhook },
  };
}

/** The bindings above by the name a deploy records their hashes under, with what each is derived for. */
const DEPLOYED_AS = { "control-plane": "PX_TELEMETRY_SECRET", "telemetry-webhook": "PX_TELEMETRY_WEBHOOK_SECRET" } as const;

/** The hash the last deploy kept of a binding's value, when its record can be read. */
function recordedHash(deployedStateJson: string | null, binding: string): string | undefined {
  try {
    return (JSON.parse(deployedStateJson ?? "{}") as { secretHashes?: Record<string, string> } | null)?.secretHashes?.[binding];
  } catch {
    return undefined;
  }
}

/**
 * The secret an older Studio made from the project's name, when the project's app still holds it in `envName` (in any
 * environment when none is given); otherwise null. See the top of this file.
 */
async function secretFromName(
  env: SigningEnv,
  p: { root: string; project: string; id: ProjectId; purpose: keyof typeof DEPLOYED_AS; envName?: string; matches?: (secret: string) => Promise<boolean> },
): Promise<string | null> {
  if (!p.id.uniqueId.startsWith(MADE_BEFORE_IDS)) return null;
  const secret = await deriveProjectSecret(p.root, p.project, p.purpose);
  if (p.matches && !(await p.matches(secret))) return null;
  const environments = await env.STUDIO_DB.prepare(
    `SELECT env_name, deployed_state_json FROM project_environments WHERE project_id = ? AND org_id = ? AND ${ENVIRONMENT_OF_PROJECT_ORG}`,
  )
    .bind(p.project, p.id.orgId)
    .all<{ env_name: string; deployed_state_json: string | null }>();
  const binding = DEPLOYED_AS[p.purpose];
  for (const row of environments.results ?? []) {
    if (p.envName !== undefined && row.env_name !== p.envName) continue;
    const recorded = recordedHash(row.deployed_state_json, binding);
    if (recorded && recorded === (await secretValueHashes(p.root, p.project, row.env_name, { [binding]: secret }))[binding]) return secret;
  }
  return null;
}

/** What to sign a request to the project's deployed app with, in the order to try: the next only after a 401. */
export async function secretsToCallApp(env: SigningEnv, project: string, orgId: string, envName: string): Promise<string[]> {
  const roots = rootSecretsOf(env);
  if (roots.length === 0) return [];
  const id = await heldProjectId(env.STUDIO_DB, project, orgId);
  const secrets: string[] = [];
  for (const root of roots) {
    secrets.push((await secretsFor(env.STUDIO_DB, root, project, id)).controlPlane);
    const older = await secretFromName(env, { root, project, id, purpose: "control-plane", envName });
    if (older) secrets.push(older);
  }
  return secrets;
}

/**
 * The project whose app signed a run report sent to `project`'s address, or null when no app of the project that has the name
 * now did; "not-configured" when Studio has no root secret, "suspended" when its organization is suspended. `signedWith` checks the report's signature against one secret.
 */
export async function reporterOf(
  env: SigningEnv,
  project: string,
  signedWith: (secret: string) => Promise<boolean>,
): Promise<HeldProject | null | "not-configured" | "suspended"> {
  const roots = rootSecretsOf(env);
  if (roots.length === 0) return "not-configured";
  const id = await projectIdOf(env.STUDIO_DB, project);
  if (!id) return null;
  let known = false;
  for (const root of roots) {
    known ||=
      (await signedWith(await deriveProjectSecret(root, signingName(project, id), "telemetry-webhook"))) ||
      (await secretFromName(env, { root, project, id, purpose: "telemetry-webhook", matches: signedWith })) !== null;
  }
  if (known && id.stopped) return "suspended"; // said only to the project's own app
  return known ? heldProjectOf(env.STUDIO_DB, project, id) : null;
}

/** A deploy began to change the environment's app and none was recorded since (deploy/environment-claim.ts). */
const UNRECORDED = `EXISTS (SELECT 1 FROM environment_deploy_claims c WHERE c.project_id = project_environments.project_id
  AND c.env_name = project_environments.env_name AND c.account_id = project_environments.account_id AND c.changed_since IS NOT NULL)`;

/**
 * How many deployed apps are not known to hold a secret made from the current root secret: each needs one more deploy. An app
 * whose record does not say counts too, and so does one that a deploy began to change without being recorded. Null when no older root secret is set.
 */
export async function appsToDeployAgain(env: SigningEnv): Promise<number | null> {
  const [root, old] = rootSecretsOf(env);
  if (!root || !old) return null;
  let count = 0;
  for (let after = -1; ;) {
    const page = await env.STUDIO_DB.prepare(
      `SELECT project_environments.rowid AS id, project_environments.project_id AS project, env_name, deployed_state_json, projects.org_id, unique_id, ${UNRECORDED} AS unrecorded
       FROM project_environments JOIN projects ON projects.project_id = project_environments.project_id AND projects.org_id = project_environments.org_id
       WHERE project_environments.rowid > ? AND (deployed_rev IS NOT NULL OR ${UNRECORDED}) ORDER BY project_environments.rowid LIMIT 200`,
    )
      .bind(after)
      .all<{
        id: number;
        project: string;
        env_name: string;
        deployed_state_json: string | null;
        org_id: string;
        unique_id: string | null;
        unrecorded: number;
      }>();
    const rows = page.results ?? [];
    for (const row of rows) {
      const name = DEPLOYED_AS["control-plane"];
      const secret =
        row.unique_id && (await deriveProjectSecret(root, signingName(row.project, { orgId: row.org_id, uniqueId: row.unique_id }), "control-plane"));
      const holds =
        secret && recordedHash(row.deployed_state_json, name) === (await secretValueHashes(root, row.project, row.env_name, { [name]: secret }))[name];
      if (!holds || Number(row.unrecorded) === 1) count += 1;
    }
    if (rows.length < 200) return count;
    after = rows.at(-1)!.id;
  }
}

/** The project of a request that `orgId` was authorized for, to run or to write reports of; 404 when the name is not its any more. */
export async function heldProject(db: D1Like, project: string, orgId: string): Promise<HeldProject> {
  return heldProjectOf(db, project, await heldProjectId(db, project, orgId));
}

export const signingSecretNotConfigured = () =>
  Response.json(
    {
      error: {
        code: "NOT_CONFIGURED",
        message: "Studio has no PX_TELEMETRY_SECRET, so it cannot sign the request; nothing was read or written.",
      },
    },
    { status: 503 },
  );
