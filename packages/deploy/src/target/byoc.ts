import { applyPendingMigrations, carriedUploadSecrets, scheduleRowsOf, writeDeployRecords } from "../deploy-writes.ts";
import { composedParts } from "../kit/upload-parts.ts";
import { AppliedMigrationSet } from "../migration-key.ts";
import { UNSIGNED_WEBHOOKS_FLAG, assertNoPublicUnsignedWebhooks, dropHeldUnsignedWebhooksFlag } from "../unsigned-webhooks.ts";
import { APP_WORKSPACE } from "../worker/graph-run.ts";
import {
  normalizeApplyCallArguments,
  normalizeDestroyCallArguments,
  normalizePlanCallArguments,
  normalizePutGraphCallArguments,
  normalizePutSecretCallArguments,
} from "./call-arguments.ts";
import { isMutatingApiCall } from "./control-plane.ts";
import type { CloudflareApiClient, CloudflareD1DatabaseState, CloudflareWorkerScriptState } from "./control-plane.ts";
import { ByocDeployTargetSchema, DeployTargetSchema, TokenResolverContextSchema } from "./deploy-target.ts";
import type { ByocDeployTarget, DeployTarget, TokenResolver, TokenResolverContext } from "./deploy-target.ts";
import { MockCloudflareControlPlane } from "./mock-control-plane.ts";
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

/** What the account holds for this environment before the deploy. */
interface ByocAccountState {
  existingScript: CloudflareWorkerScriptState | null;
  /** The database is in the account's list. */
  apiDbExists: boolean;
  existingDbState: CloudflareD1DatabaseState | null;
  /** Undefined when the client cannot list them. */
  existingQueuesFromApi: string[] | undefined;
  existingWorkflowsFromApi: Array<{ workflowName: string; className: string }> | undefined;
}

/** The reads that plan and apply both start from, one after another. */
async function readAccountState(
  apiClient: CloudflareApiClient,
  where: { target: ByocDeployTarget; token: string; scriptName: string; databaseName: string },
  trustedVersionIds: ProvisionerPlanInput["trustedVersionIds"],
): Promise<ByocAccountState> {
  const { target, token, scriptName, databaseName } = where;
  const existingScript = await apiClient.getScript(target.accountId, token, scriptName, trustedVersionIds ? { trustedVersionIds } : undefined);
  const existingDbs = await apiClient.listDatabases(target.accountId, token);
  const apiDbExists = existingDbs.some((d) => d.name === databaseName);
  const existingDbState = apiDbExists
    ? apiClient.getDatabase
      ? await apiClient.getDatabase(target.accountId, token, databaseName)
      : await apiClient.ensureDatabase(target.accountId, token, databaseName)
    : null;

  const existingQueuesFromApi = apiClient.listQueues ? (await apiClient.listQueues(target.accountId, token)).map((q) => q.queueName) : undefined;
  const existingWorkflowsFromApi = apiClient.listWorkflows
    ? (await apiClient.listWorkflows(target.accountId, token))
        .filter((wf) => wf.scriptName === scriptName)
        .map((wf) => ({ workflowName: wf.name, className: wf.className }))
    : undefined;

  return { existingScript, apiDbExists, existingDbState, existingQueuesFromApi, existingWorkflowsFromApi };
}

/** Numbers the steps and hands each one to the caller as it ends. */
function recordSteps(input: ProvisionerApplyInput) {
  const steps: ProvisionerDeploymentStep[] = [];
  let stepOrder = 1;
  const emitStep = async (
    stepName: string,
    resourceKind: ProvisionerResourceAction["kind"],
    resourceName: string,
    action: ProvisionerDeploymentStep["action"],
    status: "succeeded" | "skipped",
    summary: string,
  ) => {
    const step: ProvisionerDeploymentStep = {
      stepOrder: stepOrder++,
      stepName,
      resourceKind,
      resourceName,
      action,
      status,
      summary,
      timestamp: new Date().toISOString(),
    };
    steps.push(step);
    if (input.onStep) {
      await input.onStep(step);
    }
  };
  return { steps, emitStep };
}

/** One apply: its input, what the account held before it, the plan, and the actions and steps so far. */
interface ByocApplyRun {
  apiClient: CloudflareApiClient;
  input: ProvisionerApplyInput;
  target: ByocDeployTarget;
  token: string;
  scriptName: string;
  databaseName: string;
  /** apiClient.calls.length before the first read. */
  callsBefore: number;
  accountState: ByocAccountState;
  appliedMigrationNames: AppliedMigrationSet;
  resolvedPlan: ProvisionerPlanResult;
  nextCodeHash: string;
  nextGraphHash: string;
  defaultUrl: string;
  heldSecrets: Set<string>;
  missingSecrets: Array<[string, string]>;
  droppedFlag: boolean;
  accountCodeMatches: boolean;
  appliedActions: ProvisionerResourceAction[];
  steps: ProvisionerDeploymentStep[];
  emitStep: ReturnType<typeof recordSteps>["emitStep"];
}

/** No changes: one skipped step, and no mutating call. */
async function applyNoChanges(run: ByocApplyRun, existingScript: CloudflareWorkerScriptState): Promise<ProvisionerApplyResult> {
  const { apiClient, input, target, scriptName, databaseName, callsBefore, nextCodeHash, nextGraphHash, defaultUrl, steps, emitStep } = run;
  const { existingDbState } = run.accountState;
  await emitStep(
    "d1_database",
    "d1_database",
    databaseName,
    "noop",
    "skipped",
    `No changes — environment ${target.envName} already at build ${input.buildHash.slice(0, 12)}`,
  );
  const newCalls = apiClient.calls.slice(callsBefore);
  const mutatingCallCount = newCalls.filter(isMutatingApiCall).length;
  return {
    target,
    deployId: input.deployId ?? "dep_apply",
    scriptName,
    versionId: existingScript?.versionId ?? `ver_${input.buildHash.slice(0, 8)}`,
    databaseId: existingDbState?.uuid ?? `d1_${databaseName}`,
    databaseName,
    url: defaultUrl,
    previewUrl: defaultUrl,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    action: "noop",
    noChanges: true,
    changes: 0,
    liveWithoutRedeploy: false,
    rebuiltWorker: false,
    mutatingCallCount,
    appliedActions: [],
    steps,
    deployedAt: new Date().toISOString(),
  };
}

/** Graph-only hot-apply path: update D1 stored graphs & schedules directly without uploading Worker script */
async function hotApplyGraphs(run: ByocApplyRun, existingScript: CloudflareWorkerScriptState): Promise<ProvisionerApplyResult> {
  const {
    apiClient,
    input,
    target,
    token,
    scriptName,
    databaseName,
    callsBefore,
    resolvedPlan,
    nextCodeHash,
    nextGraphHash,
    defaultUrl,
    appliedActions,
    steps,
    emitStep,
  } = run;
  const { existingDbState } = run.accountState;
  const dbState = existingDbState ?? (await apiClient.ensureDatabase(target.accountId, token, databaseName));

  // Story 11.26: the graphs and schedule rows in one write, then the Cron Triggers, the step, and the deploy-state record
  // last (the order of the item-by-item writes before it).
  const graphEntries = Object.entries(input.graphs ?? {});
  const marker: Array<[string, string]> = [["__workflows__", JSON.stringify({ graphHash: nextGraphHash })]];
  const where = { accountId: target.accountId, token, databaseId: dbState.uuid, scriptName, databaseName };
  await writeDeployRecords(apiClient, where, {
    graphs: (graphEntries.length > 0 ? graphEntries : marker).map(([graphId, graphJson]) => ({ workspaceId: APP_WORKSPACE, graphId, graphJson })),
    ...(input.schedules && input.schedules.length > 0 ? { schedules: scheduleRowsOf(input.schedules) } : {}),
  });
  if (resolvedPlan.cronTriggers.changed && input.cronTriggers) {
    await apiClient.putCronTriggers(target.accountId, token, scriptName, input.cronTriggers);
  }
  for (const [graphId] of graphEntries) {
    const summary = `Hot-applied workflow graph ${graphId} to D1 ${databaseName} (Live without redeploy)`;
    appliedActions.push({ kind: "graph", name: graphId, action: "update", summary });
  }
  if (graphEntries.length === 0) {
    const summary = `Hot-applied workflow graphs (${nextGraphHash.slice(0, 8)}) to D1 ${databaseName} (Live without redeploy)`;
    appliedActions.push({ kind: "graph", name: databaseName, action: "update", summary });
  }

  await emitStep(
    "workflow_graphs",
    "graph",
    databaseName,
    "hot_apply_graphs",
    "succeeded",
    `Live without redeploy — updated workflow graphs (${nextGraphHash.slice(0, 8)}) in ${databaseName}`,
  );
  await writeDeployRecords(apiClient, where, { state: { buildHash: input.buildHash, codeHash: nextCodeHash, graphHash: nextGraphHash } });

  const newCalls = apiClient.calls.slice(callsBefore);
  const mutatingCallCount = newCalls.filter(isMutatingApiCall).length;

  return {
    target,
    deployId: input.deployId ?? "dep_apply",
    scriptName,
    versionId: existingScript?.versionId ?? `ver_${nextCodeHash.slice(0, 8)}`,
    databaseId: dbState.uuid,
    databaseName,
    url: defaultUrl,
    previewUrl: defaultUrl,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    action: "hot_apply_graphs",
    noChanges: false,
    changes: appliedActions.length,
    liveWithoutRedeploy: true,
    rebuiltWorker: false,
    mutatingCallCount,
    appliedActions,
    steps,
    deployedAt: new Date().toISOString(),
  };
}

/** Bookmarks an existing database, then runs the pending migrations. Returns the bookmark, if one was taken. */
async function migrateDatabase(run: ByocApplyRun, dbState: CloudflareD1DatabaseState): Promise<string | undefined> {
  const { apiClient, input, target, token, appliedMigrationNames, appliedActions, emitStep } = run;
  const { existingDbState } = run.accountState;
  // An existing database gets a Time Travel bookmark before its first pending migration, kept with the deployment so a
  // rollback can restore the data. If the bookmark cannot be taken, the deploy stops here, before any migration runs.
  let preMigrationBookmark: string | undefined;
  if (existingDbState && (input.migrations ?? []).some((mig) => !appliedMigrationNames.has(mig.name))) {
    preMigrationBookmark = await apiClient.getD1Bookmark(target.accountId, token, dbState.uuid);
    await input.onPreMigrationBookmark?.({ databaseId: dbState.uuid, bookmark: preMigrationBookmark });
  }
  const pending = (input.migrations ?? []).filter((m) => !appliedMigrationNames.has(m.name));
  const where = { accountId: target.accountId, token, databaseId: dbState.uuid };
  await applyPendingMigrations(
    apiClient,
    where,
    pending.map((m) => ({ name: m.name, sql: m.sql, sha256: m.sha256 ?? `sha256_${m.name}` })),
  );
  for (const mig of pending) {
    appliedActions.push({ kind: "d1_migration", name: mig.name, action: "create", summary: `Applied D1 migration ${mig.name}` });
    await emitStep("d1_migrations", "d1_migration", mig.name, "create", "succeeded", `Applied D1 migration ${mig.name}`);
  }
  return preMigrationBookmark;
}

/** Full create / update path */
async function applyInFull(run: ByocApplyRun): Promise<ProvisionerApplyResult> {
  const {
    apiClient,
    input,
    target,
    token,
    scriptName,
    databaseName,
    callsBefore,
    resolvedPlan,
    nextCodeHash,
    nextGraphHash,
    defaultUrl,
    heldSecrets,
    missingSecrets,
    droppedFlag,
    accountCodeMatches,
    appliedActions,
    steps,
    emitStep,
  } = run;
  const { existingScript, existingDbState, existingQueuesFromApi, existingWorkflowsFromApi } = run.accountState;
  const dbState = existingDbState ?? (await apiClient.ensureDatabase(target.accountId, token, databaseName));
  if (!existingDbState) {
    appliedActions.push({
      kind: "d1_database",
      name: databaseName,
      action: "create",
      summary: `Created D1 database ${databaseName}`,
    });
    await emitStep("d1_database", "d1_database", databaseName, "create", "succeeded", `Created D1 database ${databaseName}`);
  } else {
    await emitStep("d1_database", "d1_database", databaseName, "unchanged", "skipped", `Reused existing D1 database ${databaseName}`);
  }

  const preMigrationBookmark = await migrateDatabase(run, dbState);
  const where = { accountId: target.accountId, token, databaseId: dbState.uuid };

  const existingQueueSet = new Set(existingQueuesFromApi ?? []);
  for (const q of input.queues ?? []) {
    if (!existingQueueSet.has(q)) {
      await apiClient.ensureQueue(target.accountId, token, q);
      appliedActions.push({
        kind: "queue",
        name: q,
        action: "create",
        summary: `Ensured Queue ${q}`,
      });
      await emitStep("queues", "queue", q, "create", "succeeded", `Ensured Queue ${q}`);
    }
  }

  let versionId = existingScript?.versionId ?? "";
  let url = defaultUrl;
  const scriptChanged =
    !existingScript ||
    (existingScript.codeHash ?? existingScript.sha256) !== nextCodeHash ||
    missingSecrets.length > 0 ||
    droppedFlag ||
    input.uploadAgain === true;

  // Story 4.8: the secrets the Worker does not hold yet ride on the upload (see ProvisionerApplyInput.uploadSecrets).
  const carriedSecrets = scriptChanged ? carriedUploadSecrets(input.uploadSecrets, heldSecrets, input.changedUploadSecrets) : [];
  if (scriptChanged) {
    const uploaded = await apiClient.putScript(target.accountId, token, scriptName, {
      code: input.bundle.code,
      ...composedParts(input.bundle),
      sha256: nextCodeHash,
      ...(carriedSecrets.length > 0 ? { secrets: Object.fromEntries(carriedSecrets) } : {}),
      cronTriggers: input.cronTriggers,
      databaseId: dbState.uuid,
      ...(input.workerBindings ? { deployBindings: input.workerBindings } : {}),
      ...(input.compatibilityFlags && input.compatibilityFlags.length > 0 ? { compatibilityFlags: input.compatibilityFlags } : {}),
      ...(input.bundle.assets && input.bundle.assets.length > 0 ? { assets: input.bundle.assets } : {}),
      ...(input.bundle.identity ? { identity: input.bundle.identity } : {}),
    });
    versionId = uploaded.versionId;
    url = uploaded.url;
    const scriptAction = existingScript ? "update" : "create";
    appliedActions.push({
      kind: "worker_script",
      name: scriptName,
      action: scriptAction,
      summary: `Uploaded Worker ${scriptName} (${versionId})`,
    });
    await emitStep("worker_bundle", "worker_script", scriptName, scriptAction, "succeeded", `Uploaded Worker ${scriptName} (${versionId})`);
  } else {
    await emitStep("worker_bundle", "worker_script", scriptName, "unchanged", "skipped", `Worker script ${scriptName} unchanged (${versionId})`);
  }

  // Also when the last one was removed (story 14.43): Cloudflare keeps a Worker's schedules until they are replaced.
  if (input.cronTriggers && (resolvedPlan.cronTriggers.changed || (!existingScript && input.cronTriggers.length > 0))) {
    await apiClient.putCronTriggers(target.accountId, token, scriptName, input.cronTriggers);
    await emitStep(
      "cron_triggers",
      "cron_trigger",
      scriptName,
      "update",
      "succeeded",
      input.cronTriggers.length > 0 ? `Configured ${input.cronTriggers.length} Cron Trigger(s) on ${scriptName}` : `Removed the Cron Triggers of ${scriptName}`,
    );
  }

  const existingWfMap = new Map((existingWorkflowsFromApi ?? []).map((w) => [w.workflowName, w.className]));
  for (const wf of input.workflows ?? []) {
    if (existingWfMap.get(wf.name) !== wf.className || scriptChanged) {
      await apiClient.putWorkflow(target.accountId, token, wf.name, {
        className: wf.className,
        scriptName,
      });
    }
  }

  // Story 11.26: the graphs and schedule rows go in one write (deploy-writes.ts); the deploy-state record goes last, after
  // the step and the secrets (the order of the item-by-item writes before it).
  // Written again after a deploy that did not end well: the graphs may be its own while the recorded hash is still the old one.
  const graphChanged = input.uploadAgain === true || (existingDbState?.graphHash ?? existingScript?.graphHash ?? null) !== nextGraphHash;
  const graphEntries = Object.entries(input.graphs ?? {});
  const writeGraphs = graphEntries.length > 0 && (graphChanged || !existingDbState);
  const writeSchedules = Boolean(input.schedules && input.schedules.length > 0 && (graphChanged || !existingDbState));
  await writeDeployRecords(
    apiClient,
    { ...where, scriptName, databaseName },
    {
      ...(writeGraphs ? { graphs: graphEntries.map(([graphId, graphJson]) => ({ workspaceId: APP_WORKSPACE, graphId, graphJson })) } : {}),
      ...(writeSchedules ? { schedules: scheduleRowsOf(input.schedules!) } : {}),
    },
  );
  if (writeGraphs) {
    for (const [graphId] of graphEntries) {
      const action = existingDbState ? "update" : "create";
      appliedActions.push({ kind: "graph", name: graphId, action, summary: `Stored workflow graph ${graphId} in D1 ${databaseName}` });
    }
    await emitStep(
      "workflow_graphs",
      "graph",
      databaseName,
      existingDbState ? "update" : "create",
      "succeeded",
      `Stored ${graphEntries.length} workflow graph(s) in D1 ${databaseName}`,
    );
  }

  const existingSecrets = new Set(existingScript?.secrets ?? []);
  for (const [secName, secVal] of Object.entries(input.secrets ?? {})) {
    if (!existingSecrets.has(secName)) {
      await apiClient.putScriptSecret(target.accountId, token, scriptName, secName, secVal);
      appliedActions.push({ kind: "secret", name: secName, action: "update", summary: `Bound secret ${secName} on ${scriptName}` });
    }
  }

  await writeDeployRecords(
    apiClient,
    { ...where, scriptName, databaseName },
    { state: { buildHash: input.buildHash, codeHash: nextCodeHash, graphHash: nextGraphHash } },
  );

  const newCalls = apiClient.calls.slice(callsBefore);
  const mutatingCallCount = newCalls.filter(isMutatingApiCall).length;

  return {
    target,
    deployId: input.deployId ?? "dep_apply",
    scriptName,
    versionId,
    databaseId: dbState.uuid,
    databaseName,
    url,
    previewUrl: url,
    buildHash: input.buildHash,
    codeHash: nextCodeHash,
    graphHash: nextGraphHash,
    // a plan that said noop or graph-only while the Worker is missing in the account was carried out in full
    action:
      (!existingScript || !accountCodeMatches) && (resolvedPlan.action === "noop" || resolvedPlan.action === "hot_apply_graphs")
        ? existingScript || existingDbState
          ? "update"
          : "create"
        : resolvedPlan.action,
    noChanges: appliedActions.length === 0,
    changes: appliedActions.length,
    liveWithoutRedeploy: false,
    rebuiltWorker: scriptChanged,
    ...(carriedSecrets.length > 0 ? { uploadedSecrets: carriedSecrets.map(([name]) => name) } : {}),
    mutatingCallCount,
    appliedActions,
    steps,
    ...(preMigrationBookmark ? { preMigrationBookmark } : {}),
    deployedAt: new Date().toISOString(),
  };
}

/** Reads the account, plans, then takes one of three paths: nothing to do, graphs only, or in full. */
async function applyToAccount(
  apiClient: CloudflareApiClient,
  input: ProvisionerApplyInput,
  { target, token }: { target: ByocDeployTarget; token: string },
): Promise<ProvisionerApplyResult> {
  const { scriptName, databaseName } = deriveEnvironmentResourceNames(input.project, target.envName);

  const callsBefore = apiClient.calls.length;

  const accountState = await readAccountState(apiClient, { target, token, scriptName, databaseName }, input.trustedVersionIds);
  const { existingScript, apiDbExists, existingDbState, existingQueuesFromApi, existingWorkflowsFromApi } = accountState;
  await input.onDatabaseRead?.(existingDbState);

  const appliedMigrationNames = new AppliedMigrationSet([
    ...(existingDbState?.appliedMigrations.map((m) => m.name) ?? []),
    ...(input.envState?.appliedMigrations ?? []),
  ]);

  const resolvedPlan = computeDeployPlanFromResolvedState({
    target,
    scriptName,
    databaseName,
    input: {
      ...input,
      envState: {
        ...input.envState,
        ...(input.envState?.currentBuildHash === undefined && existingDbState?.buildHash ? { currentBuildHash: existingDbState.buildHash } : {}),
        currentGraphHash: input.envState?.currentGraphHash ?? input.envState?.graphHash ?? existingDbState?.graphHash ?? existingScript?.graphHash ?? null,
        existingQueues: input.envState?.existingQueues ?? input.envState?.queues ?? existingQueuesFromApi,
        existingWorkflows: input.envState?.existingWorkflows ?? input.envState?.workflows ?? existingWorkflowsFromApi,
      },
    },
    existingScript,
    dbExists: apiDbExists || Boolean(input.envState?.databaseExists),
    appliedMigrationNames,
  });

  const appliedActions: ProvisionerResourceAction[] = [];
  const { steps, emitStep } = recordSteps(input);

  const nextCodeHash = input.codeHash ?? input.bundle.sha256;
  const nextGraphHash = input.graphHash ?? input.bundle.sha256.slice(0, 12);
  const defaultUrl = `https://${scriptName}.workers.dev`;

  // Fast idempotent no-op path: zero mutating calls to the Cloudflare API
  // "No changes" must hold in the account: a missing Worker, or one whose code hash is unknown or not the one to upload, is redeployed.
  // Story 4.8: a secret of `uploadSecrets` the Worker lacks (a failed earlier deploy, an out-of-band delete) is a change to
  // the Worker: it is uploaded again carrying the secret, never put on its own after a version without it went live.
  const heldSecrets = new Set(existingScript?.secrets ?? []);
  const droppedFlag = await dropHeldUnsignedWebhooksFlag(apiClient, { accountId: target.accountId, token, scriptName, envName: target.envName }, input, [
    ...heldSecrets,
  ]);
  if (droppedFlag)
    appliedActions.push({
      kind: "secret",
      name: UNSIGNED_WEBHOOKS_FLAG,
      action: "delete",
      summary: `Removed secret ${UNSIGNED_WEBHOOKS_FLAG} from ${scriptName}`,
    });
  const missingSecrets = Object.entries(input.uploadSecrets ?? {}).filter(([name]) => !heldSecrets.has(name));
  const accountCodeMatches =
    !input.uploadAgain &&
    !droppedFlag &&
    missingSecrets.length === 0 &&
    Boolean(existingScript?.codeHash) &&
    existingScript!.codeHash === (input.codeHash ?? input.bundle.sha256);
  const run: ByocApplyRun = {
    apiClient,
    input,
    target,
    token,
    scriptName,
    databaseName,
    callsBefore,
    accountState,
    appliedMigrationNames,
    resolvedPlan,
    nextCodeHash,
    nextGraphHash,
    defaultUrl,
    heldSecrets,
    missingSecrets,
    droppedFlag,
    accountCodeMatches,
    appliedActions,
    steps,
    emitStep,
  };
  if (resolvedPlan.action === "noop" && existingScript && accountCodeMatches) return applyNoChanges(run, existingScript);
  if (resolvedPlan.action === "hot_apply_graphs" && existingScript && accountCodeMatches) return hotApplyGraphs(run, existingScript);
  return applyInFull(run);
}

export function createByocProvisioner(options: { apiClient: CloudflareApiClient; resolveToken: TokenResolver }): DeployProvisioner {
  const { apiClient, resolveToken } = options;

  async function resolveTargetToken(rawTarget: DeployTarget, context: TokenResolverContext): Promise<{ target: ByocDeployTarget; token: string }> {
    const target = ByocDeployTargetSchema.parse(rawTarget);
    const parsedContext = TokenResolverContextSchema.parse(context);
    const token = await resolveToken(target.tokenRef, parsedContext);
    return { target, token };
  }

  return {
    async plan(
      inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
      buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
      envStateArg?: DeployPlanEnvironmentState,
    ): Promise<ProvisionerPlanResult> {
      const normalizedInput = normalizePlanCallArguments(inputOrTargetOrArtifact, buildArtifactOrTarget, envStateArg);

      const { target, token } = await resolveTargetToken(normalizedInput.target, {
        actor: normalizedInput.actor ?? "studio_planner",
        deployId: normalizedInput.deployId ?? "plan_check",
        action: "plan",
      });
      const { scriptName, databaseName } = deriveEnvironmentResourceNames(normalizedInput.project, target.envName);

      const { existingScript, apiDbExists, existingDbState, existingQueuesFromApi, existingWorkflowsFromApi } = await readAccountState(
        apiClient,
        { target, token, scriptName, databaseName },
        normalizedInput.trustedVersionIds,
      );

      const envState = normalizedInput.envState;
      const dbExists = envState?.databaseExists !== undefined ? envState.databaseExists : apiDbExists || Boolean(envState?.deployedRev);

      const appliedMigrationNames = new AppliedMigrationSet([
        ...(existingDbState?.appliedMigrations.map((m) => m.name) ?? []),
        ...(envState?.appliedMigrations ?? []),
      ]);

      return computeDeployPlanFromResolvedState({
        target,
        scriptName,
        databaseName,
        input: {
          ...normalizedInput,
          envState: {
            ...envState,
            // what the account itself records as deployed, when the caller does not say (the real client reads it back)
            ...(envState?.currentBuildHash === undefined && existingDbState?.buildHash ? { currentBuildHash: existingDbState.buildHash } : {}),
            currentGraphHash: envState?.currentGraphHash ?? envState?.graphHash ?? existingDbState?.graphHash ?? existingScript?.graphHash ?? null,
            existingQueues: envState?.existingQueues ?? envState?.queues ?? existingQueuesFromApi,
            existingWorkflows: envState?.existingWorkflows ?? envState?.workflows ?? existingWorkflowsFromApi,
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
      assertNoPublicUnsignedWebhooks((input.target as { envName?: string }).envName, input);

      const actionName = (input as ProvisionerApplyInput & { _actionOverride?: string })._actionOverride ?? "apply";
      const { target, token } = await resolveTargetToken(input.target, {
        actor: input.actor ?? "studio_apply",
        deployId: input.deployId ?? "dep_apply",
        action: actionName,
      });

      return applyToAccount(apiClient, input, { target, token });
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

      const { target, token } = await resolveTargetToken(normalized.target, {
        actor: normalized.actor ?? "studio_hot_apply",
        deployId: normalized.deployId ?? "dep_hot_apply",
        action: "putGraph",
      });
      const { scriptName, databaseName } = deriveEnvironmentResourceNames(normalized.project ?? "project", target.envName);
      const existingDb = apiClient.getDatabase ? await apiClient.getDatabase(target.accountId, token, databaseName) : null;
      const dbState = existingDb ?? (await apiClient.ensureDatabase(target.accountId, token, databaseName));

      const graphMap: Record<string, string> =
        normalized.graphs && Object.keys(normalized.graphs).length > 0
          ? normalized.graphs
          : {
              [normalized.graphId ?? "wf_default"]: normalized.graphJson ?? "{}",
            };

      let updatedAt = new Date().toISOString();
      const graphIds: string[] = [];
      for (const [gId, gJson] of Object.entries(graphMap)) {
        const stored = await apiClient.putStoredGraph(target.accountId, token, dbState.uuid, APP_WORKSPACE, gId, gJson);
        updatedAt = stored.updatedAt;
        graphIds.push(gId);
      }

      let schedulesUpdatedCount = 0;
      if (normalized.schedules && normalized.schedules.length > 0 && apiClient.putScheduleRows) {
        const scheduleObjs = normalized.schedules.map((s, idx) => (typeof s === "string" ? { id: `sched_${idx + 1}`, cron_expression: s, active: 1 } : s));
        const schedRes = await apiClient.putScheduleRows(target.accountId, token, dbState.uuid, scheduleObjs);
        schedulesUpdatedCount = schedRes.count;
      }

      if (normalized.cronTriggers) {
        await apiClient.putCronTriggers(target.accountId, token, scriptName, normalized.cronTriggers);
      }

      const existingScript = await apiClient.getScript(target.accountId, token, scriptName);

      if (apiClient.recordDeployState && normalized.graphHash) {
        await apiClient.recordDeployState(target.accountId, token, scriptName, databaseName, {
          graphHash: normalized.graphHash,
        });
      }

      return {
        target,
        deployId: normalized.deployId ?? "dep_hot_apply",
        scriptName,
        databaseId: dbState.uuid,
        graphId: graphIds[0] ?? normalized.graphId ?? "wf_default",
        graphIds,
        graphHash: normalized.graphHash ?? "sha256_graph",
        workerVersionId: existingScript?.versionId ?? null,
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
      const { target, token } = await resolveTargetToken(input.target, {
        actor: input.actor,
        deployId: input.deployId,
        action: "putSecret",
      });
      const { scriptName } = deriveEnvironmentResourceNames(input.project, target.envName);
      await apiClient.putScriptSecret(target.accountId, token, scriptName, input.secretName, input.secretValue);
      return {
        target,
        scriptName,
        secretName: input.secretName,
        updatedAt: new Date().toISOString(),
      };
    },

    async promote(input: ProvisionerPromoteInput): Promise<ProvisionerPromoteResult> {
      const sourceTarget = DeployTargetSchema.parse(input.sourceTarget);
      const destinationTarget = DeployTargetSchema.parse(input.destinationTarget);
      const applied = await this.apply({
        target: destinationTarget,
        project: input.project,
        actor: input.actor,
        deployId: input.deployId,
        buildHash: input.buildHash,
        graphHash: input.graphHash,
        bundle: input.bundle,
        migrations: input.migrations,
        queues: input.queues,
        cronTriggers: input.cronTriggers,
        workflows: input.workflows,
        graphs: input.graphs,
        ...(input.workerBindings ? { workerBindings: input.workerBindings } : {}),
        ...(input.compatibilityFlags ? { compatibilityFlags: input.compatibilityFlags } : {}),
        _actionOverride: "promote",
      } as ProvisionerApplyInput);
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
      const { target, token } = await resolveTargetToken(input.target, {
        actor: input.actor,
        deployId: input.deployId,
        action: "destroy",
      });
      const { scriptName, databaseName } = deriveEnvironmentResourceNames(input.project, target.envName);
      await apiClient.deleteScript(target.accountId, token, scriptName);
      await apiClient.deleteDatabase(target.accountId, token, databaseName);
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

export class ByocCloudflareTarget implements DeployProvisioner {
  readonly apiClient: CloudflareApiClient;
  private readonly provisioner: DeployProvisioner;

  constructor(options?: { apiClient?: CloudflareApiClient; resolveToken?: TokenResolver }) {
    const mock = new MockCloudflareControlPlane();
    this.apiClient = options?.apiClient ?? mock;
    const defaultResolver: TokenResolver = async (tokenRef) => {
      return `cf_scoped_token_for_${tokenRef}`;
    };
    this.provisioner = createByocProvisioner({
      apiClient: this.apiClient,
      resolveToken: options?.resolveToken ?? defaultResolver,
    });
  }

  static create(options?: { apiClient?: CloudflareApiClient; resolveToken?: TokenResolver }): ByocCloudflareTarget {
    return new ByocCloudflareTarget(options);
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
}
