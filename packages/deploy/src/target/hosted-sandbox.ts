import { AppliedMigrationSet } from "../migration-key.ts";
import { assertNoLivePaymentCredential, defaultSandboxDispatchPlatform } from "../sandbox-dispatcher.ts";
import type { SandboxDatabaseRecord, SandboxPlatform, SandboxWorkerRecord } from "../sandbox-dispatcher.ts";
import { sandboxOrigin } from "../sandbox-host.ts";
import { assertNoPublicUnsignedWebhooks } from "../unsigned-webhooks.ts";
import { APP_WORKSPACE } from "../worker/graph-run.ts";
import {
  normalizeApplyCallArguments,
  normalizeDestroyCallArguments,
  normalizePlanCallArguments,
  normalizePutGraphCallArguments,
  normalizePutSecretCallArguments,
} from "./call-arguments.ts";
import type { CloudflareWorkerScriptState } from "./control-plane.ts";
import { DeployTargetSchema, PlatformSandboxDeployTargetSchema } from "./deploy-target.ts";
import type { DeployTarget, PlatformSandboxDeployTarget } from "./deploy-target.ts";
import { computeDeployPlanFromResolvedState } from "./plan.ts";
import type {
  DeployBuildArtifactInput,
  DeployPlan,
  DeployPlanEnvironmentState,
  DeployProvisioner,
  ProvisionerApplyInput,
  ProvisionerApplyResult,
  ProvisionerDeploymentStep,
  ProvisionerDestroyInput,
  ProvisionerDestroyResult,
  ProvisionerPlanInput,
  ProvisionerPlanResult,
  ProvisionerPromoteInput,
  ProvisionerPromoteResult,
  ProvisionerPutGraphInput,
  ProvisionerPutGraphResult,
  ProvisionerPutSecretInput,
  ProvisionerPutSecretResult,
  ProvisionerResourceAction,
  ProvisionerStepStartListener,
} from "./provisioner-types.ts";
import { deriveEnvironmentResourceNames } from "./resource-names.ts";

export interface HostedSandboxProvisionerOptions {
  /** The in-memory SandboxDispatchPlatform by default; Studio passes its Durable Object backed platform (story 8.15). */
  platform?: SandboxPlatform;
  byocProvisioner?: DeployProvisioner;
  now?: () => number;
  /**
   * Story 8.10: the clock the deploy steps' start and finish times are read from (ms). Default: Date.now. Separate from
   * `now`, which sets the platform's notion of the current day (quotas, expiry) and may be pinned by a caller.
   */
  clock?: () => number;
}

export type HostedSandboxProvisioner = DeployProvisioner;

function toExistingScriptState(record: SandboxWorkerRecord | null): CloudflareWorkerScriptState | null {
  if (!record || !record.buildHash) {
    return null;
  }
  return {
    scriptName: record.sandboxId,
    versionId: record.versionId,
    sha256: record.codeHash,
    buildHash: record.buildHash,
    codeHash: record.codeHash,
    graphHash: record.graphHash,
    code: record.code,
    bindings: [
      { type: "d1", name: "DB", databaseName: record.databaseName },
      { type: "secret_text", name: "PX_CONN_KEY" },
      { type: "secret_text", name: "PX_EVENTS_HMAC_KEY" },
    ],
    cronTriggers: [...record.cronTriggers],
    secrets: Object.keys(record.secrets),
    updatedAt: record.updatedAt,
  };
}

/** Numbers and times the steps, and hands each one to the caller as it starts and ends. */
function timeSteps(input: ProvisionerApplyInput, clock: () => number) {
  const steps: ProvisionerDeploymentStep[] = [];
  let stepOrder = 1;
  // Story 8.10: a step is begun before its work (onStepStart) and finished after it (onStep), both timed by one clock.
  // A step whose work throws is never finished: the caller sees its start and then the error.
  const beginStep = async (stepName: string, resourceKind: ProvisionerResourceAction["kind"], resourceName: string) => {
    const order = stepOrder++;
    // The start is read after the listener returned, and the finish before onStep is called: only the step's work
    // is inside its measured time.
    const giveStart = input.onStepStart ? await input.onStepStart({ stepOrder: order, stepName, resourceKind, resourceName }) : undefined;
    const startedMs = clock();
    const startedAt = new Date(startedMs).toISOString();
    if (typeof giveStart === "function") giveStart(startedAt);
    return async (action: ProvisionerDeploymentStep["action"], status: "succeeded" | "skipped", summary: string) => {
      const finishedMs = Math.max(clock(), startedMs);
      const finishedAt = new Date(finishedMs).toISOString();
      const step: ProvisionerDeploymentStep = {
        stepOrder: order,
        stepName,
        resourceKind,
        resourceName,
        action,
        status,
        summary,
        timestamp: finishedAt,
        startedAt,
        finishedAt,
        durationMs: finishedMs - startedMs,
      };
      steps.push(step);
      if (input.onStep) {
        await input.onStep(step);
      }
    };
  };
  return { steps, beginStep };
}

/** One apply: its input, what the sandbox held before it, the plan, and the actions and steps so far. */
interface SandboxApplyRun {
  platform: SandboxPlatform;
  input: ProvisionerApplyInput;
  target: PlatformSandboxDeployTarget;
  scriptName: string;
  databaseName: string;
  existingRecord: SandboxWorkerRecord | null;
  existingDb: SandboxDatabaseRecord | null;
  existingScript: CloudflareWorkerScriptState | null;
  hadExistingDatabase: boolean;
  appliedMigrationNames: AppliedMigrationSet;
  resolvedPlan: ProvisionerPlanResult;
  nextCodeHash: string;
  nextGraphHash: string;
  previewUrl: string;
  appliedActions: ProvisionerResourceAction[];
  steps: ProvisionerDeploymentStep[];
  beginStep: ReturnType<typeof timeSteps>["beginStep"];
}

/** Sets the secrets the sandbox lacks or holds another value of. A Durable Object does not tell a value, so that one is set again. */
async function setChangedSecrets(run: SandboxApplyRun, asSteps = false): Promise<number> {
  const { platform, input, target, scriptName, existingRecord, appliedActions, beginStep } = run;
  const changed = Object.entries(input.secrets ?? {}).filter(([name, value]) => existingRecord?.secrets[name] !== value);
  for (const [name, value] of changed) {
    const finish = asSteps ? await beginStep("worker_secrets", "secret", name) : null;
    await platform.putSecret(target.dispatchNamespace, target.sandboxId, name, value);
    const summary = `Bound secret ${name} on sandbox ${scriptName}`;
    appliedActions.push({ kind: "secret", name, action: "update", summary });
    await finish?.("update", "succeeded", summary);
  }
  return changed.length;
}

/** The same build: one skipped step, and nothing written but secrets that are new or changed. */
async function applyNoChanges(run: SandboxApplyRun, existingRecord: SandboxWorkerRecord): Promise<ProvisionerApplyResult> {
  const { input, target, scriptName, databaseName, nextCodeHash, nextGraphHash, previewUrl, steps, beginStep } = run;
  const finishNoop = await beginStep("d1_database", "d1_database", databaseName);
  await finishNoop("noop", "skipped", `No changes — sandbox ${target.sandboxId} already at build ${input.buildHash.slice(0, 12)}`);
  const changes = await setChangedSecrets(run, true);
  return {
    target,
    deployId: input.deployId ?? "dep_sandbox_apply",
    scriptName,
    versionId: existingRecord.versionId,
    databaseId: existingRecord.databaseId,
    databaseName,
    url: previewUrl,
    previewUrl,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    action: changes > 0 ? "update" : "noop",
    noChanges: changes === 0,
    changes,
    liveWithoutRedeploy: false,
    rebuiltWorker: false,
    mutatingCallCount: changes,
    appliedActions: run.appliedActions,
    steps,
    bindings: {
      DB: databaseName,
      PX_CONN_KEY: existingRecord.pxConnKey,
      PX_EVENTS_HMAC_KEY: existingRecord.telemetryHmacKey,
      DISPATCH_NAMESPACE: target.dispatchNamespace,
    },
    deployedAt: new Date().toISOString(),
  };
}

/** Graphs only: the stored graphs and schedules, without a new Worker. */
async function hotApplyGraphs(run: SandboxApplyRun, existingRecord: SandboxWorkerRecord): Promise<ProvisionerApplyResult> {
  const { platform, input, target, scriptName, databaseName, nextCodeHash, nextGraphHash, previewUrl, appliedActions, steps, beginStep } = run;
  // First: a secret that is refused or fails then leaves the workflows as they were, and the same deploy can be sent again.
  await setChangedSecrets(run, true);
  const finishHotApply = await beginStep("workflow_graphs", "graph", databaseName);
  const graphEntries = Object.entries(input.graphs ?? {});
  if (graphEntries.length > 0) {
    for (const [graphId, graphJson] of graphEntries) {
      await platform.putStoredGraph(target.sandboxId, APP_WORKSPACE, graphId, graphJson, nextGraphHash);
      appliedActions.push({
        kind: "graph",
        name: graphId,
        action: "update",
        summary: `Hot-applied workflow graph ${graphId} to sandbox D1 ${databaseName}`,
      });
    }
  } else {
    await platform.putStoredGraph(target.sandboxId, APP_WORKSPACE, "__workflows__", JSON.stringify({ graphHash: nextGraphHash }), nextGraphHash);
    appliedActions.push({
      kind: "graph",
      name: databaseName,
      action: "update",
      summary: `Hot-applied workflow graphs (${nextGraphHash.slice(0, 8)}) to sandbox D1 ${databaseName}`,
    });
  }

  if (input.schedules && input.schedules.length > 0) {
    const scheduleObjs = input.schedules.map((s, idx) => (typeof s === "string" ? { id: `sched_${idx + 1}`, cron_expression: s, active: 1 } : s));
    await platform.putScheduleRows(target.sandboxId, scheduleObjs);
  }

  existingRecord.buildHash = input.buildHash;
  existingRecord.graphHash = nextGraphHash;
  await platform.updateWorkerHashes(target.dispatchNamespace, target.sandboxId, { buildHash: input.buildHash, graphHash: nextGraphHash });

  await finishHotApply("hot_apply_graphs", "succeeded", `Live without redeploy — updated workflow graphs (${nextGraphHash.slice(0, 8)}) in ${databaseName}`);

  return {
    target,
    deployId: input.deployId ?? "dep_sandbox_apply",
    scriptName,
    versionId: existingRecord.versionId,
    databaseId: existingRecord.databaseId,
    databaseName,
    url: previewUrl,
    previewUrl,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    action: "hot_apply_graphs",
    noChanges: false,
    changes: appliedActions.length,
    liveWithoutRedeploy: true,
    rebuiltWorker: false,
    mutatingCallCount: appliedActions.length,
    appliedActions,
    steps,
    bindings: {
      DB: databaseName,
      PX_CONN_KEY: existingRecord.pxConnKey,
      PX_EVENTS_HMAC_KEY: existingRecord.telemetryHmacKey,
      DISPATCH_NAMESPACE: target.dispatchNamespace,
    },
    deployedAt: new Date().toISOString(),
  };
}

/** Full create / update path */
async function applyInFull(run: SandboxApplyRun): Promise<ProvisionerApplyResult> {
  const {
    platform,
    input,
    target,
    scriptName,
    databaseName,
    existingDb,
    hadExistingDatabase,
    existingScript,
    existingRecord,
    appliedMigrationNames,
    resolvedPlan,
    nextCodeHash,
    nextGraphHash,
    previewUrl,
    appliedActions,
    steps,
    beginStep,
  } = run;
  const finishDatabase = await beginStep("d1_database", "d1_database", databaseName);
  const dbRecord = await platform.ensureDatabase(target.sandboxId);

  if (!hadExistingDatabase) {
    appliedActions.push({
      kind: "d1_database",
      name: databaseName,
      action: "create",
      summary: `Created isolated sandbox D1 database ${databaseName}`,
    });
    await finishDatabase("create", "succeeded", `Created isolated sandbox D1 database ${databaseName}`);
  } else {
    await finishDatabase("unchanged", "skipped", `Reused isolated sandbox D1 database ${databaseName}`);
  }

  for (const mig of input.migrations ?? []) {
    if (!appliedMigrationNames.has(mig.name)) {
      const finishMigration = await beginStep("d1_migrations", "d1_migration", mig.name);
      await platform.applyMigration(target.sandboxId, {
        name: mig.name,
        sql: mig.sql,
        sha256: mig.sha256 ?? `sha256_${mig.name}`,
      });
      appliedActions.push({
        kind: "d1_migration",
        name: mig.name,
        action: "create",
        summary: `Applied D1 migration ${mig.name} on ${databaseName}`,
      });
      await finishMigration("create", "succeeded", `Applied D1 migration ${mig.name} on ${databaseName}`);
    }
  }

  const existingQueueSet = new Set(existingRecord?.queues ?? []);
  for (const q of input.queues ?? []) {
    if (!existingQueueSet.has(q)) {
      const finishQueue = await beginStep("queues", "queue", q);
      appliedActions.push({
        kind: "queue",
        name: q,
        action: "create",
        summary: `Ensured sandbox Queue ${q}`,
      });
      await finishQueue("create", "succeeded", `Ensured sandbox Queue ${q}`);
    }
  }

  const scriptChanged = !existingScript || (existingScript.codeHash ?? existingScript.sha256) !== nextCodeHash;

  let record: SandboxWorkerRecord;
  const finishWorker = await beginStep("worker_bundle", "worker_script", scriptName);
  if (scriptChanged || !existingRecord) {
    record = await platform.putWorker({
      sandboxId: target.sandboxId,
      dispatchNamespace: target.dispatchNamespace,
      projectId: target.projectId ?? input.project ?? "project",
      code: input.bundle.code,
      buildHash: input.buildHash,
      codeHash: nextCodeHash,
      graphHash: nextGraphHash,
      cronTriggers: input.cronTriggers,
      queues: input.queues,
      workflows: input.workflows,
    });
    const scriptAction = existingScript ? "update" : "create";
    appliedActions.push({
      kind: "worker_script",
      name: scriptName,
      action: scriptAction,
      summary: `Uploaded sandbox Worker ${scriptName} to dispatch namespace ${target.dispatchNamespace} (${record.versionId})`,
    });
    await finishWorker(
      scriptAction,
      "succeeded",
      `Uploaded sandbox Worker ${scriptName} to dispatch namespace ${target.dispatchNamespace} (${record.versionId})`,
    );
  } else {
    record = existingRecord;
    record.buildHash = input.buildHash;
    record.codeHash = nextCodeHash;
    record.graphHash = nextGraphHash;
    await platform.updateWorkerHashes(target.dispatchNamespace, target.sandboxId, {
      buildHash: input.buildHash,
      codeHash: nextCodeHash,
      graphHash: nextGraphHash,
    });
    await finishWorker("unchanged", "skipped", `Sandbox Worker ${scriptName} unchanged (${record.versionId})`);
  }

  const graphChanged = (existingDb?.graphHash ?? existingRecord?.graphHash ?? null) !== nextGraphHash;
  const graphEntries = Object.entries(input.graphs ?? {});
  if (graphEntries.length > 0 && (graphChanged || !hadExistingDatabase)) {
    const finishGraphs = await beginStep("workflow_graphs", "graph", databaseName);
    for (const [graphId, graphJson] of graphEntries) {
      await platform.putStoredGraph(target.sandboxId, APP_WORKSPACE, graphId, graphJson, nextGraphHash);
      appliedActions.push({
        kind: "graph",
        name: graphId,
        action: hadExistingDatabase ? "update" : "create",
        summary: `Stored workflow graph ${graphId} in sandbox D1 ${databaseName}`,
      });
    }
    await finishGraphs(hadExistingDatabase ? "update" : "create", "succeeded", `Stored ${graphEntries.length} workflow graph(s) in sandbox D1 ${databaseName}`);
  } else if (graphChanged && graphEntries.length === 0) {
    dbRecord.graphHash = nextGraphHash;
    await platform.setDatabaseGraphHash(target.sandboxId, nextGraphHash);
  }

  if (input.schedules && input.schedules.length > 0 && (graphChanged || !hadExistingDatabase)) {
    const scheduleObjs = input.schedules.map((s, idx) => (typeof s === "string" ? { id: `sched_${idx + 1}`, cron_expression: s, active: 1 } : s));
    await platform.putScheduleRows(target.sandboxId, scheduleObjs);
  }

  await setChangedSecrets(run);

  return {
    target,
    deployId: input.deployId ?? "dep_sandbox_apply",
    scriptName,
    versionId: record.versionId,
    databaseId: dbRecord.uuid,
    databaseName: dbRecord.name,
    url: previewUrl,
    previewUrl,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    action: resolvedPlan.action,
    noChanges: appliedActions.length === 0,
    changes: appliedActions.length,
    liveWithoutRedeploy: false,
    rebuiltWorker: scriptChanged,
    mutatingCallCount: appliedActions.length,
    appliedActions,
    steps,
    bindings: {
      DB: dbRecord.name,
      PX_CONN_KEY: record.pxConnKey,
      PX_EVENTS_HMAC_KEY: record.telemetryHmacKey,
      DISPATCH_NAMESPACE: target.dispatchNamespace,
    },
    deployedAt: new Date().toISOString(),
  };
}

/** Guards, reads the sandbox, plans, then takes one of three paths: nothing to do, graphs only, or in full. */
async function applyToSandbox(
  platform: SandboxPlatform,
  clock: () => number,
  input: ProvisionerApplyInput,
  target: PlatformSandboxDeployTarget,
): Promise<ProvisionerApplyResult> {
  const { scriptName, databaseName } = deriveEnvironmentResourceNames(input.project || target.projectId || "project", target);

  // Guardrail: reject live payment credentials in sandbox secrets
  for (const [secName, secVal] of Object.entries(input.secrets ?? {})) {
    assertNoLivePaymentCredential(secName, secVal);
  }
  // A sandbox has no access key in front of it, so it is public whatever its identity.
  assertNoPublicUnsignedWebhooks(target.envName, {
    secrets: input.secrets,
    vars: input.vars,
    envVars: input.envVars,
    workerBindings: input.workerBindings,
  });

  const existingRecord = await platform.getWorker(target.dispatchNamespace, target.sandboxId);
  const existingDb = await platform.getDatabase(target.sandboxId);
  const existingScript = toExistingScriptState(existingRecord);
  const hadExistingDatabase = Boolean(existingDb);
  const appliedMigrationNames = new AppliedMigrationSet([
    ...(existingDb?.appliedMigrations.map((m) => m.name) ?? []),
    ...(input.envState?.appliedMigrations ?? []),
  ]);

  const resolvedPlan = computeDeployPlanFromResolvedState({
    target,
    scriptName,
    databaseName,
    input: {
      ...input,
      target,
      project: input.project || target.projectId || "project",
      envState: {
        ...input.envState,
        currentGraphHash: input.envState?.currentGraphHash ?? input.envState?.graphHash ?? existingDb?.graphHash ?? existingRecord?.graphHash ?? null,
        existingQueues: input.envState?.existingQueues ?? input.envState?.queues ?? existingRecord?.queues,
        existingWorkflows:
          input.envState?.existingWorkflows ??
          input.envState?.workflows ??
          existingRecord?.workflows.map((wf) => ({
            workflowName: wf.name,
            className: wf.className,
          })),
      },
    },
    existingScript,
    dbExists: hadExistingDatabase || Boolean(input.envState?.databaseExists),
    appliedMigrationNames,
  });

  const appliedActions: ProvisionerResourceAction[] = [];
  const { steps, beginStep } = timeSteps(input, clock);

  const nextCodeHash = input.codeHash ?? input.bundle.sha256;
  const nextGraphHash = input.graphHash ?? input.bundle.sha256.slice(0, 12);
  const previewUrl = sandboxOrigin(target.sandboxId);

  const run: SandboxApplyRun = {
    platform,
    input,
    target,
    scriptName,
    databaseName,
    existingRecord,
    existingDb,
    existingScript,
    hadExistingDatabase,
    appliedMigrationNames,
    resolvedPlan,
    nextCodeHash,
    nextGraphHash,
    previewUrl,
    appliedActions,
    steps,
    beginStep,
  };
  if (resolvedPlan.action === "noop" && existingRecord) return applyNoChanges(run, existingRecord);
  if (resolvedPlan.action === "hot_apply_graphs" && existingRecord) return hotApplyGraphs(run, existingRecord);
  return applyInFull(run);
}

export function createHostedSandboxProvisioner(options?: HostedSandboxProvisionerOptions): DeployProvisioner {
  const platform: SandboxPlatform = options?.platform ?? defaultSandboxDispatchPlatform;
  if (options?.now) {
    platform.setNow(options.now);
  }
  const clock = options?.clock ?? Date.now;

  return {
    async plan(
      inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
      buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
      envStateArg?: DeployPlanEnvironmentState,
    ): Promise<ProvisionerPlanResult> {
      const normalizedInput = normalizePlanCallArguments(inputOrTargetOrArtifact, buildArtifactOrTarget, envStateArg);
      const target = PlatformSandboxDeployTargetSchema.parse(normalizedInput.target);
      const { scriptName, databaseName } = deriveEnvironmentResourceNames(normalizedInput.project || target.projectId || "project", target);

      const existingRecord = await platform.getWorker(target.dispatchNamespace, target.sandboxId);
      const existingDb = await platform.getDatabase(target.sandboxId);
      const existingScript = toExistingScriptState(existingRecord);
      const envState = normalizedInput.envState;
      const dbExists = envState?.databaseExists !== undefined ? envState.databaseExists : Boolean(existingDb) || Boolean(existingRecord?.buildHash);

      const appliedMigrationNames = new AppliedMigrationSet([
        ...(existingDb?.appliedMigrations.map((m) => m.name) ?? []),
        ...(envState?.appliedMigrations ?? []),
      ]);

      return computeDeployPlanFromResolvedState({
        target,
        scriptName,
        databaseName,
        input: {
          ...normalizedInput,
          target,
          project: normalizedInput.project || target.projectId || "project",
          envState: {
            ...envState,
            currentGraphHash: envState?.currentGraphHash ?? envState?.graphHash ?? existingDb?.graphHash ?? existingRecord?.graphHash ?? null,
            existingQueues: envState?.existingQueues ?? envState?.queues ?? existingRecord?.queues,
            existingWorkflows:
              envState?.existingWorkflows ??
              envState?.workflows ??
              existingRecord?.workflows.map((wf) => ({
                workflowName: wf.name,
                className: wf.className,
              })),
          },
        },
        existingScript,
        dbExists,
        appliedMigrationNames,
      });
    },

    async apply(
      inputOrTargetOrArtifact: ProvisionerApplyInput | DeployTarget | DeployBuildArtifactInput,
      planOrArtifactOrTarget?: DeployPlan | DeployBuildArtifactInput | DeployTarget,
      artifactArg?: DeployBuildArtifactInput,
      optionsArg?: {
        actor?: string;
        deployId?: string;
        onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
        onStepStart?: ProvisionerStepStartListener;
      },
    ): Promise<ProvisionerApplyResult> {
      const input = normalizeApplyCallArguments(inputOrTargetOrArtifact, planOrArtifactOrTarget, artifactArg, optionsArg);
      const target = PlatformSandboxDeployTargetSchema.parse(input.target);

      return applyToSandbox(platform, clock, input, target);
    },

    async putGraph(
      inputOrTargetOrGraphs: ProvisionerPutGraphInput | DeployTarget | Record<string, string> | Array<{ id: string; [key: string]: unknown }>,
      graphsOrTarget?: Record<string, string> | Array<{ id: string; [key: string]: unknown }> | DeployTarget,
      schedulesArg?: Array<Record<string, unknown> | string>,
      optionsArg?: {
        project?: string;
        actor?: string;
        deployId?: string;
        graphHash?: string;
        cronTriggers?: string[];
      },
    ): Promise<ProvisionerPutGraphResult> {
      const normalized = normalizePutGraphCallArguments(inputOrTargetOrGraphs, graphsOrTarget, schedulesArg, optionsArg);
      const target = PlatformSandboxDeployTargetSchema.parse(normalized.target);
      const dbRecord = await platform.ensureDatabase(target.sandboxId);
      const existingWorker = await platform.getWorker(target.dispatchNamespace, target.sandboxId);

      const graphMap: Record<string, string> =
        normalized.graphs && Object.keys(normalized.graphs).length > 0
          ? normalized.graphs
          : {
              [normalized.graphId ?? "wf_default"]: normalized.graphJson ?? "{}",
            };

      let updatedAt = new Date().toISOString();
      const graphIds: string[] = [];
      for (const [gId, gJson] of Object.entries(graphMap)) {
        const stored = await platform.putStoredGraph(target.sandboxId, APP_WORKSPACE, gId, gJson, normalized.graphHash);
        updatedAt = stored.updatedAt;
        graphIds.push(gId);
      }

      if (existingWorker && normalized.graphHash) {
        existingWorker.graphHash = normalized.graphHash;
        await platform.updateWorkerHashes(target.dispatchNamespace, target.sandboxId, { graphHash: normalized.graphHash });
      }

      let schedulesUpdatedCount = 0;
      if (normalized.schedules && normalized.schedules.length > 0) {
        const scheduleObjs = normalized.schedules.map((s, idx) => (typeof s === "string" ? { id: `sched_${idx + 1}`, cron_expression: s, active: 1 } : s));
        const schedRes = await platform.putScheduleRows(target.sandboxId, scheduleObjs);
        schedulesUpdatedCount = schedRes.count;
      }

      return {
        target,
        deployId: normalized.deployId ?? "dep_sandbox_hot_apply",
        scriptName: target.sandboxId,
        databaseId: dbRecord.uuid,
        graphId: graphIds[0] ?? normalized.graphId ?? "wf_default",
        graphIds,
        graphHash: normalized.graphHash ?? dbRecord.graphHash ?? existingWorker?.graphHash ?? "sha256_graph",
        workerVersionId: existingWorker?.versionId ?? null,
        rebuiltWorker: false,
        liveWithoutRedeploy: true,
        schedulesUpdatedCount,
        updatedAt,
      };
    },

    async putSecret(
      inputOrTarget: ProvisionerPutSecretInput | DeployTarget,
      secretNameArg?: string,
      secretValueArg?: string,
      optionsArg?: {
        project?: string;
        actor?: string;
        deployId?: string;
      },
    ): Promise<ProvisionerPutSecretResult> {
      const input = normalizePutSecretCallArguments(inputOrTarget, secretNameArg, secretValueArg, optionsArg);
      const target = PlatformSandboxDeployTargetSchema.parse(input.target);
      const res = await platform.putSecret(target.dispatchNamespace, target.sandboxId, input.secretName, input.secretValue);
      return {
        target,
        scriptName: target.sandboxId,
        secretName: input.secretName,
        updatedAt: res.updatedAt,
      };
    },

    async promote(input: ProvisionerPromoteInput): Promise<ProvisionerPromoteResult> {
      const sourceTarget = DeployTargetSchema.parse(input.sourceTarget);
      const destinationTarget = DeployTargetSchema.parse(input.destinationTarget);
      const delegate = destinationTarget.type === "byoc" && options?.byocProvisioner ? options.byocProvisioner : this;
      const applied = await delegate.apply({
        target: destinationTarget,
        project: input.project,
        actor: input.actor,
        deployId: input.deployId,
        buildHash: input.buildHash,
        codeHash: input.codeHash,
        graphHash: input.graphHash,
        bundle: input.bundle,
        migrations: input.migrations,
        queues: input.queues,
        cronTriggers: input.cronTriggers,
        workflows: input.workflows,
        graphs: input.graphs,
        schedules: input.schedules,
        secrets: input.secrets,
      });
      return {
        ...applied,
        promotedFromEnv: sourceTarget.envName ?? "preview",
        reusedArtifactBuildHash: input.buildHash,
      };
    },

    async destroy(
      inputOrTarget: ProvisionerDestroyInput | DeployTarget,
      optionsArg?: {
        project?: string;
        actor?: string;
        deployId?: string;
      },
    ): Promise<ProvisionerDestroyResult> {
      const input = normalizeDestroyCallArguments(inputOrTarget, optionsArg);
      const target = PlatformSandboxDeployTargetSchema.parse(input.target);
      const { scriptName, databaseName } = deriveEnvironmentResourceNames(input.project || target.projectId || "project", target);
      await platform.destroySandbox(target.dispatchNamespace, target.sandboxId);
      return {
        target,
        scriptName,
        databaseName,
        removedResources: [scriptName, databaseName],
        destroyedAt: new Date().toISOString(),
      };
    },
  };
}

export class HostedSandboxTarget implements DeployProvisioner {
  readonly platform: SandboxPlatform;
  private readonly provisioner: DeployProvisioner;

  constructor(options?: HostedSandboxProvisionerOptions) {
    this.platform = options?.platform ?? defaultSandboxDispatchPlatform;
    this.provisioner = createHostedSandboxProvisioner({
      ...options,
      platform: this.platform,
    });
  }

  static create(options?: HostedSandboxProvisionerOptions): HostedSandboxTarget {
    return new HostedSandboxTarget(options);
  }

  plan(
    inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
    buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
    envState?: DeployPlanEnvironmentState,
  ): Promise<ProvisionerPlanResult> {
    return this.provisioner.plan(inputOrTargetOrArtifact, buildArtifactOrTarget, envState);
  }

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
  ): Promise<ProvisionerApplyResult> {
    return this.provisioner.apply(inputOrTargetOrArtifact, planOrArtifactOrTarget, artifactArg, options);
  }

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
  ): Promise<ProvisionerPutGraphResult> {
    return this.provisioner.putGraph(inputOrTargetOrGraphs, graphsOrTarget, schedulesArg, options);
  }

  putSecret(
    inputOrTarget: ProvisionerPutSecretInput | DeployTarget,
    secretName?: string,
    secretValue?: string,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerPutSecretResult> {
    return this.provisioner.putSecret(inputOrTarget, secretName, secretValue, options);
  }

  promote(input: ProvisionerPromoteInput): Promise<ProvisionerPromoteResult> {
    return this.provisioner.promote(input);
  }

  destroy(
    inputOrTarget: ProvisionerDestroyInput | DeployTarget,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerDestroyResult> {
    return this.provisioner.destroy(inputOrTarget, options);
  }

  private static readonly defaultInstance = new HostedSandboxTarget();

  static plan(
    inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
    buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
    envState?: DeployPlanEnvironmentState,
  ): Promise<ProvisionerPlanResult> {
    return HostedSandboxTarget.defaultInstance.plan(inputOrTargetOrArtifact, buildArtifactOrTarget, envState);
  }

  static apply(
    inputOrTargetOrArtifact: ProvisionerApplyInput | DeployTarget | DeployBuildArtifactInput,
    planOrArtifactOrTarget?: DeployPlan | DeployBuildArtifactInput | DeployTarget,
    artifactArg?: DeployBuildArtifactInput,
    options?: {
      actor?: string;
      deployId?: string;
      onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
      onStepStart?: ProvisionerStepStartListener;
    },
  ): Promise<ProvisionerApplyResult> {
    return HostedSandboxTarget.defaultInstance.apply(inputOrTargetOrArtifact, planOrArtifactOrTarget, artifactArg, options);
  }

  static putGraph(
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
  ): Promise<ProvisionerPutGraphResult> {
    return HostedSandboxTarget.defaultInstance.putGraph(inputOrTargetOrGraphs, graphsOrTarget, schedulesArg, options);
  }

  static putSecret(
    inputOrTarget: ProvisionerPutSecretInput | DeployTarget,
    secretName?: string,
    secretValue?: string,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerPutSecretResult> {
    return HostedSandboxTarget.defaultInstance.putSecret(inputOrTarget, secretName, secretValue, options);
  }

  static promote(input: ProvisionerPromoteInput): Promise<ProvisionerPromoteResult> {
    return HostedSandboxTarget.defaultInstance.promote(input);
  }

  static destroy(
    inputOrTarget: ProvisionerDestroyInput | DeployTarget,
    options?: {
      project?: string;
      actor?: string;
      deployId?: string;
    },
  ): Promise<ProvisionerDestroyResult> {
    return HostedSandboxTarget.defaultInstance.destroy(inputOrTarget, options);
  }
}
