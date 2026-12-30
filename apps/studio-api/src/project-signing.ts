// Issue #218: the secrets Studio derives for one project from its root PX_TELEMETRY_SECRET, and the answer when it has none.
//
// Story 14.37: they belong to one project, not to its name. A name can be used again after a delete, so each project gets an
// id of its own when its row is made (`projects.unique_id`), and every secret comes from the root secret, the name and that id.
// The id goes with the row; a new display name or another Cloudflare account does not change it.
//
// An app deployed by an older Studio holds a secret made from the name only. It is accepted until that environment is next
// deployed, promoted to or rolled back, and only while both are true: the project was made by a Studio that gave no ids, and
// the project's own record of the environment says that this is the secret it holds.
import { HTTPException } from "hono/http-exception";
import type { D1Like } from "@tangebricks/sdk";
import { deriveProjectSecret } from "@tangebricks/telemetry";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import { deriveWorkerAccessKey } from "./deploy-client.ts";
import { secretValueHashes } from "./deploy-secrets.ts";
import { projectRemoved } from "./project-claim.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";
import { firstRowOnCurrentSchema } from "./studio-schema-check.ts";

/** What the id of a project made by a Studio that gave no ids starts with; it is given on first use. */
const MADE_BEFORE_IDS = "before-";

type SigningEnv = { STUDIO_DB: D1Like; PX_TELEMETRY_SECRET?: string };
type ProjectId = { orgId: string; uniqueId: string };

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

/** The project that has this name now, or null. */
async function projectIdOf(db: D1Like, project: string): Promise<ProjectId | null> {
  type Row = { org_id: string; unique_id: string | null };
  const read = db.prepare("SELECT org_id, unique_id FROM projects WHERE project_id = ? LIMIT 1").bind(project);
  let row = await firstRowOnCurrentSchema<Row>(db, ensureStudioD1Schema, read);
  if (row && !row.unique_id) {
    // Of two requests at once, one gives the id and both read it.
    await db
      .prepare(`UPDATE projects SET unique_id = '${MADE_BEFORE_IDS}' || lower(hex(randomblob(16))) WHERE project_id = ? AND unique_id IS NULL`)
      .bind(project)
      .run();
    row = await read.first<Row>();
  }
  return row?.unique_id ? { orgId: row.org_id, uniqueId: row.unique_id } : null;
}

/** What a project's secrets are derived for. A project name has no colon, so this is never another project's name. */
const signingName = (project: string, id: ProjectId) => `${project}:${id.uniqueId}`;

export interface ProjectSecrets {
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
 * changed hands never gets the secrets of the project that has it now.
 */
export async function projectSecrets(env: SigningEnv, project: string, orgId: string): Promise<ProjectSecrets | null> {
  const root = rootSecretOf(env);
  if (root === null) return null;
  return secretsFor(root, project, await heldProjectId(env.STUDIO_DB, project, orgId));
}

async function heldProjectId(db: D1Like, project: string, orgId: string): Promise<ProjectId> {
  const id = await projectIdOf(db, project);
  if (id?.orgId === orgId) return id;
  const { status, error } = projectRemoved(project);
  throw new HTTPException(status, { message: error.message, res: Response.json({ error }, { status }) });
}

async function secretsFor(root: string, project: string, id: ProjectId): Promise<ProjectSecrets> {
  const name = signingName(project, id);
  const controlPlane = await deriveProjectSecret(root, name, "control-plane");
  const webhook = await deriveProjectSecret(root, name, "telemetry-webhook");
  return {
    controlPlane,
    webhook,
    accessKey: (envName) => deriveWorkerAccessKey(root, name, envName),
    bindings: { PX_PROJECT_ID: project, PX_TELEMETRY_SECRET: controlPlane, PX_TELEMETRY_WEBHOOK_SECRET: webhook },
  };
}

/** The bindings above by the name a deploy records their hashes under, with what each is derived for. */
const DEPLOYED_AS = { "control-plane": "PX_TELEMETRY_SECRET", "telemetry-webhook": "PX_TELEMETRY_WEBHOOK_SECRET" } as const;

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
    let recorded: string | undefined;
    try {
      recorded = (JSON.parse(row.deployed_state_json ?? "{}") as { secretHashes?: Record<string, string> } | null)?.secretHashes?.[binding];
    } catch {
      continue;
    }
    if (recorded && recorded === (await secretValueHashes(p.root, p.project, row.env_name, { [binding]: secret }))[binding]) return secret;
  }
  return null;
}

/** What to sign a request to the project's deployed app with, in the order to try: the second only after a 401. */
export async function secretsToCallApp(env: SigningEnv, project: string, orgId: string, envName: string): Promise<string[]> {
  const root = rootSecretOf(env);
  if (root === null) return [];
  const id = await heldProjectId(env.STUDIO_DB, project, orgId);
  const older = await secretFromName(env, { root, project, id, purpose: "control-plane", envName });
  return [(await secretsFor(root, project, id)).controlPlane, ...(older ? [older] : [])];
}

export interface Reporter {
  orgId: string;
  /** Whether the project that sent the report still has the name; asked again once its rows are written. */
  stillThere(): Promise<boolean>;
}

/**
 * The project whose app signed a run report sent to `project`'s address, or null when no app of the project that has the name
 * now did; "not-configured" when Studio has no root secret. `signedWith` checks the report's signature against one secret.
 */
export async function reporterOf(
  env: SigningEnv,
  project: string,
  signedWith: (secret: string) => Promise<boolean>,
): Promise<Reporter | null | "not-configured"> {
  const root = rootSecretOf(env);
  if (root === null) return "not-configured";
  const id = await projectIdOf(env.STUDIO_DB, project);
  if (!id) return null;
  const known =
    (await signedWith(await deriveProjectSecret(root, signingName(project, id), "telemetry-webhook"))) ||
    (await secretFromName(env, { root, project, id, purpose: "telemetry-webhook", matches: signedWith })) !== null;
  return known ? reporterFor(env.STUDIO_DB, project, id) : null;
}

/** The project of a request that `orgId` was authorized for, to write reports of; null when the name is not its any more. */
export async function reporterOfOrg(db: D1Like, project: string, orgId: string): Promise<Reporter | null> {
  const id = await projectIdOf(db, project);
  return id?.orgId === orgId ? reporterFor(db, project, id) : null;
}

const reporterFor = (db: D1Like, project: string, id: ProjectId): Reporter => ({
  orgId: id.orgId,
  stillThere: async () => (await projectIdOf(db, project))?.uniqueId === id.uniqueId,
});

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
