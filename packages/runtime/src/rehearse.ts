import { z } from "zod";
import { validateGraph } from "@tangebricks/sdk";
import type { ConnectionLookupSelector, ConnectionUse, D1Like, ExecutionContext, Executors, Registry } from "@tangebricks/sdk";
import {
  StepEventSchema,
  collectSecretKeyedValues,
  ensureTelemetryTables,
  getRunRecord,
  insertStepEvent,
  isTelemetryPreviewTruncated,
  listStepEventsForRun,
  redactTelemetryPayload,
  redactTelemetryString,
  truncateTelemetryPreview,
  admitExecutingControlRequest,
  claimRunId,
  upsertRunRecord,
} from "@tangebricks/telemetry";
import type { RunRecord, StepEvent } from "@tangebricks/telemetry";
import { envConnection, handedInConnection, leftOutNote, resolveCaseAConnection } from "./connections.ts";
import type { OAuthClientLookup } from "./connections.ts";
import { noteConnectionExpressions } from "./integration/connection-name.ts";
import { DryRunInputError, NOT_RUN_REASON, createDryRunTracker, dryBrickActionExecutor, isDryRunOutput, withDryBrickActions } from "./dry-run.ts";
import type { DryRunTracker } from "./dry-run.ts";
import { isNotConfiguredExecutor } from "./not-configured-executor.ts";
import { resolveStepExpressions } from "./expressions.ts";
import { collectConnectionSecretValues, collectConnectionsMapSecrets, getRegisteredTokenUrlsByApp } from "./integration-executor.ts";
import { hiddenOutputRead, triggerDataForRerun, triggerDataReplacedIn } from "./rerun-trigger.ts";
import { GraphInvalidError, RunRefusedError, RuntimeGraphWorkflow, computeStrictUpstreamAncestors, isTenantWorkspaceId } from "./run.ts";
import type { TelemetryRunOptions } from "./run.ts";

export const StepRehearsalRequestSchema = z.object({
  /** Story 1.17: the one-time id of the signed request (a UUID); checked and recorded before anything runs. */
  requestId: z.string().optional(),
  workflowId: z.string().min(1).default("wf_default"),
  revision: z.number().int().min(0).default(0),
  nodeId: z.string().min(1),
  nodeType: z.string().min(1),
  config: z.record(z.string(), z.unknown()).default({}),
  input: z.unknown().default({}),
  /** The workspace the signer verified for this request. Required: there is no default workspace. */
  workspaceId: z.string().min(1).max(200),
  upstreamSteps: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});
export type StepRehearsalInput = z.input<typeof StepRehearsalRequestSchema>;
export type StepRehearsalRequest = z.infer<typeof StepRehearsalRequestSchema>;

export interface StructuredRehearsalError {
  message: string;
  whatHappened: string;
  why: string;
  whatToDo: string;
  field?: string | null;
  stack?: string | null;
}

export interface StepRehearsalResult {
  ok: boolean;
  runId: string;
  workflowId: string;
  revision: number;
  nodeId: string;
  nodeType: string;
  status: "succeeded" | "failed";
  /**
   * Story 9.2: "dry" when the step is a brick action that was tested without running (its output's `out` is the
   * DryRunStepOutput: what it would do, `sent: false`); "run" when the step's executor really ran.
   */
  mode: "run" | "dry";
  /** Present, and always false, when `mode` is "dry": nothing was sent. */
  sent?: false;
  durationMs: number;
  inputPreview: string;
  outputPreview: string;
  output: Record<string, unknown>;
  error?: StructuredRehearsalError;
}

export interface RehearseStepOptions {
  registry: Registry;
  executors: Executors;
  db?: D1Like;
  env?: Readonly<Record<string, unknown>>;
  connections?: Readonly<Record<string, Record<string, unknown>>>;
  pxEnv?: string;
  runId?: string;
  secretValues?: Iterable<string>;
  secretFieldNames?: Iterable<string>;
  /** Optional custom fetcher for network operations. */
  fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Optional custom fetcher for OAuth token refresh operations. */
  oauthFetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * Studio only (story 1.4): the authorised project the run's telemetry rows are stamped with, since Studio's one
   * STUDIO_DB holds every project's telemetry. A deployed Worker never sets it. Never read from the request body.
   */
  telemetryProjectId?: string;
  /** Wall clock in epoch milliseconds, for checking signed timestamps on the executing routes (default Date.now). */
  clock?: () => number;
  /**
   * Story 9.2, set by the host only (Studio's Test Step), never from a request body: a brick action wired to the
   * NOT_CONFIGURED executor is tested without running. It checks its inputs and returns what it would do, `sent: false`.
   */
  dryBrickActions?: boolean;
  /**
   * Story 11.25, set by the host only: where stored (Case A) connections are read, when that is not the run's app
   * database `env.DB` (Studio keeps them in its own database, apart from the project's data stores). Default: `env.DB`.
   */
  connectionDb?: D1Like;
  /** Story 14.27: the host's connection table serves several environments (see ResolveCaseAConnectionOptions). Set by the host only. */
  separateProduction?: boolean;
  /** Every saved key has the address it is for (Studio): one without is not used (story 14.48). */
  savedAddresses?: boolean;
  /** Studio: the OAuth clients a sign-in is renewed with (ResolveCaseAConnectionOptions). */
  oauthClients?: OAuthClientLookup;
}

/** The project a rehearsal's connection lookups are confined to, when known (story 1.17). */
function projectIdForConnections(options: RehearseStepOptions): string | undefined {
  const bound = options.env?.PX_PROJECT_ID;
  if (typeof bound === "string" && bound.trim()) return bound.trim();
  return options.telemetryProjectId?.trim() || undefined;
}

/** Where an executing route records its one-time request ids: the route's own database. */
function requestLedgerDb(options: { db?: D1Like; env?: Readonly<Record<string, unknown>> }): D1Like | undefined {
  return options.db ?? (isD1Like(options.env?.DB) ? (options.env!.DB as D1Like) : undefined);
}

function isD1Like(candidate: unknown): candidate is D1Like {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as D1Like).prepare === "function" &&
    typeof (candidate as D1Like).batch === "function"
  );
}

function generateRehearsalRunId(): string {
  const uuid =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `rehearsal:${uuid}`;
}

/** How a run refuses a stored connection to a step the host did not allow one (RunGraphOptions.connectionSteps). */
const CONNECTION_NOT_CONFIRMED = "CONNECTION_NOT_CONFIRMED";
const CONNECTION_MISSING = "INTEGRATION_CONNECTION_MISSING";

function buildStructuredRehearsalError(nodeId: string, nodeType: string, redactedMessage: string, redactedStack: string): StructuredRehearsalError {
  const whatHappened = `Step "${nodeId}" (${nodeType}) failed during rehearsal.`;
  const why = redactedMessage;
  let whatToDo = "Inspect the node configuration in the Params tab and verify the JSON test input structure before retrying.";
  let field: string | null = null;

  if (redactedMessage.includes(CONNECTION_MISSING)) {
    field = "connectionRef";
    whatToDo = "Add the connection in Connections under the name the step uses, or choose another one in the step's settings, then test again.";
  } else if (/secret\s+"([^"]+)"/i.test(redactedMessage)) {
    const match = redactedMessage.match(/secret\s+"([^"]+)"/i);
    field = match?.[1] ?? null;
    whatToDo = "Bind or configure the required secret in the Connections & Secrets drawer, then re-run Test Step.";
  } else if (/insufficient balance/i.test(redactedMessage)) {
    field = "amount";
    whatToDo = 'Increase the input "balance" value or lower the configured "amount" setting in the Params tab.';
  } else if (/division by zero/i.test(redactedMessage)) {
    field = "b";
    whatToDo = 'Provide a non-zero divisor ("b") in the Params tab or test input payload.';
  } else if (/invalid ISO timestamp/i.test(redactedMessage)) {
    field = "iso";
    whatToDo = 'Provide a valid ISO-8601 timestamp string (e.g. "2026-10-01T00:00:00.000Z") in the "iso" field.';
  } else if (redactedMessage.includes(CONNECTION_NOT_CONFIRMED)) {
    whatToDo = "Load the workflow again and run it from its page, which lists the steps that use a saved connection first. Or test this step on its own.";
  } else if (/no executor registered/i.test(redactedMessage)) {
    whatToDo = "Verify that the node type belongs to an enabled catalog brick or core node pack.";
  }

  return {
    message: redactedMessage,
    whatHappened,
    why,
    whatToDo,
    field,
    stack: redactedStack,
  };
}

/** Story 9.2: a dry step whose inputs do not validate: what happened, why and what to do, redacted like any error. */
function buildDryRunInputError(err: DryRunInputError, redactOpts: { secretValues: Set<string>; secretFieldNames: Set<string> }): StructuredRehearsalError {
  return {
    message: redactTelemetryString(err.message, redactOpts),
    whatHappened: `Step "${err.nodeId}" (${err.nodeType}) was tested without sending, and its inputs are not valid. Nothing was sent.`,
    why: redactTelemetryString(err.why, redactOpts),
    whatToDo: redactTelemetryString(err.whatToDo, redactOpts),
    field: err.field,
    stack: null,
  };
}

function normalizeRehearsalInputs(rawInput: unknown, declaredInputPortIds: ReadonlySet<string>): { inputs: Record<string, unknown>; payload: unknown } {
  if (declaredInputPortIds.size === 0) {
    // Trigger node: receives rawInput as payload
    const unwrapped =
      typeof rawInput === "object" &&
      rawInput !== null &&
      !Array.isArray(rawInput) &&
      Object.hasOwn(rawInput, "in") &&
      Object.keys(rawInput as Record<string, unknown>).length === 1
        ? (rawInput as Record<string, unknown>).in
        : rawInput;
    return { inputs: {}, payload: unwrapped };
  }

  if (typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    const keys = Object.keys(rec);
    // If caller explicitly passed port-keyed object like { in: ... } or { a: ..., b: ... }
    if (keys.length > 0 && keys.every((k) => declaredInputPortIds.has(k))) {
      return {
        inputs: rec,
        payload: rec.in ?? rawInput,
      };
    }
    // If upstream output shape `{ out: ... }` was passed directly, unwrap `.out` into `in`
    if (keys.length === 1 && keys[0] === "out" && declaredInputPortIds.has("in") && !declaredInputPortIds.has("out")) {
      return {
        inputs: { in: rec.out },
        payload: rec.out,
      };
    }
  }

  return {
    inputs: { in: rawInput },
    payload: rawInput,
  };
}

export async function rehearseStep(rawRequest: StepRehearsalInput, options: RehearseStepOptions): Promise<StepRehearsalResult> {
  const pxEnv = options.pxEnv ?? (typeof options.env?.PX_ENV === "string" ? options.env.PX_ENV : "preview");
  if (pxEnv === "production") {
    throw new Error("REHEARSAL_FORBIDDEN_IN_PRODUCTION: Test Step rehearsal is restricted to preview deployments.");
  }

  const request = StepRehearsalRequestSchema.parse(rawRequest);
  if (!isTenantWorkspaceId(request.workspaceId)) {
    throw new RunRefusedError("NO_WORKSPACE", "the rehearsal names no usable workspace, so nothing was run");
  }
  const runId = options.runId ?? generateRehearsalRunId();
  const db = options.db ?? (isD1Like(options.env?.DB) ? (options.env.DB as D1Like) : undefined);

  const manifest = options.registry.get(request.nodeType);
  const wiredExecutor = options.executors.get(request.nodeType) ?? (manifest?.executor ? options.executors.get(manifest.executor) : undefined);
  // Story 9.2: in test mode a brick action with no executor (NOT_CONFIGURED) is checked and described, never run.
  const dryTracker = options.dryBrickActions === true && isNotConfiguredExecutor(wiredExecutor) ? createDryRunTracker() : undefined;
  const executor = dryTracker ? dryBrickActionExecutor(request.nodeType, manifest, dryTracker) : wiredExecutor;
  const dryFields = dryTracker ? ({ mode: "dry", sent: false } as const) : ({ mode: "run" } as const);

  const trackedSecrets = new Set<string>();
  const secretFieldNames = new Set<string>();

  if (options.secretValues) {
    for (const s of options.secretValues) {
      if (typeof s === "string" && s.trim().length >= 3) {
        trackedSecrets.add(s);
      }
    }
  }
  if (options.secretFieldNames) {
    for (const f of options.secretFieldNames) {
      if (typeof f === "string" && f.length > 0) {
        secretFieldNames.add(f);
      }
    }
  }
  if (options.connections) {
    collectConnectionsMapSecrets(options.connections, trackedSecrets);
  }
  if (manifest) {
    for (const secName of manifest.secrets ?? []) {
      const val = options.env?.[secName];
      if (typeof val === "string" && val.trim().length >= 3) {
        trackedSecrets.add(val);
      }
    }
    for (const fieldName of manifest.secretFields ?? []) {
      secretFieldNames.add(fieldName);
      const cfgVal = request.config[fieldName];
      if (typeof cfgVal === "string" && cfgVal.trim().length >= 3) {
        trackedSecrets.add(cfgVal);
      }
    }
  }
  collectSecretKeyedValues(request.config, trackedSecrets, secretFieldNames);
  collectSecretKeyedValues(request.input, trackedSecrets, secretFieldNames);
  if (request.upstreamSteps) {
    collectSecretKeyedValues(request.upstreamSteps, trackedSecrets, secretFieldNames);
  }

  const declaredPortIds = new Set((manifest?.inputs ?? [{ id: "in", dataType: "any" }]).map((p) => p.id));
  const { inputs, payload } = normalizeRehearsalInputs(request.input, declaredPortIds);

  const resolvedData = resolveStepExpressions(request.config, request.upstreamSteps ?? {}, payload) as Record<string, unknown>;
  noteConnectionExpressions(request.config, resolvedData);

  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  if (db) {
    await ensureTelemetryTables(db);
  }

  try {
    if (!executor) {
      throw new Error(`no executor registered for ${request.nodeType}`);
    }

    const declaredSecrets = manifest?.secrets ?? [];
    const secret = (name: string): string => {
      if (!declaredSecrets.includes(name)) {
        throw new Error(`secret "${name}" is not declared by ${request.nodeType}`);
      }
      const value = options.env?.[name];
      if (typeof value !== "string") {
        throw new Error(`secret "${name}" is declared by ${request.nodeType} but was not provided${leftOutNote(options.env, name)}`);
      }
      if (value.trim().length >= 3) {
        trackedSecrets.add(value);
      }
      return value;
    };

    const declaredBindings = manifest?.bindings ?? [];
    const binding = <T = unknown>(name: string): T => {
      if (!declaredBindings.includes(name)) {
        throw new Error(`binding "${name}" is not declared by ${request.nodeType}`);
      }
      const value = options.env?.[name];
      if (value === undefined || value === null) {
        throw new Error(`binding "${name}" is declared by ${request.nodeType} but was not provided`);
      }
      return value as T;
    };

    const connKey =
      typeof options.env?.PX_CONN_KEY === "string"
        ? options.env.PX_CONN_KEY
        : typeof options.env?.PX_VAULT_KEY === "string"
          ? options.env.PX_VAULT_KEY
          : typeof options.env?.BETTER_AUTH_SECRET === "string"
            ? options.env.BETTER_AUTH_SECRET
            : undefined;
    const oauthFetcher =
      typeof options.oauthFetcher === "function"
        ? options.oauthFetcher
        : typeof options.fetcher === "function"
          ? options.fetcher
          : typeof options.env?.__OAUTH_FETCHER === "function"
            ? (options.env.__OAUTH_FETCHER as (input: string | URL | Request, init?: RequestInit) => Promise<Response>)
            : undefined;

    const connection = <T = Record<string, unknown>>(nameOrSelector: string | ConnectionLookupSelector, use?: ConnectionUse): T | Promise<T> => {
      const connectionDb =
        options.connectionDb ??
        (typeof options.env?.DB === "object" && options.env.DB !== null && "prepare" in options.env.DB ? (options.env.DB as D1Like) : undefined) ??
        db;
      const handedIn = handedInConnection(options.connections, nameOrSelector, request.workspaceId) ?? envConnection(options.env, nameOrSelector);
      if (handedIn) {
        collectConnectionSecretValues(handedIn, trackedSecrets);
        return handedIn as T;
      }
      if (connectionDb) {
        const inferredApp = request.nodeType.startsWith("int:") ? request.nodeType.slice("int:".length).split(".")[0] : undefined;
        return resolveCaseAConnection(nameOrSelector, {
          ...(use ? { use } : {}),
          db: connectionDb,
          connKey,
          telemetryWrite: { projectId: options.telemetryProjectId },
          ...(projectIdForConnections(options) ? { projectId: projectIdForConnections(options) } : {}),
          envName: pxEnv,
          ...(options.separateProduction ? { separateProduction: true } : {}),
          ...(options.savedAddresses ? { savedAddresses: true } : {}),
          ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
          workspaceId: request.workspaceId,
          defaultApp: inferredApp,
          tokenUrlByApp: getRegisteredTokenUrlsByApp(),
          oauthFetcher,
          trackedSecrets,
          runId,
          workflowId: request.workflowId,
          revision: request.revision,
          nodeId: request.nodeId,
        }) as Promise<T>;
      }
      const label = typeof nameOrSelector === "string" ? nameOrSelector : (nameOrSelector.ref ?? nameOrSelector.app ?? "unknown");
      throw new Error(`connection "${label}" was not provided`);
    };

    const execCtx: ExecutionContext = {
      nodeId: request.nodeId,
      runId,
      idempotencyKey: `${runId}:${request.nodeId}`,
      workspaceId: request.workspaceId,
      data: resolvedData,
      inputs,
      payload,
      secret,
      binding,
    };
    Object.defineProperty(execCtx, "connection", {
      value: connection,
      enumerable: false,
    });
    Object.defineProperty(execCtx, "rehearsal", {
      value: true,
      enumerable: false,
    });
    Object.defineProperty(execCtx, "nodeType", {
      value: request.nodeType,
      enumerable: false,
    });

    const rawOutput = (await executor(execCtx)) ?? {};
    const durationMs = Math.max(0, Date.now() - startMs);
    const redactOpts = {
      secretValues: trackedSecrets,
      secretFieldNames,
    };

    const inputPreview = truncateTelemetryPreview({ inputs, data: resolvedData }, redactOpts);
    const outputPreview = truncateTelemetryPreview(rawOutput, redactOpts);
    const redactedOutput = redactTelemetryPayload(rawOutput, redactOpts) as Record<string, unknown>;

    if (db) {
      const runRecord: RunRecord = {
        runId,
        workflowId: request.workflowId,
        revision: request.revision,
        triggerType: "rehearsal",
        workspaceId: request.workspaceId,
        status: "succeeded",
        durationMs,
        retries: 0,
        retryOfRunId: null,
        errorStack: null,
        startedAt,
        endedAt: new Date().toISOString(),
      };
      await upsertRunRecord(db, runRecord, { projectId: options.telemetryProjectId });

      const stepEvent: StepEvent = {
        eventId: `${runId}:${request.nodeId}:succeeded:1`,
        runId,
        workflowId: request.workflowId,
        revision: request.revision,
        workspaceId: request.workspaceId,
        nodeId: request.nodeId,
        status: "succeeded",
        durationMs,
        retries: 0,
        inputPreview,
        outputPreview,
        errorStack: null,
        createdAt: new Date().toISOString(),
      };
      await insertStepEvent(db, stepEvent, { projectId: options.telemetryProjectId });
    }

    return {
      ok: true,
      runId,
      workflowId: request.workflowId,
      revision: request.revision,
      nodeId: request.nodeId,
      nodeType: request.nodeType,
      status: "succeeded",
      ...dryFields,
      durationMs,
      inputPreview,
      outputPreview,
      output: redactedOutput,
    };
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startMs);
    const redactOpts = {
      secretValues: trackedSecrets,
      secretFieldNames,
    };
    const rawMsg = err instanceof Error ? err.message : String(err);
    const rawStack = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
    const redactedMsg = redactTelemetryString(rawMsg, redactOpts);
    const redactedStack = redactTelemetryString(rawStack, redactOpts);

    const inputPreview = truncateTelemetryPreview({ inputs, data: resolvedData }, redactOpts);
    const outputPreview = "{}";

    if (db) {
      const runRecord: RunRecord = {
        runId,
        workflowId: request.workflowId,
        revision: request.revision,
        triggerType: "rehearsal",
        workspaceId: request.workspaceId,
        status: "failed",
        durationMs,
        retries: 0,
        retryOfRunId: null,
        errorStack: redactedStack,
        startedAt,
        endedAt: new Date().toISOString(),
      };
      await upsertRunRecord(db, runRecord, { projectId: options.telemetryProjectId });

      const stepEvent: StepEvent = {
        eventId: `${runId}:${request.nodeId}:failed:1`,
        runId,
        workflowId: request.workflowId,
        revision: request.revision,
        workspaceId: request.workspaceId,
        nodeId: request.nodeId,
        status: "failed",
        durationMs,
        retries: 0,
        inputPreview,
        outputPreview,
        errorStack: redactedStack,
        createdAt: new Date().toISOString(),
      };
      await insertStepEvent(db, stepEvent, { projectId: options.telemetryProjectId });
    }

    const structuredError =
      err instanceof DryRunInputError
        ? buildDryRunInputError(err, redactOpts)
        : buildStructuredRehearsalError(request.nodeId, request.nodeType, redactedMsg, redactedStack);

    return {
      ok: false,
      runId,
      workflowId: request.workflowId,
      revision: request.revision,
      nodeId: request.nodeId,
      nodeType: request.nodeType,
      status: "failed",
      ...dryFields,
      durationMs,
      inputPreview,
      outputPreview,
      output: {},
      error: structuredError,
    };
  }
}

/**
 * A signed request names the workspace its signer verified; one that names none is refused with 400 NO_WORKSPACE before
 * anything runs. There is no default workspace (AD-S19).
 */
export function refuseMissingWorkspace(parsedJson: unknown): Response | null {
  const ws = (parsedJson as { workspaceId?: unknown } | null)?.workspaceId;
  if (ws === undefined || ws === null || ws === "") {
    return Response.json(
      { error: { code: "NO_WORKSPACE", message: "The signed request names no workspaceId; a run without a verified workspace is refused." } },
      { status: 400 },
    );
  }
  if (!isTenantWorkspaceId(ws)) {
    return Response.json(
      { error: { code: "BAD_WORKSPACE", message: "workspaceId must be a tenant workspace id (letters, digits, _ and -, up to 64, no double underscore)." } },
      { status: 400 },
    );
  }
  return null;
}

/** Thrown when a run names an id that a run already has. Nothing ran. */
class RunIdUsedError extends Error {}

/** A run the runtime refused is the caller's to correct: its code and why, and nothing ran. */
function refusedRunResponse(err: unknown): Response | null {
  if (err instanceof GraphInvalidError) {
    const issues = err.issues.map(({ code, nodeId, message }) => ({ code, message, ...(nodeId ? { nodeId } : {}) }));
    const why = issues.map((i) => (i.nodeId ? `step "${i.nodeId}": ${i.message}` : i.message)).join("; ");
    return Response.json({ error: { code: "WORKFLOW_INVALID", message: `The workflow can't run, so nothing was run: ${why}.`, issues } }, { status: 422 });
  }
  if (err instanceof RunIdUsedError) {
    return Response.json(
      { error: { code: "RUN_ID_USED", message: "A run with this runId was already started, so nothing was run. Send another runId to run again." } },
      { status: 409 },
    );
  }
  if (!(err instanceof RunRefusedError)) return null;
  return Response.json({ error: { code: err.code, message: err.message } }, { status: 400 });
}

export async function handleStepRehearsalRequest(
  request: Request,
  options: RehearseStepOptions & {
    telemetrySecret: string | undefined;
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/__px/rehearse") return null;

  if (request.method !== "POST") {
    return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Expected POST /__px/rehearse" } }, { status: 405 });
  }

  const pxEnv = options.pxEnv ?? (typeof options.env?.PX_ENV === "string" ? options.env.PX_ENV : "preview");
  if (pxEnv === "production") {
    return Response.json(
      {
        error: {
          code: "REHEARSAL_FORBIDDEN_IN_PRODUCTION",
          message: "Test Step rehearsal is only permitted against preview environments, never production.",
        },
      },
      { status: 403 },
    );
  }

  // Story 1.17: the control-plane signature (domain, method, path, time, body) and a one-time requestId, recorded
  // before any executor runs. A replay of a captured request gets 409 and executes nothing.
  const rawBody = await request.text();
  const admitted = await admitExecutingControlRequest(request, {
    secret: options.telemetrySecret,
    rawBody,
    db: requestLedgerDb(options),
    ...(options.clock ? { nowMs: options.clock() } : {}),
  });
  if (!admitted.ok) return admitted.response;
  const parsedJson: unknown = admitted.body;

  const noWorkspace = refuseMissingWorkspace(parsedJson);
  if (noWorkspace) return noWorkspace;

  const validated = StepRehearsalRequestSchema.safeParse(parsedJson);
  if (!validated.success) {
    return Response.json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: validated.error.issues.map((i) => i.message).join("; "),
          issues: validated.error.issues,
        },
      },
      { status: 422 },
    );
  }

  try {
    const result = await rehearseStep(validated.data, options);
    return Response.json(result, { status: 200 });
  } catch (err) {
    const refused = refusedRunResponse(err);
    if (refused) return refused;
    throw err;
  }
}

export const WorkflowRunRequestSchema = z.object({
  /** Story 1.17: the one-time id of the signed request (a UUID); checked and recorded before anything runs. */
  requestId: z.string().optional(),
  runId: z.string().min(1).max(160).optional(),
  project: z.string().min(1).max(120).optional(),
  workflowId: z.string().min(1).max(120).default("wf_default"),
  revision: z.number().int().min(0).default(0),
  triggerType: z.string().min(1).max(60).default("manual"),
  triggerPayload: z.unknown().default({}),
  /** The workspace the signer verified for this run (AD-S19). Required: a run without one is refused with 400. */
  workspaceId: z.string().min(1).max(120),
  retryOfRunId: z.string().nullable().optional(),
  usePinnedOutputs: z.boolean().optional(),
  pinnedOutputs: z.record(z.string(), z.unknown()).optional(),
  seededOutputs: z.record(z.string(), z.unknown()).optional(),
  reusedNodeIds: z.array(z.string()).optional(),
  fromNodeId: z.string().min(1).max(160).optional(),
  graph: z.object({
    nodes: z.array(
      z.object({
        id: z.string().min(1),
        type: z.string().min(1),
        data: z.record(z.string(), z.unknown()).default({}),
      }),
    ),
    edges: z.array(
      z.object({
        id: z.string().min(1),
        source: z.string().min(1),
        target: z.string().min(1),
        sourceHandle: z.string().optional(),
        targetHandle: z.string().optional(),
      }),
    ),
  }),
});

export type WorkflowRunInput = z.input<typeof WorkflowRunRequestSchema>;
export type WorkflowRunRequest = z.infer<typeof WorkflowRunRequestSchema>;

export interface ExecuteWorkflowRunOptions extends RehearseStepOptions {
  telemetrySecret?: string;
  /** The project's webhook-signing secret (deriveProjectTelemetrySecret); Studio passes it for its own webhook. */
  telemetryWebhookSecret?: string;
  telemetryWebhookUrl?: string;
  telemetryWebhookFetcher?: TelemetryRunOptions["webhookFetcher"];
  /**
   * Story 9.2, set by the host only (Studio's `mode: "test"`), never from the signed request body: a test run. Each
   * brick action wired to the NOT_CONFIGURED executor is checked and described instead of run (`sent: false`); every
   * other step runs as in a real run. The run is recorded with trigger type "test". Refused in production.
   */
  testMode?: boolean;
  /** Set by the host only, never from the signed request body: the steps that may read a stored connection (see RunGraphOptions). */
  connectionSteps?: ReadonlySet<string>;
  /** Set by a rerun that was sent its own trigger data (see TelemetryRunOptions). */
  triggerDataReplaced?: boolean;
}

export interface WorkflowRunResponse {
  ok: boolean;
  runId: string;
  workflowId: string;
  revision: number;
  triggerType: string;
  workspaceId: string;
  status: "queued";
  runStatus: "succeeded" | "failed";
  /** Story 9.2: "test" for a test run (brick actions not sent), "run" for a real run. */
  mode: "run" | "test";
  /** Story 9.2: the steps whose action was not run in this test run (passed or failed); always empty in a real run. */
  notSent: string[];
  /**
   * Story 9.2: the steps of a test run not run at all because they depend on a step that was not sent (they would act
   * on data that never existed); each is skipped with the reason "depends on a step that was not sent".
   */
  notRun: string[];
  /**
   * Story 9.2: the steps of a test run that did run and reach outside Studio for real (HTTP requests, app operations,
   * writes): the test did send these. Always empty in a real run.
   */
  sentForReal: string[];
  /** Story 9.2, test runs only: each failed step's error as what happened, why and what to do. */
  stepErrors?: Record<string, StructuredRehearsalError>;
  durationMs: number;
  outputs: Record<string, Record<string, unknown>>;
  failed: Record<string, string>;
  skipped: string[];
  runRecord?: RunRecord;
  stepEvents: StepEvent[];
  retryOfRunId?: string | null;
}

export async function executeWorkflowRun(rawInput: WorkflowRunInput, options: ExecuteWorkflowRunOptions): Promise<WorkflowRunResponse> {
  const request = WorkflowRunRequestSchema.parse(rawInput);
  const registry = options.registry;
  // Story 9.2: a test run swaps brick actions with no executor for dry executors that send nothing.
  const dryTracker = options.testMode === true ? createDryRunTracker() : undefined;
  if (dryTracker) {
    const pxEnv = options.pxEnv ?? (typeof options.env?.PX_ENV === "string" ? options.env.PX_ENV : "preview");
    if (pxEnv === "production") {
      throw new Error("REHEARSAL_FORBIDDEN_IN_PRODUCTION: a test run is restricted to preview.");
    }
  }
  // "test" is reserved for test runs: a real run (including a signed /__px/runs body) cannot record itself as one.
  if (!dryTracker && request.triggerType === "test") {
    throw new RunRefusedError("RESERVED_TRIGGER_TYPE", 'triggerType "test" is reserved for test runs, so nothing was run');
  }
  const executors = dryTracker ? withDryBrickActions(registry, options.executors, dryTracker) : options.executors;
  const triggerType = dryTracker ? "test" : request.triggerType;
  // Story 9.2: in a test run every step downstream of a step that was not sent is not run (it would act on dry data).
  const notRun = new Set<string>();
  const holdBack = dryTracker
    ? (nodeId: string, sourceIds: readonly string[]): string | undefined => {
        if (!sourceIds.some((s) => dryTracker.notSent.has(s) || notRun.has(s))) return undefined;
        notRun.add(nodeId);
        return NOT_RUN_REASON;
      }
    : undefined;

  const db = options.db ?? (isD1Like(options.env?.DB) ? (options.env!.DB as D1Like) : undefined);

  const runId = request.runId ?? `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const trackedSecrets = new Set<string>();
  const secretFieldNames = new Set<string>();

  if (options.secretValues) {
    for (const s of options.secretValues) {
      if (typeof s === "string" && s.trim().length >= 3) {
        trackedSecrets.add(s);
      }
    }
  }
  if (options.secretFieldNames) {
    for (const f of options.secretFieldNames) {
      if (typeof f === "string" && f.length > 0) {
        secretFieldNames.add(f);
      }
    }
  }
  if (options.connections) {
    collectConnectionsMapSecrets(options.connections, trackedSecrets);
  }
  for (const node of request.graph.nodes) {
    const manifest = registry.get(node.type);
    if (!manifest) continue;
    for (const sName of manifest.secrets ?? []) {
      const val = options.env?.[sName];
      if (typeof val === "string" && val.trim().length >= 3) {
        trackedSecrets.add(val);
      }
    }
    for (const fName of manifest.secretFields ?? []) {
      secretFieldNames.add(fName);
      const val = node.data?.[fName];
      if (typeof val === "string" && val.trim().length >= 3) {
        trackedSecrets.add(val);
      }
    }
    if (node.data) {
      collectSecretKeyedValues(node.data, trackedSecrets, secretFieldNames);
    }
  }
  collectSecretKeyedValues(request.triggerPayload, trackedSecrets, secretFieldNames);
  if (request.pinnedOutputs) {
    collectSecretKeyedValues(request.pinnedOutputs, trackedSecrets, secretFieldNames);
  }
  if (request.seededOutputs) {
    collectSecretKeyedValues(request.seededOutputs, trackedSecrets, secretFieldNames);
  }

  // Story 9.2: a dry output (never sent) is never used as pinned upstream data.
  const effectivePinnedOutputs =
    request.usePinnedOutputs !== false && request.pinnedOutputs
      ? Object.fromEntries(Object.entries(request.pinnedOutputs).filter(([, v]) => !isDryRunOutput(v)))
      : undefined;

  // The id is taken before any step runs, so of two requests with one id only the first runs. A graph that can't run takes none.
  const broken = validateGraph(request.graph.nodes, request.graph.edges, registry).issues.filter((i) => i.severity === "error");
  if (broken.length > 0) throw new GraphInvalidError(broken);
  if (db && request.runId) {
    const claimed = await claimRunId(
      db,
      {
        runId,
        workflowId: request.workflowId,
        revision: request.revision,
        triggerType,
        workspaceId: request.workspaceId,
        retryOfRunId: request.retryOfRunId ?? null,
      },
      { projectId: options.telemetryProjectId },
    );
    if (!claimed) throw new RunIdUsedError();
  }

  const wf = new RuntimeGraphWorkflow(registry, executors);
  const runResult = await wf.start({
    graph: request.graph,
    workspaceId: request.workspaceId,
    payload: request.triggerPayload,
    env: options.env,
    connections: options.connections,
    ...(options.connectionDb ? { connectionDb: options.connectionDb } : {}),
    // The environment is the host's (pxEnv), as in Test Step: a secret that happens to be named PX_ENV never changes it.
    ...(options.savedAddresses ? { savedAddresses: true } : {}),
    ...(options.separateProduction ? { separateProduction: true, connectionEnvName: options.pxEnv ?? "preview" } : {}),
    ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
    ...(options.connectionSteps ? { connectionSteps: options.connectionSteps } : {}),
    trackedSecrets,
    ...(effectivePinnedOutputs ? { pinnedOutputs: effectivePinnedOutputs } : {}),
    ...(request.seededOutputs ? { seededOutputs: request.seededOutputs } : {}),
    ...(request.reusedNodeIds ? { reusedNodeIds: new Set(request.reusedNodeIds) } : {}),
    ...(request.fromNodeId ? { fromNodeId: request.fromNodeId } : {}),
    ...(holdBack ? { holdBack } : {}),
    telemetry: {
      db,
      runId,
      project: request.project,
      ...(options.telemetryProjectId ? { projectId: options.telemetryProjectId } : {}),
      workflowId: request.workflowId,
      revision: request.revision,
      triggerType,
      workspaceId: request.workspaceId,
      retryOfRunId: request.retryOfRunId ?? null,
      ...(options.triggerDataReplaced ? { triggerDataReplaced: true } : {}),
      telemetrySecret: options.telemetrySecret,
      ...(options.telemetryWebhookSecret ? { webhookSecret: options.telemetryWebhookSecret } : {}),
      webhookUrl: options.telemetryWebhookUrl,
      webhookFetcher: options.telemetryWebhookFetcher,
      secretValues: trackedSecrets,
      secretFieldNames,
    },
  });

  const redactOpts = {
    secretValues: trackedSecrets,
    secretFieldNames,
  };

  const redactedOutputs = redactTelemetryPayload(runResult.outputs, redactOpts) as Record<string, Record<string, unknown>>;

  const redactedFailed: Record<string, string> = {};
  for (const [k, v] of Object.entries(runResult.failed)) {
    redactedFailed[k] = redactTelemetryString(v, redactOpts);
  }

  return {
    ok: runResult.ok,
    runId: runResult.runId ?? runId,
    workflowId: request.workflowId,
    revision: request.revision,
    triggerType,
    workspaceId: request.workspaceId,
    status: "queued",
    runStatus: runResult.ok ? "succeeded" : "failed",
    mode: dryTracker ? "test" : "run",
    notSent: dryTracker ? request.graph.nodes.map((n) => n.id).filter((id) => dryTracker.notSent.has(id)) : [],
    notRun: dryTracker ? request.graph.nodes.map((n) => n.id).filter((id) => notRun.has(id)) : [],
    sentForReal: dryTracker ? sentForRealIn(request, registry, runResult, dryTracker, notRun) : [],
    ...(dryTracker ? { stepErrors: testRunStepErrors(request, redactedFailed, dryTracker, redactOpts) } : {}),
    durationMs: runResult.runRecord?.durationMs ?? 0,
    outputs: redactedOutputs,
    failed: redactedFailed,
    skipped: runResult.skipped,
    runRecord: runResult.runRecord,
    stepEvents: runResult.stepEvents ?? [],
    retryOfRunId: request.retryOfRunId ?? null,
  };
}

/** True for a step that reaches outside Studio when it runs: an HTTP request, an app operation or a write. */
function isExternalStep(nodeType: string, registry: Registry): boolean {
  if (nodeType === "core.http_request" || nodeType === "integration.operation" || nodeType.startsWith("int:")) return true;
  return registry.get(nodeType)?.sideEffects === "write";
}

/** Story 9.2: the steps of a test run that ran (or tried to) and are external, so the test really sent them. */
function sentForRealIn(
  request: WorkflowRunRequest,
  registry: Registry,
  runResult: { outputs: Record<string, Record<string, unknown>>; failed: Record<string, string> },
  tracker: DryRunTracker,
  notRun: ReadonlySet<string>,
): string[] {
  return request.graph.nodes
    .filter((n) => !tracker.notSent.has(n.id) && !notRun.has(n.id) && isExternalStep(n.type, registry))
    .filter((n) => {
      const out = runResult.outputs[n.id];
      if (out) return out.fromPinned !== true && !request.reusedNodeIds?.includes(n.id);
      // An app operation asks for its connection before it calls the app: refused one, or without the one it names, it reached nothing.
      const isAppOperation = n.type === "integration.operation" || n.type.startsWith("int:");
      const failure = runResult.failed[n.id];
      if (isAppOperation && (failure?.includes(CONNECTION_NOT_CONFIRMED) || failure?.startsWith(CONNECTION_MISSING))) return false;
      return Object.hasOwn(runResult.failed, n.id);
    })
    .map((n) => n.id);
}

/** Story 9.2: a test run's failed steps as what happened, why and what to do (dry input errors keep their own). */
function testRunStepErrors(
  request: WorkflowRunRequest,
  redactedFailed: Record<string, string>,
  tracker: DryRunTracker,
  redactOpts: { secretValues: Set<string>; secretFieldNames: Set<string> },
): Record<string, StructuredRehearsalError> {
  const errors: Record<string, StructuredRehearsalError> = {};
  for (const [nodeId, message] of Object.entries(redactedFailed)) {
    const dryError = tracker.errors.get(nodeId);
    const nodeType = request.graph.nodes.find((n) => n.id === nodeId)?.type ?? "unknown";
    errors[nodeId] = dryError ? buildDryRunInputError(dryError, redactOpts) : { ...buildStructuredRehearsalError(nodeId, nodeType, message, ""), stack: null };
  }
  return errors;
}

export async function handleWorkflowRunRequest(
  request: Request,
  options: ExecuteWorkflowRunOptions & {
    telemetrySecret: string | undefined;
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/__px/runs") return null;

  if (request.method !== "POST") {
    return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Expected POST /__px/runs" } }, { status: 405 });
  }

  // Story 1.17: the control-plane signature (domain, method, path, time, body) and a one-time requestId, recorded
  // before any executor runs. A replay of a captured request gets 409 and executes nothing.
  const rawBody = await request.text();
  const admitted = await admitExecutingControlRequest(request, {
    secret: options.telemetrySecret,
    rawBody,
    db: requestLedgerDb(options),
    ...(options.clock ? { nowMs: options.clock() } : {}),
  });
  if (!admitted.ok) return admitted.response;
  const parsedJson: unknown = admitted.body;

  const noWorkspace = refuseMissingWorkspace(parsedJson);
  if (noWorkspace) return noWorkspace;

  const validated = WorkflowRunRequestSchema.safeParse(parsedJson);
  if (!validated.success) {
    return Response.json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: validated.error.issues.map((i) => i.message).join("; "),
          issues: validated.error.issues,
        },
      },
      { status: 422 },
    );
  }

  try {
    const result = await executeWorkflowRun(validated.data, options);
    return Response.json(result, { status: 200 });
  } catch (err) {
    const refused = refusedRunResponse(err);
    if (refused) return refused;
    throw err;
  }
}

export const WorkflowRerunRequestSchema = WorkflowRunRequestSchema.extend({
  sourceRunId: z.string().min(1).max(160),
  fromNodeId: z.string().min(1).max(160),
  seededStepEvents: z.array(StepEventSchema).optional(),
  /** Left out: the source run's, when all that the rerun reads of it is kept (see rerun-trigger.ts). */
  triggerPayload: z.unknown().optional(),
});

export type WorkflowRerunInput = z.input<typeof WorkflowRerunRequestSchema>;
export type WorkflowRerunRequest = z.infer<typeof WorkflowRerunRequestSchema>;

export class UpstreamOutputUnavailableError extends Error {
  readonly code = "UPSTREAM_OUTPUT_UNAVAILABLE" as const;
  readonly nodeId: string;
  readonly reason: "missing_succeeded_output" | "output_truncated_16kb" | "dry_output_not_sent" | "hidden_value";

  constructor(nodeId: string, reason: "missing_succeeded_output" | "output_truncated_16kb" | "dry_output_not_sent" | "hidden_value", message: string) {
    super(message);
    this.name = "UpstreamOutputUnavailableError";
    this.nodeId = nodeId;
    this.reason = reason;
  }
}

/** Thrown when the source run was a test run or a test of one step: never a run of the workflow to go on from. */
class TestRunNotRerunnableError extends Error {}

/** Thrown when a rerun needs the source run's trigger data, was sent none, and it is not all kept. Nothing ran. */
class TriggerDataUnavailableError extends Error {
  readonly code = "TRIGGER_DATA_UNAVAILABLE" as const;
}

export async function executeWorkflowRerun(rawInput: WorkflowRerunInput, options: ExecuteWorkflowRunOptions): Promise<WorkflowRunResponse> {
  const request = WorkflowRerunRequestSchema.parse(rawInput);
  const db = options.db ?? (isD1Like(options.env?.DB) ? (options.env!.DB as D1Like) : undefined);

  const nodeExists = request.graph.nodes.some((n) => n.id === request.fromNodeId);
  if (!nodeExists) {
    throw new Error(`NODE_NOT_FOUND: Target node "${request.fromNodeId}" does not exist in workflow "${request.workflowId}".`);
  }

  const strictAncestors = computeStrictUpstreamAncestors(request.graph, request.fromNodeId);

  let recordedEvents: StepEvent[] = [];
  if (db) {
    await ensureTelemetryTables(db);
    // Only the source run's events inside this rerun's own workspace (and, in Studio, its project) are reused.
    recordedEvents = await listStepEventsForRun(db, request.sourceRunId, {
      workspaceId: request.workspaceId,
      ...(options.telemetryProjectId ? { projectId: options.telemetryProjectId } : {}),
    });
  }
  const scope = { workspaceId: request.workspaceId, ...(options.telemetryProjectId ? { projectId: options.telemetryProjectId } : {}) };
  const source = db ? await getRunRecord(db, request.sourceRunId, scope) : null;
  if (source?.triggerType === "test" || source?.triggerType === "rehearsal") throw new TestRunNotRerunnableError();
  if (request.seededStepEvents && request.seededStepEvents.length > 0) {
    const seenIds = new Set(recordedEvents.map((e) => e.eventId));
    for (const ev of request.seededStepEvents) {
      if (!seenIds.has(ev.eventId)) {
        recordedEvents.push(ev);
      }
    }
  }

  const seededOutputs: Record<string, unknown> = {
    ...request.seededOutputs,
  };
  for (const [nodeId, seeded] of Object.entries(seededOutputs)) {
    if (isDryRunOutput(seeded)) {
      throw new UpstreamOutputUnavailableError(
        nodeId,
        "dry_output_not_sent",
        `UPSTREAM_OUTPUT_UNAVAILABLE: the seeded output of "${nodeId}" comes from a test that did not send it, so it is not real data to rerun from.`,
      );
    }
  }

  for (const ancestorId of strictAncestors) {
    if (Object.hasOwn(seededOutputs, ancestorId)) {
      continue;
    }
    const succeededEvents = recordedEvents.filter((ev) => ev.nodeId === ancestorId && ev.status === "succeeded");
    const latestSucceeded = succeededEvents[succeededEvents.length - 1];
    // An app told to keep no step data records "{}" for both; a run that keeps it always has something in the input.
    if (!latestSucceeded || (latestSucceeded.inputPreview === "{}" && latestSucceeded.outputPreview === "{}")) {
      throw new UpstreamOutputUnavailableError(
        ancestorId,
        "missing_succeeded_output",
        `UPSTREAM_OUTPUT_UNAVAILABLE: Strict upstream node "${ancestorId}" has no recorded succeeded output in source run "${request.sourceRunId}". Run the full workflow or pin test output before re-running from "${request.fromNodeId}".`,
      );
    }

    const truncInfo = isTelemetryPreviewTruncated(latestSucceeded.outputPreview);
    if (truncInfo.truncated) {
      throw new UpstreamOutputUnavailableError(
        ancestorId,
        "output_truncated_16kb",
        `UPSTREAM_OUTPUT_UNAVAILABLE: Strict upstream node "${ancestorId}" output in source run "${request.sourceRunId}" was truncated at the 16 KB telemetry limit (${truncInfo.originalBytes ?? "16384+"} bytes), so full state is unavailable for partial re-run.`,
      );
    }

    let parsedOutput: unknown = {};
    try {
      parsedOutput = JSON.parse(latestSucceeded.outputPreview);
    } catch {
      parsedOutput = { out: latestSucceeded.outputPreview };
    }
    // Story 9.2: a dry output was never sent, so it is not real data to rerun from.
    if (isDryRunOutput(parsedOutput)) {
      throw new UpstreamOutputUnavailableError(
        ancestorId,
        "dry_output_not_sent",
        `UPSTREAM_OUTPUT_UNAVAILABLE: Strict upstream node "${ancestorId}" in source run "${request.sourceRunId}" was tested without sending, so its output is not real data. Run the full workflow before re-running from "${request.fromNodeId}".`,
      );
    }
    seededOutputs[ancestorId] = parsedOutput;
  }

  const hiddenIn = hiddenOutputRead(request.graph, request.fromNodeId, seededOutputs);
  if (hiddenIn !== null) {
    throw new UpstreamOutputUnavailableError(
      hiddenIn,
      "hidden_value",
      `UPSTREAM_OUTPUT_UNAVAILABLE: a step of this rerun reads a secret value from the output of "${hiddenIn}", and secret values are not kept. Nothing was run. Run the whole workflow instead.`,
    );
  }

  const sent = request.triggerPayload !== undefined;
  const trigger = sent
    ? { ok: true as const, payload: request.triggerPayload }
    : triggerDataForRerun(request.graph, request.fromNodeId, options.registry, recordedEvents);
  if (!trigger.ok) {
    throw new TriggerDataUnavailableError(
      `A step of this rerun reads the data run "${request.sourceRunId}" was started with, and not all of it is kept (secret values are hidden, large data is shortened, and some triggers record only part of it). Nothing was run. Send the data as triggerPayload, or run the whole workflow with it.`,
    );
  }

  return executeWorkflowRun(
    {
      ...request,
      triggerPayload: trigger.payload,
      retryOfRunId: request.sourceRunId,
      fromNodeId: request.fromNodeId,
      seededOutputs,
      reusedNodeIds: [...strictAncestors],
    },
    { ...options, triggerDataReplaced: sent || triggerDataReplacedIn(request.graph, options.registry, recordedEvents) },
  );
}

export async function handleWorkflowRerunRequest(
  request: Request,
  options: ExecuteWorkflowRunOptions & {
    telemetrySecret: string | undefined;
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/__px/runs/rerun") return null;

  if (request.method !== "POST") {
    return Response.json(
      {
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Expected POST /__px/runs/rerun",
        },
      },
      { status: 405 },
    );
  }

  // Story 1.17: the control-plane signature (domain, method, path, time, body) and a one-time requestId, recorded
  // before any executor runs. A replay of a captured request gets 409 and executes nothing.
  const rawBody = await request.text();
  const admitted = await admitExecutingControlRequest(request, {
    secret: options.telemetrySecret,
    rawBody,
    db: requestLedgerDb(options),
    ...(options.clock ? { nowMs: options.clock() } : {}),
  });
  if (!admitted.ok) return admitted.response;
  const parsedJson: unknown = admitted.body;

  const noWorkspace = refuseMissingWorkspace(parsedJson);
  if (noWorkspace) return noWorkspace;

  const validated = WorkflowRerunRequestSchema.safeParse(parsedJson);
  if (!validated.success) {
    return Response.json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: validated.error.issues.map((i) => i.message).join("; "),
          issues: validated.error.issues,
        },
      },
      { status: 422 },
    );
  }

  try {
    const result = await executeWorkflowRerun(validated.data, options);
    return Response.json(result, { status: 200 });
  } catch (err) {
    const refused = refusedRunResponse(err);
    if (refused) return refused;
    if (err instanceof UpstreamOutputUnavailableError) {
      return Response.json(
        {
          error: {
            code: err.code,
            nodeId: err.nodeId,
            reason: err.reason,
            message: err.message,
          },
        },
        { status: 422 },
      );
    }
    if (err instanceof TestRunNotRerunnableError) {
      return Response.json(
        {
          error: { code: "TEST_RUN_NOT_RERUNNABLE", message: "The source run was a test, so it can't be rerun and nothing was run. Run the workflow instead." },
        },
        { status: 409 },
      );
    }
    if (err instanceof TriggerDataUnavailableError) {
      return Response.json({ error: { code: err.code, message: err.message } }, { status: 422 });
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("NODE_NOT_FOUND:")) {
      return Response.json(
        {
          error: {
            code: "NODE_NOT_FOUND",
            message: msg,
          },
        },
        { status: 404 },
      );
    }
    throw err;
  }
}
