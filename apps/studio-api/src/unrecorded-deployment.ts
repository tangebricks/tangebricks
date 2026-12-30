// Recording what a deploy, promotion or rollback did on the environment it was made in. The app in Cloudflare is changed
// before this runs, so a record that cannot be written is never a plain failure: the answer and the audit log say what was
// made, and in which account.
import { HTTPException } from "hono/http-exception";
import type { D1Like } from "@tangebricks/sdk";
import { keepCallerApprovalSpent } from "./approval-gate.ts";
import { recordStudioAuditLog } from "./auth.ts";
import type { StudioCaller } from "./auth.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";
import type { ProjectEnvironmentTargetRecord } from "./security/token-vault.ts";

/** The environment as it was read before the work began: its project, organization, name and account. */
type EnvironmentRead = Pick<ProjectEnvironmentTargetRecord, "projectId" | "orgId" | "envName" | "target" | "accountName">;

/** The row still is that environment: of the same organization, and still connected to the same account. */
const SAME_ENVIRONMENT = "project_id = ? AND env_name = ? AND org_id = ? AND account_id = ?";
const sameEnvironment = (e: EnvironmentRead): string[] => [e.projectId, e.envName, e.orgId, e.target.accountId];

/** Saves only the deployed state. False when the environment was removed or connected to another account meanwhile. */
export async function saveDeployedState(db: D1Like, environment: EnvironmentRead, state: object): Promise<boolean> {
  const write = await db
    .prepare(`UPDATE project_environments SET deployed_state_json = ?, updated_at = ? WHERE ${SAME_ENVIRONMENT}`)
    .bind(JSON.stringify(state), new Date().toISOString(), ...sameEnvironment(environment))
    .run();
  return write.meta?.changes !== 0;
}

/** For a rollback review whose reading of the database could not be saved: it read another account's database. */
export function environmentChangedMeanwhile(envName: string) {
  const message = `${envName} was removed or connected to another Cloudflare account while this ran. Nothing was changed; look at ${envName} again, then retry.`;
  return { ok: false, error: { code: "ENVIRONMENT_CHANGED", message } } as const;
}

export interface MadeInCloudflare {
  url: string;
  versionId: string;
  scriptName: string;
  databaseName: string;
  databaseId: string;
  steps: ReadonlyArray<{ resourceKind: string; resourceName: string; action: string }>;
}

/** What exists in the account after a deploy, for the audit row and the answer. */
function madeIn(environment: EnvironmentRead, made: MadeInCloudflare) {
  const queues = made.steps.filter((s) => s.resourceKind === "queue" && s.action !== "delete").map((s) => s.resourceName);
  return {
    accountId: environment.target.accountId,
    accountName: environment.accountName,
    workerUrl: made.url,
    worker: made.scriptName,
    versionId: made.versionId,
    database: made.databaseName,
    databaseId: made.databaseId,
    ...(queues.length > 0 ? { queues: [...new Set(queues)] } : {}),
  };
}

/** The code a failed data restore put back, when its environment is not the one it was: what the answer and the log add. */
export function unsavedRevert(environment: EnvironmentRead, saved: boolean, made: MadeInCloudflare): { sentence?: string; details?: Record<string, unknown> } {
  if (saved) return {};
  const { accountId, accountName } = madeIn(environment, made);
  return {
    sentence: `This ran in the Cloudflare account ${accountName} (${accountId}). ${environment.envName} was removed or connected to another account meanwhile; look at it again first.`,
    details: { notRecorded: true, ...madeIn(environment, made) },
  };
}

/** What a rollback that also restores the data did to the database. */
interface DataRestoreDone {
  outcome: "restored" | "not_restored" | "unknown";
  point: { deploymentId: string; databaseId: string; bookmark: string };
  /** Restores the data as it was just before. */
  previousBookmark: string | null;
  failure: string | null;
}

function dataSentence(data: DataRestoreDone | undefined): string {
  if (!data) return "";
  if (data.outcome === "not_restored") return " Its data was not restored.";
  if (data.outcome === "unknown") return " Whether its data was restored is unknown.";
  const undo = data.previousBookmark ? ` The bookmark from just before is ${data.previousBookmark}.` : "";
  return ` Its data was restored to the bookmark ${data.point.bookmark}.${undo}`;
}

/**
 * Writes the result of a deploy or rollback on its environment, in one statement that asks again whether the environment
 * is still connected to the account the work was done in. When it is not (removed, or connected to another account
 * meanwhile), nothing is recorded and this throws a 409 that names what was made and where; the audit log keeps the same.
 * An approval that allowed the work stays used: the app was changed.
 */
export async function recordOnEnvironment(
  db: D1Like,
  p: {
    environment: EnvironmentRead;
    caller: StudioCaller;
    deployId: string;
    action: "environment.deploy" | "environment.promote" | "environment.rollback";
    record: { revision: number; buildHash: string; codeHash: string; graphHash: string; state: object; at: string };
    made: MadeInCloudflare;
    data?: DataRestoreDone;
  },
): Promise<void> {
  const { environment, caller, deployId, action, record } = p;
  const { orgId, projectId: project, envName } = environment;
  const write = await db
    .prepare(
      `UPDATE project_environments
       SET deployed_rev = ?, build_hash = ?, code_hash = ?, graph_hash = ?, deployed_state_json = ?, status = 'deployed', updated_at = ?
       WHERE ${SAME_ENVIRONMENT}`,
    )
    .bind(record.revision, record.buildHash, record.codeHash, record.graphHash, JSON.stringify(record.state), record.at, ...sameEnvironment(environment))
    .run();
  if (write.meta?.changes !== 0) return;

  keepCallerApprovalSpent(caller);
  const { data } = p;
  const made = {
    ...madeIn(environment, p.made),
    ...(data
      ? {
          dataRestored: data.outcome === "unknown" ? ("unknown" as const) : data.outcome === "restored",
          restorePointDeploymentId: data.point.deploymentId,
          bookmark: data.point.bookmark,
          previous_bookmark: data.previousBookmark,
          ...(data.failure ? { restoreFailure: data.failure } : {}),
        }
      : {}),
  };
  const now = await db
    .prepare(`SELECT account_id FROM project_environments WHERE project_id = ? AND env_name = ? AND org_id = ? AND ${ENVIRONMENT_OF_PROJECT_ORG}`)
    .bind(project, envName, orgId)
    .first<{ account_id: string }>()
    .catch(() => null);
  const why = now
    ? `${envName} of "${project}" was connected to another Cloudflare account while this ran, so Studio did not record it there.`
    : `Studio has no ${envName} environment for "${project}" any more, so it did not record this.`;
  const queues = made.queues ? `, ${made.queues.length === 1 ? "queue" : "queues"} ${made.queues.join(", ")}` : "";
  const error = {
    code: now ? "DEPLOYMENT_ACCOUNT_CHANGED" : "DEPLOYMENT_NOT_RECORDED",
    message: `The app was changed in the Cloudflare account ${made.accountName} (${made.accountId}). ${why} What is there: the app ${made.workerUrl}, Worker ${made.worker}, database ${made.database}${queues}.${dataSentence(data)} Deploy id: ${deployId}.`,
    deployId,
    ...made,
  };
  await recordStudioAuditLog(db, {
    orgId,
    projectId: project,
    actorType: caller.author.type,
    actorId: caller.author.id,
    action,
    status: "failed",
    targetRef: `${project}:${envName}`,
    details: { code: error.code, deployId, revision: record.revision, buildHash: record.buildHash, ...made },
  }).catch((cause: unknown) =>
    console.error("a deploy that was not recorded could not be logged either:", deployId, cause instanceof Error ? cause.message : cause),
  );
  throw new HTTPException(409, { res: Response.json({ ok: false, error }, { status: 409 }) });
}
