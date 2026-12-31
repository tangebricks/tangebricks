// Issue #218: a project's workflow runs, their history and reruns, moved from index.ts.
import { Hono } from "hono";
import { runDataRules } from "../run-data-rules.ts";
import { STUDIO_PREVIEW_WORKSPACE } from "../preview-workspace.ts";
import type { Executors } from "@tangebricks/sdk";
import type { Catalog } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { heldProject, projectSecrets, signingSecretNotConfigured } from "../project-signing.ts";
import { studioTelemetryScope } from "../telemetry-scope.ts";
import { resolveProjectPreviewWorkspace } from "../project-workspace.ts";
import { authorizeProjectAccess, refuseNonPlatformOperator, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { projectDataStoreNotConfigured, resolveProjectDataStore, resolveRunDataDb } from "../project-data-store.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { openVaultValue } from "../root-keys.ts";
import { runPlace, secretServes, secretsLeftOutOfRun } from "../secret-scope.ts";
import { changedSinceListed, connectionStepsOf, invalidConnectionSteps, stepsInGraph, storedConnectionsFor } from "../run-connections.ts";
import { stepsForRun } from "../step-connections.ts";
import { recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { findResolvingRetryRunId, getRunRecord, listStepEventsForRun, pruneExpiredTelemetryRuns, queryRunHistory } from "@tangebricks/telemetry";
import type { PruneTelemetryResult, RunHistorySummary, RunRecord, StepEvent } from "@tangebricks/telemetry";
import { handleWorkflowRerunRequest, handleWorkflowRunRequest, isDryRunOutput } from "@tangebricks/runtime";
import type { WorkflowRunResponse } from "@tangebricks/runtime";
import { projectRuntime } from "../project-runtime.ts";
import { executorsNotConfiguredBody, isShortened, runtimeRegistry, shortenedOutput, signedExecutingRequest, studioExecutorsFor } from "../run-support.ts";

export interface RunRoutesOptions {
  readonly catalog: Catalog;
  readonly appOptions: {
    /** Executors a test injects; without them a run uses the defaults of run-support.ts. */
    readonly executors?: Executors;
  };
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
  /** The whole Studio app: a run posts its telemetry to the webhook route, which this router does not hold. */
  readonly app: { fetch(request: Request, env: StudioApiEnv): Response | Promise<Response> };
}

/** A project's workflow runs: start one, the history, prune, and one run with its steps. */
export function createRunRoutes({ catalog, appOptions, dataSchemas, app }: RunRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  const handleExecuteWorkflowRun = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    const workflowId = c.req.param("workflowId") ?? "";

    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    let rawBody: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>;
      }
    } catch {
      rawBody = {};
    }

    const requestedOrgId = typeof rawBody.orgId === "string" ? rawBody.orgId : (c.req.query("orgId") ?? c.req.header("x-org-id"));

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", requestedOrgId);
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    const held = await heldProject(db, project, authz.orgId); // story 14.42: the run keeps to it

    const targetEnv = typeof rawBody.env === "string" && (rawBody.env === "preview" || rawBody.env === "production") ? rawBody.env : "preview";

    // Story 9.2: `mode: "test"` asks for a test run (brick actions are checked and described, never sent); absent or
    // "run" is a real run, unchanged. Only preview can be tested.
    if (rawBody.mode !== undefined && rawBody.mode !== "run" && rawBody.mode !== "test") {
      return c.json({ error: { code: "INVALID_REQUEST", message: 'mode must be "run" or "test"' } }, 400);
    }
    const testMode = rawBody.mode === "test";
    const connectionSteps = connectionStepsOf(rawBody);
    if (!connectionSteps) return invalidConnectionSteps();
    // "test" is reserved for test runs: a real run may not record itself as one.
    if (!testMode && rawBody.triggerType === "test") {
      return c.json({ error: { code: "INVALID_REQUEST", message: 'triggerType "test" is reserved for test runs (mode: "test")' } }, 400);
    }
    if (testMode && targetEnv === "production") {
      return c.json(
        {
          error: {
            code: "REHEARSAL_FORBIDDEN_IN_PRODUCTION",
            message: "A test run targets the preview environment only and is forbidden against production.",
          },
        },
        403,
      );
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const projectState = (await stateRes.json()) as ProjectStatePayload;

    let workflow = (projectState.state?.workflows ?? []).find((wf) => wf.id === workflowId);

    if (rawBody.useDeployedGraph === true) {
      const envRow = await db
        .prepare("SELECT deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = ? AND org_id = ? LIMIT 1")
        .bind(project, targetEnv, authz.orgId)
        .first<{ deployed_state_json: string | null }>();
      let deployedWorkflow: typeof workflow;
      if (envRow?.deployed_state_json) {
        try {
          const parsedDeployed = JSON.parse(envRow.deployed_state_json) as {
            graphs?: Record<string, string>;
          };
          const deployedGraphJson = parsedDeployed.graphs?.[workflowId];
          if (deployedGraphJson) {
            deployedWorkflow = JSON.parse(deployedGraphJson) as typeof workflow;
          }
        } catch {
          // Not readable: refused below, as one that is not there.
        }
      }
      // The caller asked for the deployed workflow: the draft may do something else, so it is never run in its place.
      if (!deployedWorkflow) {
        await held.check();
        return c.json(
          { error: { code: "DEPLOYED_WORKFLOW_NOT_FOUND", message: `Workflow "${workflowId}" is not in what is deployed to ${targetEnv}. Nothing was run.` } },
          409,
        );
      }
      workflow = deployedWorkflow;
    }

    if (!workflow) {
      await held.check();
      return c.json(
        {
          error: {
            code: "WORKFLOW_NOT_FOUND",
            message: `Workflow "${workflowId}" not found in project "${project}"`,
          },
        },
        404,
      );
    }
    const changed = changedSinceListed(rawBody, workflow);
    if (changed) return held.check().then(() => changed);

    // Unseal project secrets for runtime execution while tracking all secret values for telemetry redaction
    const vaultRows = await db
      .prepare("SELECT ref, ciphertext_b64, iv_b64, env_scope FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
      .bind(project)
      .all<{ ref: string; ciphertext_b64: string; iv_b64: string; env_scope: string }>();

    const unsealedByRef = new Map<string, string>();
    const secretValues = new Set<string>();

    for (const row of vaultRows.results ?? []) {
      try {
        const plaintext = await openVaultValue(c.env, row.ciphertext_b64, row.iv_b64);
        if (secretServes(row.env_scope, runPlace(targetEnv), { promoted: true })) unsealedByRef.set(row.ref, plaintext); // story 14.27
        if (plaintext.trim().length >= 3) {
          secretValues.add(plaintext);
        }
      } catch {
        // Ignore unseal failures for unrelated keys
      }
    }

    if (Array.isArray(rawBody.secretValues)) {
      for (const sv of rawBody.secretValues) {
        if (typeof sv === "string" && sv.trim().length >= 3) {
          secretValues.add(sv);
        }
      }
    }

    const stored = await storedConnectionsFor(c.env, held, targetEnv, secretValues); // story 14.29

    // Story 17: brick executors write the app's tables; never into STUDIO_DB. Story 11.25: a test run always writes to the
    // project's own test store (created on the first one), never to the preview sandbox; a real run to the preview's.
    const dataKind = testMode ? "test" : targetEnv;
    const runDataDb = await resolveRunDataDb(c.env, db, held, dataKind, dataSchemas);
    if (!runDataDb) {
      return projectDataStoreNotConfigured(project, dataKind);
    }
    // Story 1.17: the workspace is one of the project's own preview workspaces, checked before anything is signed. For a
    // test run the test store is the project's own too (story 11.25).
    const previewStoreForRun =
      runDataDb.kind === "preview" ? runDataDb.d1 : ((await resolveProjectDataStore(c.env, db, project, authz.orgId, "preview", dataSchemas))?.d1 ?? null);
    const runWorkspace = await resolveProjectPreviewWorkspace({
      studioDb: db,
      projectDataDbs: runDataDb.kind === "test" ? [runDataDb.d1, previewStoreForRun] : [previewStoreForRun],
      project,
      requested: rawBody.workspaceId,
    });
    if (!runWorkspace.ok) return held.check().then(() => runWorkspace.response);
    // Without Studio's root secret nothing can be signed: 503, as the other signing routes answer.
    const signing = await projectSecrets(c.env, project, held);
    if (!signing) return signingSecretNotConfigured();
    const runEnv: Record<string, unknown> = {
      DB: runDataDb.d1,
    };
    if (typeof rawBody.secrets === "object" && rawBody.secrets !== null) {
      for (const [k, v] of Object.entries(rawBody.secrets as Record<string, unknown>)) {
        if (typeof v === "string") {
          runEnv[k] = v;
          if (v.trim().length >= 3) {
            secretValues.add(v);
          }
        }
      }
    }
    for (const [ref, plaintext] of unsealedByRef.entries()) {
      runEnv[ref] = plaintext;
    }
    Object.assign(runEnv, secretsLeftOutOfRun(vaultRows.results ?? [], projectState.state?.secretRefs ?? [], targetEnv));
    for (const binding of projectState.state?.secretRefs ?? []) {
      const val = unsealedByRef.get(binding.ref);
      if (val !== undefined) {
        runEnv[binding.secretName] = val;
      }
    }
    // Story 1.17: the project's own bindings (derived secrets only, never the root), applied last.
    Object.assign(runEnv, stored.bindings, signing.bindings);
    const rules = await runDataRules(db, project, targetEnv);
    runEnv.PX_CAPTURE_STEP_IO_IN_PROD = rules.keepStepData;

    const connections =
      typeof rawBody.connections === "object" && rawBody.connections !== null && !Array.isArray(rawBody.connections)
        ? (rawBody.connections as Record<string, Record<string, unknown>>)
        : undefined;

    const triggerPayload = rawBody.triggerPayload !== undefined ? rawBody.triggerPayload : (rawBody.payload ?? {});

    const runId =
      typeof rawBody.runId === "string" && rawBody.runId.trim().length > 0
        ? rawBody.runId.trim()
        : `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const usePinnedOutputs = targetEnv !== "production" && (rawBody.usePinnedOutputs === true || rawBody.usePinnedData === true);
    const pinnedOutputsMap: Record<string, unknown> = {};
    if (usePinnedOutputs) {
      const storedPins = projectState.pinnedOutputs?.[workflowId] ?? {};
      for (const [pNodeId, pinRec] of Object.entries(storedPins)) {
        const pinned = (pinRec as { output?: unknown }).output;
        // Story 9.2: a dry output pinned before this check is never used as real upstream data.
        if (!isDryRunOutput(pinned)) pinnedOutputsMap[pNodeId] = pinned;
      }
      if (typeof rawBody.pinnedOutputs === "object" && rawBody.pinnedOutputs !== null && !Array.isArray(rawBody.pinnedOutputs)) {
        for (const [pNodeId, pVal] of Object.entries(rawBody.pinnedOutputs as Record<string, unknown>)) {
          if (!isDryRunOutput(pVal)) pinnedOutputsMap[pNodeId] = pVal;
        }
      }
    }

    // Leaving such a pin out would run its step for real, so nothing is run.
    const shortenedPin = workflow.nodes.find((n) => isShortened(pinnedOutputsMap[n.id]))?.id;
    if (shortenedPin !== undefined) return held.check().then(() => shortenedOutput(shortenedPin));

    const runRequestPayload = {
      runId,
      project,
      workflowId,
      revision: projectState.revision,
      triggerType: testMode ? "test" : typeof rawBody.triggerType === "string" ? rawBody.triggerType : "manual",
      triggerPayload,
      workspaceId: runWorkspace.workspaceId,
      ...(usePinnedOutputs ? { usePinnedOutputs: true, pinnedOutputs: pinnedOutputsMap } : {}),
      graph: {
        nodes: stepsForRun(projectState.state, workflow.id, workflow.nodes, catalog),
        edges: (workflow.edges ?? []).map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
          ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
        })),
      },
    };

    // Story 1.17: signed with the project's derived control-plane secret, with a fresh one-time requestId.
    const telemetrySecret = signing.controlPlane;
    const workerReq = await signedExecutingRequest("/__px/runs", runRequestPayload, telemetrySecret);

    const webhookUrl = `http://localhost/api/projects/${encodeURIComponent(project)}/telemetry/webhook`;

    let runtimeExecutors: Executors;
    try {
      runtimeExecutors = studioExecutorsFor(appOptions.executors, c.env);
    } catch (error) {
      return c.json(executorsNotConfiguredBody(error), 503);
    }
    await held.check(); // everything read above was this project's
    const workerRes = await handleWorkflowRunRequest(workerReq, {
      ...projectRuntime(projectState.state, { registry: runtimeRegistry, executors: runtimeExecutors }),
      db: await signing.telemetryDb(),
      telemetryProjectId: project,
      env: runEnv,
      // Story 11.25: stored connections are Studio's (STUDIO_DB), not rows of the project's data store.
      ...stored.options,
      connectionDb: await signing.telemetryDb(),
      connectionSteps,
      ...(connections ? { connections } : {}),
      pxEnv: targetEnv,
      telemetrySecret,
      telemetryWebhookUrl: webhookUrl,
      telemetryWebhookSecret: signing.webhook,
      telemetryWebhookFetcher: async (input, init) => app.fetch(new Request(input, init), c.env),
      secretValues,
      secretFieldNames: rules.keys,
      ...(testMode ? { testMode: true } : {}),
    });

    if (!workerRes) {
      return c.json(
        {
          error: {
            code: "WORKFLOW_RUN_DISPATCH_FAILED",
            message: "Worker run handler did not match /__px/runs",
          },
        },
        500,
      );
    }

    const resultBody = (await workerRes.json()) as WorkflowRunResponse;
    await signing.check();
    if (workerRes.status !== 200) {
      return c.json(resultBody, workerRes.status as 400 | 401 | 403 | 422);
    }

    await recordStudioOnboardingEvent(db, {
      orgId: authz.orgId,
      projectId: project,
      actorId: resolved.caller.author.id,
      step: "first_test_step_run",
      metadata: {
        runId: resultBody.runId,
        workflowId,
        revision: projectState.revision,
        env: targetEnv,
      },
      onlyOncePerProject: true,
    });

    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "workflow.run",
      // The run's own outcome (`status` is always "queued" on this response).
      status: resultBody.runStatus === "failed" ? "failed" : "succeeded",
      details: {
        runId: resultBody.runId,
        workflowId,
        revision: projectState.revision,
        env: targetEnv,
        mode: resultBody.mode,
        ...(connectionSteps.size > 0 ? { connectionSteps: stepsInGraph(connectionSteps, workflow) } : {}),
        ...(resultBody.mode === "test" ? { notSent: resultBody.notSent, notRun: resultBody.notRun, sentForReal: resultBody.sentForReal } : {}),
        ...(resolved.caller.author.client ? { client: resolved.caller.author.client } : {}),
      },
    });

    return c.json(
      {
        ...resultBody,
        env: targetEnv,
        // Story 11.25: which of the project's data stores the run wrote to ("test": its test store, apart from the preview).
        dataStore: runDataDb.kind,
      },
      200,
    );
  };

  router.post("/api/projects/:project/workflows/:workflowId/runs", handleExecuteWorkflowRun);
  router.post("/api/projects/:project/workflows/:workflowId/run", handleExecuteWorkflowRun);

  router.get("/api/projects/:project/runs", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const envParam = c.req.query("env") === "production" ? "production" : "preview";
    const workflowId = c.req.query("workflowId") ?? undefined;
    const status = c.req.query("status") ?? undefined;
    const trigger = c.req.query("trigger") ?? c.req.query("triggerType") ?? undefined;
    const from = c.req.query("from") ?? undefined;
    const to = c.req.query("to") ?? undefined;
    const cursor = c.req.query("cursor") ?? undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined && Number.isFinite(Number(limitRaw)) ? Math.max(1, Math.min(200, Math.floor(Number(limitRaw)))) : 50;

    const page = await queryRunHistory(db, studioTelemetryScope(project, c.req.query("workspaceId")), {
      ...(workflowId ? { workflowId } : {}),
      ...(status ? { status } : {}),
      ...(trigger ? { trigger } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(cursor ? { cursor } : {}),
      limit,
    });

    return c.json(
      {
        project,
        env: envParam,
        runs: page.runs,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      },
      200,
    );
  });

  router.post("/api/projects/:project/runs/prune", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    let rawBody: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>;
      }
    } catch {
      rawBody = {};
    }

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate",
      typeof rawBody.orgId === "string" ? rawBody.orgId : (c.req.query("orgId") ?? c.req.header("x-org-id")),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const retentionDays = rawBody.retentionDays !== undefined ? (rawBody.retentionDays as number | string) : (c.req.query("retentionDays") ?? undefined);
    const nowParam = typeof rawBody.now === "string" || typeof rawBody.now === "number" ? rawBody.now : undefined;

    // Story 16: px_runs has no project or org column, so this prune deletes expired runs of every org. Only a platform
    // operator may run it; a project's own builders and MCP tokens are refused.
    const pruneRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
    if (pruneRefusal) {
      return c.json({ error: pruneRefusal }, 403);
    }

    const pruned: PruneTelemetryResult = await pruneExpiredTelemetryRuns(db, {
      ...(retentionDays !== undefined ? { retentionDays } : {}),
      ...(nowParam !== undefined ? { now: nowParam } : {}),
    });

    return c.json(
      {
        ok: true,
        project,
        ...pruned,
      },
      200,
    );
  });

  router.get("/api/projects/:project/runs/:runId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const runId = c.req.param("runId");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const envParam = c.req.query("env") === "production" ? "production" : "preview";
    // Only this project's run: another project's run id is not found here (404), never read across (story 1.4).
    const projectScope = { projectId: project };
    let run = await getRunRecord(db, runId, projectScope);
    let stepEvents = run ? await listStepEventsForRun(db, runId, projectScope) : [];

    const stub = getBlueprintStub(c.env, project);
    if (!run || stepEvents.length === 0) {
      const doTelRes = await stub.fetch(`http://blueprint-do/telemetry?project=${encodeURIComponent(project)}&runId=${encodeURIComponent(runId)}`, {
        method: "GET",
      });
      if (doTelRes.ok) {
        const doTel = (await doTelRes.json()) as {
          runs?: RunRecord[];
          events?: StepEvent[];
        };
        if (!run) {
          run = (doTel.runs ?? []).find((r) => r.runId === runId) ?? null;
        }
        if (stepEvents.length === 0 && Array.isArray(doTel.events)) {
          stepEvents = doTel.events;
        }
      }
    }

    if (!run) {
      return c.json(
        {
          error: {
            code: "RUN_NOT_FOUND",
            message: `Run "${runId}" not found in project "${project}"`,
          },
        },
        404,
      );
    }

    const currentStateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const currentStatePayload = (await currentStateRes.json()) as ProjectStatePayload;
    const currentRevision = currentStatePayload.revision;

    let historicalStatePayload: ProjectStatePayload = currentStatePayload;
    if (run.revision !== currentRevision) {
      const histRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}&revision=${run.revision}`, { method: "GET" });
      if (histRes.ok) {
        historicalStatePayload = (await histRes.json()) as ProjectStatePayload;
      }
    }

    const historicalWorkflow =
      (historicalStatePayload.state?.workflows ?? []).find((w) => w.id === run!.workflowId) ??
      (currentStatePayload.state?.workflows ?? []).find((w) => w.id === run!.workflowId) ??
      null;

    const failedNodeId = stepEvents.find((ev) => ev.status === "failed")?.nodeId ?? null;

    const resolvedByRunId = run.status === "failed" ? await findResolvingRetryRunId(db, run.runId, projectScope) : null;

    return c.json(
      {
        project,
        env: envParam,
        run: {
          ...run,
          failedNodeId,
          stepCount: new Set(stepEvents.map((e) => e.nodeId)).size,
          resolvedByRunId,
        } satisfies RunHistorySummary,
        stepEvents,
        currentRevision,
        historicalRevision: run.revision,
        isHistoricalRevision: run.revision !== currentRevision,
        historicalState: historicalStatePayload.state,
        historicalWorkflow,
      },
      200,
    );
  });

  return router;
}

/** Reruns a workflow from a step. A router of its own: index.ts mounts it after the pin routes, where it stood. */
export function createRerunRoutes({ catalog, appOptions, dataSchemas, app }: RunRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/runs/:runId/rerun", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const sourceRunId = c.req.param("runId");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    let rawBody: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>;
      }
    } catch {
      rawBody = {};
    }

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate",
      typeof rawBody.orgId === "string" ? rawBody.orgId : (c.req.query("orgId") ?? c.req.header("x-org-id")),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const held = await heldProject(db, project, authz.orgId);

    // The source run must be this project's: another project's run id is 404 RUN_NOT_FOUND and nothing starts.
    const projectScope = { projectId: project };
    let sourceRun = await getRunRecord(db, sourceRunId, projectScope);
    let sourceStepEvents = sourceRun ? await listStepEventsForRun(db, sourceRunId, projectScope) : [];

    const stub = getBlueprintStub(c.env, project);
    if (!sourceRun || sourceStepEvents.length === 0) {
      const doTelRes = await stub.fetch(`http://blueprint-do/telemetry?project=${encodeURIComponent(project)}&runId=${encodeURIComponent(sourceRunId)}`, {
        method: "GET",
      });
      if (doTelRes.ok) {
        const doTel = (await doTelRes.json()) as {
          runs?: RunRecord[];
          events?: StepEvent[];
        };
        if (!sourceRun) {
          sourceRun = (doTel.runs ?? []).find((r) => r.runId === sourceRunId) ?? null;
        }
        if (sourceStepEvents.length === 0 && Array.isArray(doTel.events)) {
          sourceStepEvents = doTel.events;
        }
      }
    }

    if (!sourceRun) {
      await held.check();
      return c.json(
        {
          error: {
            code: "RUN_NOT_FOUND",
            message: `Source run "${sourceRunId}" not found in project "${project}"`,
          },
        },
        404,
      );
    }

    // Story 9.2: a test run's brick steps were never sent, so its outputs are not real data to rerun from. A step test
    // ("rehearsal") is kept for the history and as input for the next step's test: it was never a run of the workflow.
    if (sourceRun.triggerType === "test" || sourceRun.triggerType === "rehearsal") {
      await held.check();
      return c.json(
        {
          error: {
            code: "TEST_RUN_NOT_RERUNNABLE",
            message:
              sourceRun.triggerType === "test"
                ? `Run "${sourceRunId}" was a test run: its brick steps were not sent, so it cannot be rerun from a step. Run the workflow instead.`
                : `Run "${sourceRunId}" was a test of one step, so it cannot be rerun. Run the workflow instead.`,
          },
        },
        409,
      );
    }

    const failedStep = sourceStepEvents.find((ev) => ev.status === "failed");
    const fromNodeId = typeof rawBody.fromNodeId === "string" && rawBody.fromNodeId.trim() ? rawBody.fromNodeId.trim() : (failedStep?.nodeId ?? "");

    if (!fromNodeId) {
      await held.check();
      return c.json(
        {
          error: {
            code: "MISSING_FROM_NODE_ID",
            message: 'Provide { fromNodeId: "<nodeId>" } to specify the starting node for partial re-run.',
          },
        },
        422,
      );
    }

    const useCurrentDraftRev = rawBody.useCurrentDraftRev !== false;
    const currentStateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const currentStatePayload = (await currentStateRes.json()) as ProjectStatePayload;

    let targetStatePayload: ProjectStatePayload = currentStatePayload;
    if (!useCurrentDraftRev && sourceRun.revision !== currentStatePayload.revision) {
      const histRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}&revision=${sourceRun.revision}`, { method: "GET" });
      if (histRes.ok) {
        targetStatePayload = (await histRes.json()) as ProjectStatePayload;
      }
    }

    const workflow =
      (targetStatePayload.state?.workflows ?? []).find((w) => w.id === sourceRun!.workflowId) ??
      (currentStatePayload.state?.workflows ?? []).find((w) => w.id === sourceRun!.workflowId);

    if (!workflow) {
      await held.check();
      return c.json(
        {
          error: {
            code: "WORKFLOW_NOT_FOUND",
            message: `Workflow "${sourceRun.workflowId}" not found in project "${project}"`,
          },
        },
        404,
      );
    }
    const changed = changedSinceListed(rawBody, workflow);
    if (changed) return held.check().then(() => changed);

    const targetEnv = typeof rawBody.env === "string" && (rawBody.env === "preview" || rawBody.env === "production") ? rawBody.env : "preview";
    const vaultRows = await db
      .prepare("SELECT ref, ciphertext_b64, iv_b64, env_scope FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
      .bind(project)
      .all<{ ref: string; ciphertext_b64: string; iv_b64: string; env_scope: string }>();

    const unsealedByRef = new Map<string, string>();
    const secretValues = new Set<string>();

    for (const row of vaultRows.results ?? []) {
      try {
        const plaintext = await openVaultValue(c.env, row.ciphertext_b64, row.iv_b64);
        if (secretServes(row.env_scope, runPlace(targetEnv), { promoted: true })) unsealedByRef.set(row.ref, plaintext); // story 14.27
        if (plaintext.trim().length >= 3) {
          secretValues.add(plaintext);
        }
      } catch {
        // Ignore unseal failures
      }
    }

    const connectionSteps = connectionStepsOf(rawBody);
    if (!connectionSteps) return invalidConnectionSteps();
    const stored = await storedConnectionsFor(c.env, held, targetEnv, secretValues);
    // Story 17: brick executors write the app's tables; never into STUDIO_DB.
    const rerunDataDb = await resolveRunDataDb(c.env, db, held, targetEnv, dataSchemas);
    if (!rerunDataDb) {
      return projectDataStoreNotConfigured(project, targetEnv);
    }
    const runEnv: Record<string, unknown> = {
      DB: rerunDataDb.d1,
    };
    for (const [ref, plaintext] of unsealedByRef.entries()) {
      runEnv[ref] = plaintext;
    }
    Object.assign(runEnv, secretsLeftOutOfRun(vaultRows.results ?? [], targetStatePayload.state?.secretRefs ?? [], targetEnv));
    for (const binding of targetStatePayload.state?.secretRefs ?? []) {
      const val = unsealedByRef.get(binding.ref);
      if (val !== undefined) {
        runEnv[binding.secretName] = val;
      }
    }
    // Without Studio's root secret nothing can be signed: 503, as the other signing routes answer.
    const signing = await projectSecrets(c.env, project, held);
    if (!signing) return signingSecretNotConfigured();
    // Story 1.17: the project's own bindings (derived secrets only, never the root), applied last.
    Object.assign(runEnv, stored.bindings, signing.bindings);
    const rules = await runDataRules(db, project, targetEnv);
    runEnv.PX_CAPTURE_STEP_IO_IN_PROD = rules.keepStepData;

    const newRunId =
      typeof rawBody.runId === "string" && rawBody.runId.trim().length > 0
        ? rawBody.runId.trim()
        : `run_retry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const rerunPayload = {
      runId: newRunId,
      project,
      workflowId: sourceRun.workflowId,
      revision: targetStatePayload.revision,
      triggerType: sourceRun.triggerType ?? "manual",
      ...(rawBody.triggerPayload !== undefined ? { triggerPayload: rawBody.triggerPayload } : {}),
      workspaceId: sourceRun.workspaceId ?? STUDIO_PREVIEW_WORKSPACE,
      sourceRunId,
      fromNodeId,
      seededStepEvents: sourceStepEvents.map((ev) => ({
        ...ev,
        workspaceId: ev.workspaceId || sourceRun!.workspaceId,
      })),
      graph: {
        nodes: stepsForRun(targetStatePayload.state, workflow.id, workflow.nodes, catalog),
        edges: (workflow.edges ?? []).map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
          ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
        })),
      },
    };

    // Story 1.17: signed with the project's derived control-plane secret, with a fresh one-time requestId. The rerun
    // keeps the stored run's workspace.
    const telemetrySecret = signing.controlPlane;
    const workerReq = await signedExecutingRequest("/__px/runs/rerun", rerunPayload, telemetrySecret);

    const webhookUrl = `http://localhost/api/projects/${encodeURIComponent(project)}/telemetry/webhook`;

    let runtimeExecutors: Executors;
    try {
      runtimeExecutors = studioExecutorsFor(appOptions.executors, c.env);
    } catch (error) {
      return c.json(executorsNotConfiguredBody(error), 503);
    }
    await held.check(); // everything read above was this project's
    const workerRes = await handleWorkflowRerunRequest(workerReq, {
      ...projectRuntime(targetStatePayload.state, { registry: runtimeRegistry, executors: runtimeExecutors }),
      db: await signing.telemetryDb(),
      telemetryProjectId: project,
      env: runEnv,
      ...stored.options,
      connectionDb: await signing.telemetryDb(),
      connectionSteps,
      pxEnv: targetEnv,
      telemetrySecret,
      telemetryWebhookUrl: webhookUrl,
      telemetryWebhookSecret: signing.webhook,
      telemetryWebhookFetcher: async (input, init) => app.fetch(new Request(input, init), c.env),
      secretValues,
      secretFieldNames: rules.keys,
    });

    if (!workerRes) {
      return c.json(
        {
          error: {
            code: "WORKFLOW_RERUN_DISPATCH_FAILED",
            message: "Worker rerun handler did not match /__px/runs/rerun",
          },
        },
        500,
      );
    }

    const resultBody = (await workerRes.json()) as Record<string, unknown>;
    await signing.check();
    if (workerRes.status !== 200) {
      return c.json(resultBody, workerRes.status as 400 | 401 | 404 | 422);
    }
    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "workflow.run",
      status: resultBody.runStatus === "failed" ? "failed" : "succeeded",
      details: {
        runId: newRunId,
        workflowId: sourceRun.workflowId,
        sourceRunId,
        fromNodeId,
        env: targetEnv,
        revision: targetStatePayload.revision,
        mode: "run",
        connectionSteps: stepsInGraph(connectionSteps, workflow),
        ...(resolved.caller.author.client ? { client: resolved.caller.author.client } : {}),
      },
    });

    return c.json(
      {
        ...resultBody,
        sourceRunId,
        fromNodeId,
        env: targetEnv,
      },
      200,
    );
  });

  return router;
}
