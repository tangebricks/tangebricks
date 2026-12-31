import type { Catalog, ProjectLock } from "@tangebricks/assembler";
import type { GraphEdge, GraphNode, Registry } from "@tangebricks/sdk";
import type { ComposedWorkerParts } from "../kit/upload-parts.ts";
import type { DestructiveMigrationWarning } from "../migration-lint.ts";
import type { AssetFile } from "../provisioner/assets.ts";
import type { LockPlan, MigrationPlan } from "../provisioner/plan-core.ts";
import type { CloudflareD1DatabaseState } from "./control-plane.ts";
import type { DeployEnvName, DeployTarget } from "./deploy-target.ts";

export interface ProvisionerMigrationItem {
  name: string;
  sql: string;
  sha256?: string;
}

export type DeployPlanAction = "create" | "update" | "hot_apply_graphs" | "noop";

export interface DeployPlanSecretCheck {
  name: string;
  ref?: string;
  requiredByBrick: string;
  /**
   * "will_generate": a platform-made secret (manifest `generate`) Studio creates on an approved preview deploy (story 1.19).
   * "optional_missing": an `optional` secret with no value; it never blocks (the brick runs without that feature).
   */
  status: "present" | "missing" | "will_generate" | "optional_missing";
  optional?: boolean;
  generate?: "random-32-bytes";
}

export interface DeployPlanBlocker {
  code: string;
  message: string;
  remediation: string;
}

export interface DeployPlan {
  action: DeployPlanAction;
  worker: {
    scriptName: string;
    currentBuildHash: string | null;
    nextBuildHash: string;
    changed: boolean;
  };
  d1: {
    databaseName: string;
    createDatabase: boolean;
    pendingMigrations: string[];
    pendingMigrationSql: Record<string, string>;
    destructiveWarnings: DestructiveMigrationWarning[];
    /** Story 14.51: what the person should know about the fields and the rows that are there; nothing to confirm. */
    notes?: string[];
  };
  queues: Array<{
    queueName: string;
    action: "create" | "update" | "unchanged";
  }>;
  cronTriggers: {
    currentCrons: string[];
    nextCrons: string[];
    schedulesCount: number;
    changed: boolean;
  };
  workflows: Array<{
    workflowName: string;
    className: string;
    action: "create" | "update" | "unchanged";
  }>;
  secrets: DeployPlanSecretCheck[];
  blockers: DeployPlanBlocker[];
}

export interface ProvisionerResourceAction {
  kind: "worker_script" | "d1_database" | "d1_migration" | "queue" | "cron_trigger" | "workflow" | "secret" | "graph";
  name: string;
  action: "create" | "update" | "unchanged" | "delete";
  summary: string;
}

export interface DeployPlanSecretRequirement {
  name: string;
  ref?: string;
  requiredByBrick: string;
  /** The manifest marks it optional: a missing value never blocks (story 1.19). */
  optional?: boolean;
  /** The platform can make the value itself (story 1.19): generated on an approved preview deploy, never on production. */
  generate?: "random-32-bytes";
}

export interface DeployPlanReadinessIssue {
  code: string;
  message: string;
  path?: string;
}

export interface DeployPlanEnvironmentState {
  deployedRev?: number | null;
  currentBuildHash?: string | null;
  buildHash?: string | null;
  currentCodeHash?: string | null;
  codeHash?: string | null;
  currentGraphHash?: string | null;
  graphHash?: string | null;
  databaseExists?: boolean;
  appliedMigrations?: string[];
  existingQueues?: string[];
  queues?: string[];
  currentCrons?: string[];
  cronTriggers?: string[];
  existingWorkflows?: Array<{
    name?: string;
    workflowName?: string;
    className: string;
  }>;
  workflows?: Array<{
    name?: string;
    workflowName?: string;
    className: string;
  }>;
  configuredSecrets?: string[];
  presentSecrets?: string[];
  previousSchemaSql?: string[];
  previousTableSchemas?: Record<string, Record<string, string>>;
  /** The project lock stored with the deploy that is live now; the shared planner diffs the new lock against it. */
  previousLock?: ProjectLock | null;
}

export interface DeployBuildArtifactInput {
  project?: string;
  actor?: string;
  deployId?: string;
  onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
  /** Story 8.10: called when a step begins its work (only the hosted sandbox target emits it). */
  onStepStart?: ProvisionerStepStartListener;
  buildHash: string;
  codeHash?: string;
  graphHash?: string;
  bundle?: {
    code: string;
    sha256: string;
    /** Story 3.1: the project's static assets, uploaded with the script (their hash is already part of `sha256`). */
    assets?: AssetFile[];
    /** Story 3.1: the project's identity (project.json). Assets are uploaded only when it is known and not "stub". */
    identity?: string;
  } & ComposedWorkerParts;
  migrations?: Array<{ name?: string; migrationName?: string; sql: string; sha256?: string }> | Record<string, string>;
  queues?: string[];
  cronTriggers?: string[];
  workflows?: Array<{
    name?: string;
    workflowName?: string;
    className: string;
  }>;
  graphs?: Record<string, string>;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  accountPlan?: "free" | "paid";
  registry?: Registry;
  schedules?: Array<Record<string, unknown> | string>;
  secrets?: Record<string, string>;
  vars?: Record<string, string>;
  envVars?: Record<string, string>;
  requiredSecrets?: Array<string | DeployPlanSecretRequirement>;
  configuredSecrets?: string[];
  identity?: string;
  blueprint?: {
    project?: string;
    identity?: string;
  };
  readiness?: {
    ready?: boolean;
    needs?: DeployPlanReadinessIssue[];
  };
  readinessIssues?: DeployPlanReadinessIssue[];
  lock?: ProjectLock;
  catalog?: Catalog;
  allowMajor?: boolean;
  /** Story 6.1: the brick majors acknowledged one by one (`<brick>@<major>`); allowMajor acknowledges every one. */
  acknowledgeUpgrades?: readonly string[];
}

export interface ProvisionerPlanInput {
  target: DeployTarget;
  project: string;
  actor?: string;
  deployId?: string;
  buildHash: string;
  codeHash?: string;
  graphHash?: string;
  bundle: {
    code: string;
    sha256: string;
    /** Story 3.1: the project's static assets, uploaded with the script (their hash is already part of `sha256`). */
    assets?: AssetFile[];
    /** Story 3.1: the project's identity (project.json). Assets are uploaded only when it is known and not "stub". */
    identity?: string;
  } & ComposedWorkerParts;
  migrations?: ProvisionerMigrationItem[];
  queues?: string[];
  cronTriggers?: string[];
  workflows?: Array<{ name: string; className: string }>;
  requiredSecrets?: string[];
  secretRequirements?: DeployPlanSecretRequirement[];
  configuredSecrets?: string[];
  vars?: Record<string, string>;
  envVars?: Record<string, string>;
  identity?: string;
  blueprintIdentity?: string;
  readinessIssues?: DeployPlanReadinessIssue[];
  envState?: DeployPlanEnvironmentState;
  accountPlan?: "free" | "paid";
  graphs?: Record<string, string>;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  registry?: Registry;
  /** The lock (project.json) about to be deployed. With envState.previousLock it adds `lockPlan` to the result. */
  lock?: ProjectLock;
  catalog?: Catalog;
  /** Acknowledges brick major-version bumps. */
  allowMajor?: boolean;
  /** Story 6.1: the brick majors acknowledged one by one (`<brick>@<major>`); allowMajor acknowledges every one. */
  acknowledgeUpgrades?: readonly string[];
  /** Bindings the uploaded Worker gets besides its D1 database (see CloudflareApiClient.putScript deployBindings). */
  workerBindings?: Array<Record<string, unknown>>;
  /** Compatibility flags of the uploaded Worker (appCompatibilityFlags). Not part of the hash Studio compares: a new flag comes with the next upload. */
  compatibilityFlags?: string[];
  /** Version ids Studio made itself (see GetScriptOptions): newer versions with these ids are not out-of-band changes. */
  trustedVersionIds?: readonly string[];
}

export interface ProvisionerPlanResult extends DeployPlan {
  target: DeployTarget;
  scriptName: string;
  databaseName: string;
  buildHash: string;
  codeHash?: string;
  graphHash: string;
  noChanges: boolean;
  changes: number;
  actions: ProvisionerResourceAction[];
  missingSecrets: string[];
  /** Present when the input carried a lock: migrations classified, brick and setting changes, from the shared planner (provisioner/plan-core.ts). */
  lockPlan?: Pick<LockPlan, "bricks" | "settings" | "settingsUpgrade"> & Pick<MigrationPlan, "migrations">;
}

export interface ProvisionerDeploymentStep {
  stepOrder: number;
  stepName: string;
  resourceKind: ProvisionerResourceAction["kind"];
  resourceName: string;
  action: "create" | "update" | "unchanged" | "delete" | "hot_apply_graphs" | "noop";
  status: "succeeded" | "skipped";
  summary: string;
  timestamp: string;
  /** Story 8.10: when the step's work began and ended (ISO), and the difference in ms. Set by the hosted sandbox target. */
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

/** Story 8.10: a step about to begin its work. Its finish arrives later through `onStep` with the same `stepOrder`. */
export interface ProvisionerDeploymentStepStart {
  stepOrder: number;
  stepName: string;
  resourceKind: ProvisionerResourceAction["kind"];
  resourceName: string;
}

/**
 * Story 8.10: called before a step's work. The step's start time is read only once it returned, so what it does is not
 * part of the step's measured time; it may return a function that is then given that start time (ISO).
 */
export type ProvisionerStepStartListener = (
  step: ProvisionerDeploymentStepStart,
) => void | ((startedAt: string) => void) | Promise<void | ((startedAt: string) => void)>;

export interface ProvisionerApplyInput extends ProvisionerPlanInput {
  graphs?: Record<string, string>;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  accountPlan?: "free" | "paid";
  registry?: Registry;
  schedules?: Array<Record<string, unknown> | string>;
  secrets?: Record<string, string>;
  /**
   * Story 4.8: secrets an upload carries in its metadata when the Worker does not hold them yet (a first deploy above
   * all). Every secret put makes and deploys a new version, so a first upload without them would be deployed with no
   * access key, and Cloudflare can still route a request to it after the deploy reports success (the gate's keyless 503).
   * Carried on the upload, every version of the Worker holds them. A secret the Worker holds is carried only when named in
   * `changedUploadSecrets` (story 11.26); otherwise its value changes go through putScriptSecret. The names carried are
   * returned in `uploadedSecrets`.
   */
  uploadSecrets?: Record<string, string>;
  /** Story 11.26: names of `uploadSecrets` the Worker holds whose value changed; an upload carries them too (deploy-writes.ts). */
  changedUploadSecrets?: string[];
  /** Story 14.45: upload the Worker also when the account has this code: the deploy that put it there did not end well. */
  uploadAgain?: boolean;
  onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
  /** Story 8.10: called when a step begins its work (only the hosted sandbox target emits it). */
  onStepStart?: ProvisionerStepStartListener;
  /**
   * Called with the pre-migration bookmark as soon as it is taken, before any migration runs, so the caller can keep it
   * durably even if the deploy fails later. If it throws, the deploy stops before any migration.
   */
  onPreMigrationBookmark?: (info: { databaseId: string; bookmark: string }) => void | Promise<void>;
  /** Story 14.44: called with the account's database (null when there is none) before anything is written. If it throws, nothing is. */
  onDatabaseRead?: (database: CloudflareD1DatabaseState | null) => void | Promise<void>;
}

export interface ProvisionerApplyResult {
  target: DeployTarget;
  deployId: string;
  scriptName: string;
  versionId: string;
  databaseId: string;
  databaseName: string;
  url: string;
  previewUrl: string;
  buildHash: string;
  codeHash?: string;
  graphHash: string;
  action: DeployPlanAction;
  noChanges: boolean;
  changes: number;
  liveWithoutRedeploy: boolean;
  rebuiltWorker: boolean;
  /** Story 4.8: the names of the `uploadSecrets` this apply's upload carried (absent when none). */
  uploadedSecrets?: string[];
  mutatingCallCount: number;
  appliedActions: ProvisionerResourceAction[];
  steps: ProvisionerDeploymentStep[];
  bindings?: Record<string, string>;
  /** The D1 Time Travel bookmark taken just before the first pending migration on an existing database (absent when none ran). */
  preMigrationBookmark?: string;
  deployedAt: string;
}

export interface ProvisionerPutGraphInput {
  target: DeployTarget;
  project?: string;
  actor?: string;
  deployId?: string;
  graphId?: string;
  graphJson?: string;
  graphs?: Record<string, string>;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  accountPlan?: "free" | "paid";
  registry?: Registry;
  schedules?: Array<Record<string, unknown> | string>;
  graphHash?: string;
  cronTriggers?: string[];
}

export interface ProvisionerPutGraphResult {
  target: DeployTarget;
  deployId: string;
  scriptName: string;
  databaseId: string;
  graphId: string;
  graphIds: string[];
  graphHash: string;
  workerVersionId: string | null;
  rebuiltWorker: false;
  liveWithoutRedeploy: true;
  schedulesUpdatedCount: number;
  updatedAt: string;
}

export interface ProvisionerPutSecretInput {
  target: DeployTarget;
  project: string;
  actor: string;
  deployId: string;
  secretName: string;
  secretValue: string;
}

export interface ProvisionerPutSecretResult {
  target: DeployTarget;
  scriptName: string;
  secretName: string;
  updatedAt: string;
}

export interface ProvisionerPromoteInput {
  sourceTarget: DeployTarget;
  destinationTarget: DeployTarget;
  project: string;
  actor: string;
  deployId: string;
  buildHash: string;
  codeHash?: string;
  graphHash?: string;
  bundle: {
    code: string;
    sha256: string;
    /** Story 3.1: the project's static assets, uploaded with the script (their hash is already part of `sha256`). */
    assets?: AssetFile[];
    /** Story 3.1: the project's identity (project.json). Assets are uploaded only when it is known and not "stub". */
    identity?: string;
  } & ComposedWorkerParts;
  migrations?: ProvisionerMigrationItem[];
  queues?: string[];
  cronTriggers?: string[];
  workflows?: Array<{ name: string; className: string }>;
  graphs?: Record<string, string>;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  accountPlan?: "free" | "paid";
  registry?: Registry;
  schedules?: Array<Record<string, unknown> | string>;
  secrets?: Record<string, string>;
  workerBindings?: Array<Record<string, unknown>>;
  compatibilityFlags?: string[];
}

export interface ProvisionerPromoteResult extends ProvisionerApplyResult {
  promotedFromEnv: DeployEnvName;
  reusedArtifactBuildHash: string;
}

export interface ProvisionerDestroyInput {
  target: DeployTarget;
  project: string;
  actor: string;
  deployId: string;
}

export interface ProvisionerDestroyResult {
  target: DeployTarget;
  scriptName: string;
  databaseName: string;
  removedResources: string[];
  destroyedAt: string;
}

export interface DeployProvisioner {
  plan(
    inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
    buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
    envState?: DeployPlanEnvironmentState,
  ): Promise<ProvisionerPlanResult>;
  apply(
    inputOrTargetOrArtifact: ProvisionerApplyInput | DeployTarget | DeployBuildArtifactInput,
    planOrArtifactOrTarget?: DeployPlan | DeployBuildArtifactInput | DeployTarget,
    artifactArg?: DeployBuildArtifactInput,
    options?: {
      actor?: string;
      deployId?: string;
      onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
      onStepStart?: ProvisionerStepStartListener;
    },
  ): Promise<ProvisionerApplyResult>;
  putGraph(
    inputOrTargetOrGraphs: ProvisionerPutGraphInput | DeployTarget | Record<string, string> | Array<{ id: string; [key: string]: unknown }>,
    graphsOrTarget?: Record<string, string> | Array<{ id: string; [key: string]: unknown }> | DeployTarget,
    schedulesArg?: Array<Record<string, unknown> | string>,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
      graphHash?: string;
      cronTriggers?: string[];
    },
  ): Promise<ProvisionerPutGraphResult>;
  putSecret(
    inputOrTarget: ProvisionerPutSecretInput | DeployTarget,
    secretName?: string,
    secretValue?: string,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerPutSecretResult>;
  promote(input: ProvisionerPromoteInput): Promise<ProvisionerPromoteResult>;
  destroy(
    inputOrTarget: ProvisionerDestroyInput | DeployTarget,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerDestroyResult>;
}
