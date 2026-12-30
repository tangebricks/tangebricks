// Recording what a deploy, promotion or rollback did on the environment it was made in. The app in Cloudflare is changed
// before this runs, so a record that cannot be written is never a plain failure: the answer and the audit log say what was
// made, and in which account.
import { OWNER_DELETED, isOwnerDeleted } from "./stored-data.ts";
import { HTTPException } from "hono/http-exception";
import type { D1Like } from "@tangebricks/sdk";
import { keepCallerApprovalSpent } from "./approval-gate.ts";
import { recordStudioAuditLog } from "./auth.ts";
import { CLAIM_IS_OURS } from "./deploy/environment-claim.ts";
import type { EnvironmentClaim } from "./deploy/environment-claim.ts";
import type { StudioCaller } from "./auth.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";
import { recordedAfter } from "./recorded-after.ts";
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
  const message = `${envName} was removed or connected to another Cloudflare account while this ran. Nothing was deployed or rolled back; look at ${envName} again, then retry.`;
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

/**
 * Saves the state after a failed data restore, once the code it replaced was put back. When it could not be saved, this
 * says what the answer and the log add; it never throws, because putting the code back has worked.
 */
export async function saveRevert(
  db: D1Like,
  environment: EnvironmentRead,
  state: object,
  made: MadeInCloudflare,
  claim: EnvironmentClaim,
): Promise<{ sentence?: string; details?: Record<string, unknown> }> {
  const saved = await db
    .batch([
      db
        .prepare(`UPDATE project_environments SET deployed_state_json = ?, updated_at = ? WHERE ${SAME_ENVIRONMENT} AND ${CLAIM_IS_OURS}`)
        .bind(JSON.stringify(state), new Date().toISOString(), ...sameEnvironment(environment), ...claim.ours()),
      claim.recorded(true),
    ])
    .then(
      ([write]) => write?.meta?.changes !== 0,
      (cause: unknown) => {
        console.error("code was put back but not recorded:", made.scriptName, cause instanceof Error ? cause.message : cause);
        return null;
      },
    );
  if (saved) return {};
  const { accountId, accountName } = madeIn(environment, made);
  const held = saved === null || (await db.prepare(`SELECT 1 AS hit WHERE ${CLAIM_IS_OURS}`).bind(...claim.ours()).first().catch(() => true)); // prettier-ignore
  const ending = "; look at it again first.";
  const why =
    saved === null
      ? `Studio couldn't save that on ${environment.envName}${ending}`
      : !held
        ? claim.lost().message
        : `${environment.envName} was removed or connected to another account meanwhile${ending}`;
  return {
    sentence: `This ran in the Cloudflare account ${accountName} (${accountId}). ${why}`,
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
  /** Why the code this rollback replaced could not be put back after the data was not restored. */
  revertFailure?: string | null;
}

function dataSentence(data: DataRestoreDone | undefined): string {
  if (!data) return "";
  if (data.outcome === "not_restored") return ` Its data was not restored${data.revertFailure ? ", and the code this replaced could not be put back" : ""}.`;
  if (data.outcome === "unknown")
    return " Whether its data was restored is unknown: check the database's applied migrations in Cloudflare before the next deploy.";
  const undo = data.previousBookmark ? ` The bookmark from just before is ${data.previousBookmark}.` : "";
  return ` Its data was restored to the bookmark ${data.point.bookmark}.${undo}`;
}

interface Recorded {
  environment: EnvironmentRead;
  caller: StudioCaller;
  deployId: string;
  action: "environment.deploy" | "environment.promote" | "environment.rollback";
  record: { revision: number; buildHash: string; codeHash: string; graphHash: string; state: object; at: string };
  /** What the deployment history says besides. */
  history: { action: string; reusedCachedBuild: boolean; liveWithoutRedeploy: boolean; noChanges: boolean; rollbackFrom?: string | null };
  made: MadeInCloudflare;
  data?: DataRestoreDone;
  /** Story 14.45: only the deploy that still holds the environment records its result, and the same write ends its claim. */
  claim: EnvironmentClaim;
}

/**
 * The environment's row and the two history rows, all or none: each history row is written only while the environment is
 * the one the work was done in, and no other deploy took it over, which is what the first statement asks as well.
 */
async function writeRecord(db: D1Like, p: Recorded): Promise<"recorded" | "changed" | "failed" | "unknown"> {
  const { environment, deployId, record, history, made } = p;
  const state = JSON.stringify(record.state);
  const same = [...sameEnvironment(environment), ...p.claim.ours()];
  const ids = [deployId, environment.projectId, environment.orgId, environment.envName];
  const hashes = [record.revision, record.buildHash, record.codeHash, record.graphHash];
  const facts = [made.url, made.versionId, made.databaseId, p.caller.author.id, state, record.at];
  const flags = [history.reusedCachedBuild, history.liveWithoutRedeploy, history.noChanges].map(Number);
  const ifSame = `WHERE EXISTS (SELECT 1 FROM project_environments WHERE ${SAME_ENVIRONMENT}) AND ${CLAIM_IS_OURS}`;
  try {
    const [environmentWrite] = await db.batch([
      db
        .prepare(
          `UPDATE project_environments
           SET deployed_rev = ?, build_hash = ?, code_hash = ?, graph_hash = ?, deployed_state_json = ?, status = 'deployed', updated_at = ?
           WHERE ${SAME_ENVIRONMENT} AND ${CLAIM_IS_OURS}`,
        )
        .bind(...hashes, state, record.at, ...same),
      db
        .prepare(
          `INSERT INTO project_deployments (
             deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash,
             action, worker_url, version_id, database_id, actor_id, state_json, created_at
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${ifSame}`,
        )
        .bind(...ids, ...hashes, history.action, ...facts, ...same),
      db
        .prepare(
          `INSERT INTO deployments (
             deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash,
             action, status, reused_cached_build, live_without_redeploy, no_changes, rollback_from_deploy_id,
             worker_url, version_id, database_id, actor_id, state_json, created_at
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${ifSame}`,
        )
        .bind(...ids, ...hashes, history.action, ...flags, history.rollbackFrom ?? null, ...facts, ...same),
      // Last: the others ask for the claim. Kept as a mark when the code a rollback replaced could not be put back.
      p.claim.recorded(!p.data?.revertFailure),
    ]);
    return environmentWrite?.meta?.changes === 0 ? "changed" : "recorded";
  } catch (cause) {
    console.error("a deploy could not be recorded:", deployId, cause instanceof Error ? cause.message : cause);
    // Only the answer may have been lost: the history says whether it was written.
    const row = await db
      .prepare("SELECT 1 AS hit FROM deployments WHERE deploy_id = ? AND project_id = ? AND org_id = ?")
      .bind(deployId, environment.projectId, environment.orgId)
      .first()
      .catch(() => "unread" as const);
    if (row === "unread") return "unknown";
    return row ? "recorded" : "failed";
  }
}

/**
 * Records the result of a deploy or rollback on its environment and in the history, asking in the same write whether the
 * environment is still connected to the account the work was done in. When it is not (removed, or connected to another
 * account meanwhile), or the write fails, nothing is recorded and this throws an answer that names what was made and
 * where; the audit log keeps the same. An approval that allowed the work stays used: the app was changed.
 */
export async function recordOnEnvironment(db: D1Like, p: Recorded): Promise<void> {
  const { environment, caller, deployId, action, record } = p;
  const { orgId, projectId: project, envName } = environment;
  const written = await writeRecord(db, p);
  // The app was changed, whatever happens from here on.
  keepCallerApprovalSpent(caller);
  if (written === "recorded") return;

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
          ...(data.revertFailure ? { revertFailure: data.revertFailure } : {}),
        }
      : {}),
  };
  const now = await db
    .prepare(`SELECT account_id FROM project_environments WHERE project_id = ? AND env_name = ? AND org_id = ? AND ${ENVIRONMENT_OF_PROJECT_ORG}`)
    .bind(project, envName, orgId)
    .first<{ account_id: string }>()
    .catch(() => null);
  const failed = written !== "changed";
  const takenOver = !failed && now?.account_id === environment.target.accountId ? p.claim.lost() : null;
  const why =
    written === "unknown"
      ? `Studio couldn't check whether this was saved, so look at the deployments of ${envName} first.`
      : failed
        ? `Studio couldn't save this, so ${envName} of "${project}" still shows what was there before.`
        : takenOver
          ? `This took too long and another deploy of ${envName} started meanwhile, so Studio did not record it. Look at ${envName}, then deploy again if its app is not the one you want.`
          : now
            ? `${envName} of "${project}" was connected to another Cloudflare account while this ran, so Studio did not record it there.`
            : `Studio has no ${envName} environment for "${project}" any more, so it did not record this.`;
  const queues = made.queues ? `, ${made.queues.length === 1 ? "queue" : "queues"} ${made.queues.join(", ")}` : "";
  const error = {
    code: failed ? "DEPLOYMENT_SAVE_FAILED" : takenOver ? takenOver.code : now ? "DEPLOYMENT_ACCOUNT_CHANGED" : "DEPLOYMENT_NOT_RECORDED",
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
  const status = failed ? 500 : 409;
  throw new HTTPException(status, { res: Response.json({ ok: false, error }, { status }) });
}

/**
 * Lists one step of a deploy or rollback. The step has been done in Cloudflare by now, so a row that cannot be written
 * does not stop the work half way: it is logged, and the answer says `notRecorded`.
 */
export function recordDeploymentStep(
  db: D1Like,
  at: { stepId: string; deployId: string; project: string; envName: string },
  step: { stepOrder: number; stepName: string; resourceKind: string; resourceName: string; action: string; status: string; summary: string; timestamp: string },
): Promise<{ notRecorded?: true }> {
  return recordedAfter(() =>
    db
      .prepare(
        `INSERT INTO deployment_steps (
           step_id, deploy_id, project_id, env_name, step_order, step_name,
           resource_kind, resource_name, action, status, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        at.stepId,
        at.deployId,
        at.project,
        at.envName,
        step.stepOrder,
        step.stepName,
        step.resourceKind,
        step.resourceName,
        step.action,
        step.status,
        step.summary,
        step.timestamp,
      )
      .run(),
  );
}

/** The sandbox was deployed, but its row could not be saved: the answer says what is there. */
export function sandboxNotSaved(cause: unknown, made: { deployId: string; sandboxId: string; workerUrl: string }): HTTPException {
  if (isOwnerDeleted(cause)) return new HTTPException(410, { res: Response.json({ ok: false, error: OWNER_DELETED }, { status: 410 }) });
  console.error("a sandbox deploy could not be saved:", made.deployId, cause instanceof Error ? cause.message : cause);
  const error = {
    code: "DEPLOYMENT_SAVE_FAILED",
    message: `The sandbox was deployed (${made.workerUrl}), but Studio couldn't save it, so Studio still shows what was there before. Deploy the sandbox again. Deploy id: ${made.deployId}.`,
    ...made,
  };
  return new HTTPException(500, { res: Response.json({ ok: false, error }, { status: 500 }) });
}
