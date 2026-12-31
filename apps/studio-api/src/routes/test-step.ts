// Issue #218: testing one step of a workflow and its pinned outputs, moved from index.ts.
import { Hono } from "hono";
import type { Executors } from "@tangebricks/sdk";
import type { Catalog } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { heldProject, projectSecrets, signingSecretNotConfigured } from "../project-signing.ts";
import { resolveProjectPreviewWorkspace } from "../project-workspace.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { projectDataStoreNotConfigured, resolveProjectDataStore, resolveRunDataDb } from "../project-data-store.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import type { PinnedNodeOutput, ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { openVaultValue } from "../root-keys.ts";
import { runPlace, secretServes, secretsLeftOutOfRun } from "../secret-scope.ts";
import { secretInFieldName, storedConnectionsFor } from "../run-connections.ts";
import { stepsForRun } from "../step-connections.ts";
import { recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { hideKeys, runDataRules, storeRunData } from "../run-data-rules.ts";
import { ensureTelemetryTables, isTelemetryPreviewTruncated, listRunRecords, listStepEventsForRun, redactTelemetryPayload } from "@tangebricks/telemetry";
import { handleStepRehearsalRequest, isDryRunOutput, normalizeNodePortOutput, stepsReadBy } from "@tangebricks/runtime";
import type { StepRehearsalResult } from "@tangebricks/runtime";
import { projectRuntime } from "../project-runtime.ts";
import { executorsNotConfiguredBody, isShortened, runtimeRegistry, shortenedOutput, signedExecutingRequest, studioExecutorsFor } from "../run-support.ts";

export interface TestStepRoutesOptions {
  readonly catalog: Catalog;
  readonly appOptions: {
    /** Executors a test injects; without them a run uses the defaults of run-support.ts. */
    readonly executors?: Executors;
  };
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

/** Runs one step of a workflow as a test, against the project's test store. */
export function createTestStepRoutes({ catalog, appOptions, dataSchemas }: TestStepRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/workflows/:workflowId/nodes/:nodeId/test-step", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    const workflowId = c.req.param("workflowId") ?? "";
    const nodeId = c.req.param("nodeId");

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

    const targetEnv = typeof rawBody.env === "string" ? rawBody.env : (c.req.query("env") ?? c.req.header("x-px-env") ?? "preview");

    if (targetEnv === "production") {
      return c.json(
        {
          error: {
            code: "REHEARSAL_FORBIDDEN_IN_PRODUCTION",
            message: "Test step rehearsal targets the preview environment only and is forbidden against production.",
          },
        },
        403,
      );
    }

    const requestedOrgId = typeof rawBody.orgId === "string" ? rawBody.orgId : (c.req.query("orgId") ?? c.req.header("x-org-id"));

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", requestedOrgId);
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    const held = await heldProject(db, project, authz.orgId); // story 14.42: the step keeps to it

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const projectState = (await stateRes.json()) as ProjectStatePayload;

    const workflow = (projectState.state?.workflows ?? []).find((wf) => wf.id === workflowId);
    const bpNode = (workflow?.nodes ?? []).find((n) => n.id === nodeId);

    const nodeType = typeof rawBody.nodeType === "string" && rawBody.nodeType.length > 0 ? rawBody.nodeType : bpNode?.type;

    if (!nodeType) {
      await held.check();
      return c.json(
        {
          error: {
            code: "NODE_NOT_FOUND",
            message: `Node "${nodeId}" not found in workflow "${workflowId}"`,
          },
        },
        404,
      );
    }

    const mergedConfig: Record<string, unknown> = {
      ...bpNode?.data,
      ...(typeof rawBody.config === "object" && rawBody.config !== null && !Array.isArray(rawBody.config) ? (rawBody.config as Record<string, unknown>) : {}),
    };

    // Load and unseal project secrets for preview execution while tracking them for strict redaction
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

    // Story 17: brick executors write the app's tables; never into STUDIO_DB. Story 11.25: Test Step is always a test,
    // so it writes to the project's test store, never to the preview sandbox.
    const rehearseDataDb = await resolveRunDataDb(c.env, db, held, "test", dataSchemas);
    if (!rehearseDataDb) {
      return projectDataStoreNotConfigured(project, "test");
    }
    // Story 1.17: the workspace is one of the project's own preview workspaces, checked before anything is signed.
    const rehearsalWorkspace = await resolveProjectPreviewWorkspace({
      studioDb: db,
      projectDataDbs: [rehearseDataDb.d1, (await resolveProjectDataStore(c.env, db, project, authz.orgId, "preview", dataSchemas))?.d1 ?? null],
      project,
      requested: rawBody.workspaceId,
    });
    if (!rehearsalWorkspace.ok) return held.check().then(() => rehearsalWorkspace.response);
    // Without Studio's root secret nothing can be signed: 503, as the other signing routes answer.
    const signing = await projectSecrets(c.env, project, held);
    if (!signing) return signingSecretNotConfigured();
    const rehearsalEnv: Record<string, unknown> = {
      DB: rehearseDataDb.d1,
    };
    if (typeof rawBody.secrets === "object" && rawBody.secrets !== null) {
      for (const [k, v] of Object.entries(rawBody.secrets as Record<string, unknown>)) {
        if (typeof v === "string") {
          rehearsalEnv[k] = v;
          if (v.trim().length >= 3) {
            secretValues.add(v);
          }
        }
      }
    }
    for (const [ref, plaintext] of unsealedByRef.entries()) {
      rehearsalEnv[ref] = plaintext;
    }
    Object.assign(rehearsalEnv, secretsLeftOutOfRun(vaultRows.results ?? [], projectState.state?.secretRefs ?? [], targetEnv));
    for (const binding of projectState.state?.secretRefs ?? []) {
      const val = unsealedByRef.get(binding.ref);
      if (val !== undefined) {
        rehearsalEnv[binding.secretName] = val;
      }
    }
    // Story 1.17: the project's own bindings, as its deployed worker holds them (derived secrets only, never the root),
    // applied last so nothing the client sends replaces them.
    Object.assign(rehearsalEnv, stored.bindings, signing.bindings);

    const connections =
      typeof rawBody.connections === "object" && rawBody.connections !== null && !Array.isArray(rawBody.connections)
        ? (rawBody.connections as Record<string, Record<string, unknown>>)
        : undefined;

    const workflowPins: Record<string, PinnedNodeOutput> = projectState.pinnedOutputs?.[workflowId] ?? {};

    // Determine default input from pinned upstream output first, falling back to upstream node's last recorded output
    let effectiveInput: unknown = rawBody.input;
    if (effectiveInput === undefined && workflow) {
      const incomingEdge = (workflow.edges ?? []).find((e) => e.target === nodeId);
      if (incomingEdge) {
        const pinnedUpstream = workflowPins[incomingEdge.source];
        if (pinnedUpstream !== undefined && !isDryRunOutput(pinnedUpstream.output)) {
          if (isShortened(pinnedUpstream.output)) return held.check().then(() => shortenedOutput(incomingEdge.source));
          effectiveInput = pinnedUpstream.output;
        } else {
          await ensureTelemetryTables(db);
          const lastUpstreamRow = await db
            .prepare(
              "SELECT output_preview FROM px_step_events WHERE project_id = ? AND workflow_id = ? AND node_id = ? AND status = 'succeeded' ORDER BY seq DESC LIMIT 1",
            )
            .bind(project, workflowId, incomingEdge.source)
            .first<{ output_preview: string }>();
          if (isTelemetryPreviewTruncated(lastUpstreamRow?.output_preview ?? "").truncated) {
            await held.check();
            return shortenedOutput(incomingEdge.source);
          }
          if (lastUpstreamRow?.output_preview) {
            try {
              const recorded: unknown = JSON.parse(lastUpstreamRow.output_preview);
              // Story 9.2: a dry output (not sent) is never used as real upstream data.
              effectiveInput = isDryRunOutput(recorded) ? undefined : recorded;
            } catch {
              effectiveInput = {};
            }
          }
        }
      }
    }

    const mergedUpstreamSteps: Record<string, Record<string, unknown>> = {};
    for (const [pinnedNodeId, pinRec] of Object.entries(workflowPins)) {
      if (isDryRunOutput(pinRec.output)) continue;
      mergedUpstreamSteps[pinnedNodeId] = normalizeNodePortOutput(pinRec.output);
    }
    if (typeof rawBody.upstreamSteps === "object" && rawBody.upstreamSteps !== null && !Array.isArray(rawBody.upstreamSteps)) {
      for (const [stepId, stepVal] of Object.entries(rawBody.upstreamSteps as Record<string, unknown>)) {
        // Story 9.7: a dry value a client sends (not sent) is never real upstream data either.
        if (isDryRunOutput(stepVal)) continue;
        mergedUpstreamSteps[stepId] = normalizeNodePortOutput(stepVal);
      }
    }

    if (isShortened(effectiveInput)) {
      await held.check();
      return c.json(
        { error: { code: "INVALID_REQUEST", message: "The input is only the beginning of a large output. Nothing was run. Send the whole input." } },
        400,
      );
    }
    const reads = stepsReadBy(mergedConfig);
    const readShortened = Object.keys(mergedUpstreamSteps).find((id) => reads.has(id) && isShortened(mergedUpstreamSteps[id]));
    if (readShortened) return held.check().then(() => shortenedOutput(readShortened));

    const rehearsalPayload = {
      workflowId,
      revision: projectState.revision,
      nodeId,
      nodeType,
      config: stepsForRun(projectState.state, workflowId, [{ id: nodeId, type: nodeType, data: mergedConfig }], catalog)[0]!.data, // story 14.33
      input: effectiveInput ?? {},
      workspaceId: rehearsalWorkspace.workspaceId,
      ...(Object.keys(mergedUpstreamSteps).length > 0 ? { upstreamSteps: mergedUpstreamSteps } : {}),
    };

    // Story 1.17: signed with the project's derived control-plane secret over method, path, time and body, with a
    // fresh one-time requestId.
    const telemetrySecret = signing.controlPlane;
    const previewReq = await signedExecutingRequest("/__px/rehearse", rehearsalPayload, telemetrySecret);

    let runtimeExecutors: Executors;
    try {
      runtimeExecutors = studioExecutorsFor(appOptions.executors, c.env);
    } catch (error) {
      return c.json(executorsNotConfiguredBody(error), 503);
    }
    const rules = await runDataRules(db, project, targetEnv);
    await held.check(); // everything read above was this project's
    const previewRes = await handleStepRehearsalRequest(previewReq, {
      ...projectRuntime(projectState.state, { registry: runtimeRegistry, executors: runtimeExecutors }),
      db: await signing.telemetryDb(),
      telemetryProjectId: project,
      env: rehearsalEnv,
      // Story 11.25: stored connections are Studio's (STUDIO_DB), not rows of the project's data store.
      ...stored.options,
      connectionDb: await signing.telemetryDb(),
      ...(connections ? { connections } : {}),
      pxEnv: targetEnv,
      telemetrySecret,
      secretValues,
      secretFieldNames: rules.keys,
      // Story 9.2: Test Step is always a test, so a brick action with no executor is checked and described
      // (`mode: "dry"`, `sent: false`) instead of failing NOT_CONFIGURED. Nothing is sent.
      dryBrickActions: true,
    });

    if (!previewRes) {
      return c.json(
        {
          error: {
            code: "REHEARSAL_DISPATCH_FAILED",
            message: "Preview rehearsal handler did not match /__px/rehearse",
          },
        },
        500,
      );
    }

    const resultBody = (await previewRes.json()) as StepRehearsalResult;
    await signing.check();
    if (previewRes.status !== 200) {
      return c.json(resultBody, previewRes.status as 400 | 401 | 403 | 422);
    }

    // Broadcast rehearsal telemetry event to BlueprintDO so connected Studio sessions also see the rehearsal event
    const projectScope = { projectId: project };
    const stepEvents = await listStepEventsForRun(await held.telemetryDb(), resultBody.runId, projectScope);
    const runRecord = (await listRunRecords(await held.telemetryDb(), projectScope, { workflowId, limit: 5 })).find((r) => r.runId === resultBody.runId);
    // Again through the settings: they also hide a key inside a text, which the test itself does not.
    const report = await storeRunData(await held.telemetryDb(), project, rules, { runs: runRecord ? [runRecord] : [], events: stepEvents });
    await stub.fetch(`http://blueprint-do/telemetry?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project,
        orgId: authz.orgId,
        uniqueId: held.uniqueId,
        envName: targetEnv,
        ...(report.run ? { run: report.run } : {}),
        events: report.events,
      }),
    });
    await held.check();

    await recordStudioOnboardingEvent(db, {
      orgId: authz.orgId,
      projectId: project,
      actorId: resolved.caller.author.id,
      step: "first_test_step_run",
      metadata: {
        runId: resultBody.runId,
        workflowId,
        nodeId,
        status: resultBody.status,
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
      status: String(resultBody.status) === "failed" ? "failed" : "succeeded",
      details: {
        runId: resultBody.runId,
        workflowId,
        nodeId,
        rehearsal: true,
        mode: resultBody.mode,
        ...(resultBody.mode === "dry" ? { sent: false } : {}),
        ...(resolved.caller.author.client ? { client: resolved.caller.author.client } : {}),
      },
    });

    return c.json(resultBody, 200);
  });

  return router;
}

/** A workflow's pinned step outputs. A router of its own: index.ts mounts it after the run routes, where these stood. */
export function createPinRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/workflows/:workflowId/pins", async (c) => {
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stub = getBlueprintStub(c.env, project);
    const pinsRes = await stub.fetch(`http://blueprint-do/pins?project=${encodeURIComponent(project)}&workflowId=${encodeURIComponent(workflowId)}`, {
      method: "GET",
    });
    const body = (await pinsRes.json()) as {
      project: string;
      workflowId: string;
      pinnedOutputs: Record<string, PinnedNodeOutput>;
    };
    return c.json(body, 200);
  });

  router.put("/api/projects/:project/workflows/:workflowId/nodes/:nodeId/pin", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    const workflowId = c.req.param("workflowId") ?? "";
    const nodeId = c.req.param("nodeId");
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

    const parsed: unknown = await c.req.json().catch(() => undefined);
    const readable = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    const rawBody = readable ? (parsed as Record<string, unknown>) : {};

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

    const held = await heldProject(db, project, authz.orgId); // story 14.42: the pin is this project's

    // A pin replaces the one before it, so a request that names no output changes nothing.
    if (!readable) {
      return c.json({ error: { code: "INVALID_JSON", message: "The request is not a JSON object. The pin was not changed." } }, 400);
    }
    const rawOutput = rawBody.output;
    if (rawOutput === undefined) {
      return c.json({ error: { code: "INVALID_REQUEST", message: "The request names no output to pin. The pin was not changed." } }, 400);
    }
    if (isShortened(rawOutput)) {
      return c.json(
        { error: { code: "SHORTENED_OUTPUT_NOT_PINNABLE", message: "This output was shortened when it was recorded, so it can't be pinned as real data." } },
        422,
      );
    }

    // Unseal project secrets so pinned payloads are strictly redacted before storage (AC 1)
    const vaultRows = await db
      .prepare("SELECT ref, ciphertext_b64, iv_b64 FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
      .bind(project)
      .all<{ ref: string; ciphertext_b64: string; iv_b64: string }>();

    const secretValues = new Set<string>();
    for (const row of vaultRows.results ?? []) {
      try {
        const plaintext = await openVaultValue(c.env, row.ciphertext_b64, row.iv_b64);
        if (plaintext.trim().length >= 3) {
          secretValues.add(plaintext);
        }
      } catch {
        // Ignore unseal failures
      }
    }
    if (Array.isArray(rawBody.secretValues)) {
      for (const sv of rawBody.secretValues) {
        if (typeof sv === "string" && sv.trim().length >= 3) {
          secretValues.add(sv);
        }
      }
    }

    // The stored connections' values too, in the forms a run redacts.
    await storedConnectionsFor(c.env, held, "preview", secretValues);

    // Story 9.2: a dry output (a brick step tested without sending) is not real data, so it cannot be pinned.
    if (isDryRunOutput(rawOutput)) {
      return c.json(
        {
          error: {
            code: "DRY_OUTPUT_NOT_PINNABLE",
            message: "This output comes from a test that did not send anything, so it cannot be pinned as real data.",
          },
        },
        422,
      );
    }
    const pinRules = await runDataRules(db, project, undefined); // the keys of every environment
    const redactedOutput = redactTelemetryPayload(hideKeys(rawOutput, pinRules.keys), {
      secretValues,
    });
    // Redaction hides values, not field names, so a pin with a secret as a field's name is not stored.
    if (secretInFieldName(redactedOutput, secretValues)) {
      await held.check();
      return c.json(
        {
          error: {
            code: "SECRET_NOT_PINNABLE",
            message: "This output has a secret value as the name of a field, so it can't be pinned. The pin was not changed.",
          },
        },
        422,
      );
    }

    const stub = getBlueprintStub(c.env, project);
    const putRes = await stub.fetch(`http://blueprint-do/pins?project=${encodeURIComponent(project)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project,
        orgId: authz.orgId,
        uniqueId: held.uniqueId,
        workflowId,
        nodeId,
        output: redactedOutput,
        sourceRunId: typeof rawBody.sourceRunId === "string" ? redactTelemetryPayload(rawBody.sourceRunId, { secretValues }) : null,
      }),
    });
    const putBody = (await putRes.json()) as Record<string, unknown>;
    return c.json(putBody, putRes.status as 200 | 403 | 404);
  });

  router.delete("/api/projects/:project/workflows/:workflowId/nodes/:nodeId/pin", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    const workflowId = c.req.param("workflowId") ?? "";
    const nodeId = c.req.param("nodeId");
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const { uniqueId } = await heldProject(db, project, authz.orgId);
    const stub = getBlueprintStub(c.env, project);
    const delRes = await stub.fetch(
      `http://blueprint-do/pins?project=${encodeURIComponent(project)}&workflowId=${encodeURIComponent(workflowId)}&nodeId=${encodeURIComponent(nodeId)}&orgId=${encodeURIComponent(authz.orgId)}&uniqueId=${encodeURIComponent(uniqueId)}`,
      { method: "DELETE" },
    );
    const delBody = (await delRes.json()) as Record<string, unknown>;
    return c.json(delBody, delRes.status as 200 | 403 | 404);
  });

  return router;
}
