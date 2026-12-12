// Story 8.10: the sandbox deploy reports its real steps while it runs, and records their times.
//
// Each step is written to deployment_steps when it begins (status "running", started_at) and updated when it ends
// (status, action, summary, finished_at, duration_ms); a step that throws is marked "failed" and never gets a finish
// time. Each change is also sent on the project WebSocket as a `type: "deploy"` frame through the Blueprint DO's
// /deploy-broadcast (the BYOC deploy's channel): deploy_started, step_started, step (finished), then deploy_finished or
// deploy_failed. The deploy itself is one sandbox_deploys row: running, then succeeded or failed, with its times.
//
// Reporting is best effort and stays out of the steps' measured time: every row write and broadcast goes on one
// per-deploy chain, in order, without the step waiting for it; a write or a broadcast that fails is logged (writes) or
// ignored (broadcasts) and never fails the deploy. The chain is drained before deploy_finished or deploy_failed has
// been sent, so every frame is out before the request answers.
import type { D1Like } from "@tangebricks/sdk";
import type { ProvisionerDeploymentStep, ProvisionerDeploymentStepStart } from "../../../packages/deploy/src/target.ts";

/** The sandbox environment's name, as the sandbox routes already use it. */
const SANDBOX_DEPLOY_ENV_NAME = "preview";

/** The provisioner's resource kinds, plus the handler's own phases around it (8.12: the template's sample rows). */
export type SandboxDeployStepKind = ProvisionerDeploymentStep["resourceKind"] | "build" | "data_schema" | "sample_data";
export type SandboxDeployStepAction = ProvisionerDeploymentStep["action"];

export interface SandboxDeployFrameContext {
  sandboxId: string;
  revision: number;
  buildHash: string;
  codeHash: string;
  graphHash: string;
}

export interface SandboxDeployReporterOptions {
  db: D1Like;
  project: string;
  deployId: string;
  context: SandboxDeployFrameContext;
  /** Sends one `type: "deploy"` frame body to the project's sockets; its failures are swallowed here. */
  broadcast: (body: Record<string, unknown>) => Promise<unknown>;
}

interface RunningStep {
  stepOrder: number;
  stepId: string;
  stepName: string;
  resourceKind: SandboxDeployStepKind;
  resourceName: string;
  startedMs: number | null;
  startedAt: string | null;
  /** Resolves the step's start time for its queued row write and step_started frame. */
  resolveStart: (ms: number) => void;
}

/** A begun step: its order, and `start(ms)` to give it the start time read once the reporting returned. */
export interface SandboxDeployStepHandle {
  stepOrder: number;
  start: (startedMs: number) => void;
}

interface SandboxDeployError {
  code: string;
  message: string;
}

/**
 * The code and message the request answers the failure with (app.onError): a refusal's own `{ error: { code, message } }`
 * for an error that carries its response, else the generic 500, named DEPLOY_FAILED here. No internals reach the socket.
 */
function sandboxDeployErrorOf(error: unknown): SandboxDeployError {
  const refusal = error as { getResponse?: unknown; code?: unknown; message?: unknown } | null;
  if (refusal && typeof refusal.getResponse === "function" && typeof refusal.code === "string" && typeof refusal.message === "string") {
    return { code: refusal.code, message: refusal.message };
  }
  return { code: "DEPLOY_FAILED", message: "Internal Server Error" };
}

function newStepId(): string {
  return `dstep_${crypto.randomUUID().replace(/-/g, "")}`;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class SandboxDeployReporter {
  private readonly db: D1Like;
  private readonly project: string;
  private readonly deployId: string;
  private readonly context: SandboxDeployFrameContext;
  private readonly sendFrame: (body: Record<string, unknown>) => Promise<unknown>;
  private nextOrder = 1;
  private readonly running = new Map<number, RunningStep>();
  /** The provisioner numbers its own steps from 1; they are renumbered after the handler's steps. */
  private readonly provisionerOrders = new Map<number, number>();
  private deployStartedMs: number | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: SandboxDeployReporterOptions) {
    this.db = options.db;
    this.project = options.project;
    this.deployId = options.deployId;
    this.context = options.context;
    this.sendFrame = options.broadcast;
  }

  /** Queues reporting work after everything queued before it; the step that queued it does not wait. */
  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      console.error("sandbox deploy reporting failed:", error instanceof Error ? error.message : error);
    });
  }

  /** Waits until every queued row write and frame is done. */
  flush(): Promise<void> {
    return this.chain;
  }

  /** A row write that fails is logged and the deploy carries on. */
  private async write(what: string, sql: string, values: unknown[]): Promise<void> {
    try {
      await this.db
        .prepare(sql)
        .bind(...values)
        .run();
    } catch (error) {
      console.error(`sandbox deploy ${this.deployId}: ${what} was not recorded:`, error instanceof Error ? error.message : error);
    }
  }

  private async broadcast(event: string, fields: Record<string, unknown>): Promise<void> {
    try {
      await this.sendFrame({
        event,
        deployId: this.deployId,
        envName: SANDBOX_DEPLOY_ENV_NAME,
        targetType: "platform-sandbox",
        sandboxId: this.context.sandboxId,
        revision: this.context.revision,
        buildHash: this.context.buildHash,
        codeHash: this.context.codeHash,
        graphHash: this.context.graphHash,
        ...fields,
      });
    } catch {
      // A socket that is gone, or no socket at all, never fails the deploy.
    }
  }

  get startedMs(): number | null {
    return this.deployStartedMs;
  }

  deployStarted(startedMs: number): void {
    this.deployStartedMs = startedMs;
    this.enqueue(async () => {
      await this.write(
        "the deploy's start",
        // Story 11.18: the deploy's claim (sandbox-deploy-guard.ts) wrote this row already; the start takes it over.
        `INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at)
         VALUES (?, ?, ?, ?, 'running', ?)
         ON CONFLICT(deploy_id) DO UPDATE SET sandbox_id = excluded.sandbox_id, started_at = excluded.started_at`,
        [this.deployId, this.project, this.context.sandboxId, SANDBOX_DEPLOY_ENV_NAME, iso(startedMs)],
      );
      await this.broadcast("deploy_started", { startedAt: iso(startedMs) });
    });
  }

  /**
   * A step is about to begin its work. Its row write and step_started frame are queued; they go out with the start time
   * the caller gives `start()`, read after this returned, so the reporting is not part of the step's measured time.
   */
  begin(stepName: string, resourceKind: SandboxDeployStepKind, resourceName: string): SandboxDeployStepHandle {
    const stepOrder = this.nextOrder++;
    let resolveStart: (ms: number) => void = () => {};
    const started = new Promise<number>((resolve) => {
      resolveStart = resolve;
    });
    const step: RunningStep = { stepOrder, stepId: newStepId(), stepName, resourceKind, resourceName, startedMs: null, startedAt: null, resolveStart };
    this.running.set(stepOrder, step);
    this.enqueue(async () => {
      const startedAt = iso(await started);
      await this.write(
        `step ${stepOrder} (${stepName})`,
        `INSERT INTO deployment_steps (
           step_id, deploy_id, project_id, env_name, step_order, step_name,
           resource_kind, resource_name, action, status, summary, created_at,
           started_at, finished_at, duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'running', '', ?, ?, NULL, NULL)`,
        [step.stepId, this.deployId, this.project, SANDBOX_DEPLOY_ENV_NAME, stepOrder, stepName, resourceKind, resourceName, startedAt, startedAt],
      );
      await this.broadcast("step_started", {
        stepOrder,
        stepName,
        startedAt,
        step: { stepOrder, stepName, resourceKind, resourceName, startedAt },
      });
    });
    return {
      stepOrder,
      start: (startedMs: number) => this.markStarted(step, startedMs),
    };
  }

  private markStarted(step: RunningStep, startedMs: number): void {
    if (step.startedMs !== null) return;
    step.startedMs = startedMs;
    step.startedAt = iso(startedMs);
    step.resolveStart(startedMs);
  }

  /** The step's work ended at `finishedMs`: its row update and finished `step` frame are queued. */
  finish(
    stepOrder: number,
    outcome: { action: SandboxDeployStepAction; status: "succeeded" | "skipped"; summary: string; resourceName?: string },
    finishedMs: number,
  ): void {
    const step = this.running.get(stepOrder);
    if (!step) return;
    this.running.delete(stepOrder);
    if (step.startedMs === null) this.markStarted(step, finishedMs);
    const startedMs = step.startedMs ?? finishedMs;
    const startedAt = iso(startedMs);
    const endMs = Math.max(finishedMs, startedMs);
    const finishedAt = iso(endMs);
    const durationMs = endMs - startedMs;
    const resourceName = outcome.resourceName ?? step.resourceName;
    this.enqueue(async () => {
      await this.write(
        `step ${stepOrder} (${step.stepName})'s finish`,
        `UPDATE deployment_steps
         SET action = ?, status = ?, summary = ?, resource_name = ?, finished_at = ?, duration_ms = ?
         WHERE step_id = ?`,
        [outcome.action, outcome.status, outcome.summary, resourceName, finishedAt, durationMs, step.stepId],
      );
      await this.broadcast("step", {
        stepOrder,
        stepName: step.stepName,
        startedAt,
        finishedAt,
        durationMs,
        step: {
          stepOrder,
          stepName: step.stepName,
          resourceKind: step.resourceKind,
          resourceName,
          action: outcome.action,
          status: outcome.status,
          summary: outcome.summary,
          timestamp: finishedAt,
          startedAt,
          finishedAt,
          durationMs,
        },
      });
    });
  }

  /** A step that already ran (the build, measured before the approval gate) is recorded and sent as begun and finished. */
  completed(
    stepName: string,
    resourceKind: SandboxDeployStepKind,
    resourceName: string,
    outcome: { action: SandboxDeployStepAction; status: "succeeded" | "skipped"; summary: string },
    startedMs: number,
    finishedMs: number,
  ): void {
    const handle = this.begin(stepName, resourceKind, resourceName);
    handle.start(startedMs);
    this.finish(handle.stepOrder, outcome, finishedMs);
  }

  /** The provisioner's step is about to begin: renumbered into this deploy's order; it gives the start time back. */
  provisionerStepStarted(step: ProvisionerDeploymentStepStart): (startedAt: string) => void {
    const handle = this.begin(step.stepName, step.resourceKind, step.resourceName);
    this.provisionerOrders.set(step.stepOrder, handle.stepOrder);
    return (startedAt: string) => {
      const ms = Date.parse(startedAt);
      handle.start(Number.isFinite(ms) ? ms : Date.now());
    };
  }

  /** The provisioner's step finished (times from the same clock as its start). */
  provisionerStepFinished(step: ProvisionerDeploymentStep, fallbackNowMs: number): void {
    let order = this.provisionerOrders.get(step.stepOrder);
    if (order === undefined) {
      // A provisioner that reports only finishes: the step is begun at its own start time, then finished.
      const handle = this.begin(step.stepName, step.resourceKind, step.resourceName);
      const startedMs = step.startedAt ? Date.parse(step.startedAt) : fallbackNowMs;
      handle.start(Number.isFinite(startedMs) ? startedMs : fallbackNowMs);
      this.provisionerOrders.set(step.stepOrder, handle.stepOrder);
      order = handle.stepOrder;
    }
    const finishedMs = step.finishedAt ? Date.parse(step.finishedAt) : fallbackNowMs;
    this.finish(
      order,
      { action: step.action, status: step.status, summary: step.summary, resourceName: step.resourceName },
      Number.isFinite(finishedMs) ? finishedMs : fallbackNowMs,
    );
  }

  /** The deploy's number for a provisioner step (the deploy response's `reportedStepOrder`). */
  reportedStepOrder(provisionerStepOrder: number): number | null {
    return this.provisionerOrders.get(provisionerStepOrder) ?? null;
  }

  /** Everything that could fail is done: the deploy is recorded as succeeded, deploy_finished is sent, all frames drained. */
  async deployFinished(fields: { action: string; url: string; finishedMs: number }): Promise<{ startedAt: string; finishedAt: string; durationMs: number }> {
    const startMs = this.deployStartedMs ?? fields.finishedMs;
    const endMs = Math.max(fields.finishedMs, startMs);
    const timing = { startedAt: iso(startMs), finishedAt: iso(endMs), durationMs: endMs - startMs };
    const stepCount = this.nextOrder - 1;
    this.enqueue(async () => {
      await this.write("the deploy's finish", "UPDATE sandbox_deploys SET status = 'succeeded', finished_at = ?, duration_ms = ? WHERE deploy_id = ?", [
        timing.finishedAt,
        timing.durationMs,
        this.deployId,
      ]);
      await this.broadcast("deploy_finished", { action: fields.action, url: fields.url, stepCount, ...timing });
    });
    await this.flush();
    return timing;
  }

  /**
   * The deploy failed: the step that was running (if any) is marked failed with no finish time, the deploy is recorded as
   * failed, and deploy_failed names the step with the error's code and message; all frames are drained. Never throws,
   * so the original error is what the request answers with.
   */
  async deployFailed(error: unknown, failedMs: number): Promise<void> {
    const pending = [...this.running.values()].sort((a, b) => b.stepOrder - a.stepOrder);
    // A step begun but never given its start (its hook threw first) still gets one, so its queued write can run.
    for (const step of pending) this.markStarted(step, failedMs);
    const failed = pending[0] ?? null;
    this.running.clear();
    const startMs = this.deployStartedMs ?? failedMs;
    const failedAt = iso(Math.max(failedMs, startMs));
    const durationMs = Math.max(failedMs, startMs) - startMs;
    const failure = sandboxDeployErrorOf(error);
    this.enqueue(async () => {
      for (const step of pending) {
        await this.write(`step ${step.stepOrder} (${step.stepName})'s failure`, "UPDATE deployment_steps SET status = 'failed' WHERE step_id = ?", [
          step.stepId,
        ]);
      }
      await this.write(
        "the deploy's failure",
        "UPDATE sandbox_deploys SET status = 'failed', failed_at = ?, duration_ms = ?, error_code = ?, failed_step = ? WHERE deploy_id = ?",
        [failedAt, durationMs, failure.code, failed?.stepName ?? null, this.deployId],
      );
      await this.broadcast("deploy_failed", {
        stepOrder: failed?.stepOrder ?? null,
        stepName: failed?.stepName ?? null,
        failedStep: failed ? { stepOrder: failed.stepOrder, stepName: failed.stepName, resourceKind: failed.resourceKind, startedAt: failed.startedAt } : null,
        error: failure,
        startedAt: iso(startMs),
        failedAt,
        durationMs,
      });
    });
    await this.flush();
  }
}

interface SandboxDeployStepRecord {
  stepOrder: number;
  stepName: string;
  resourceKind: string;
  resourceName: string;
  action: string;
  status: string;
  summary: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface SandboxLastDeploy {
  deployId: string;
  /** From the deploy's sandbox_deploys row; for steps with no such row: failed when a step failed, else running. */
  status: "succeeded" | "failed" | "running";
  startedAt: string | null;
  finishedAt: string | null;
  failedAt: string | null;
  durationMs: number | null;
  /** The failed deploy's error code (as its deploy_failed frame carried it), else null. */
  errorCode: string | null;
  steps: SandboxDeployStepRecord[];
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asStatus(value: unknown): SandboxLastDeploy["status"] | null {
  return value === "succeeded" || value === "failed" || value === "running" ? value : null;
}

/**
 * The project's latest sandbox deploy with its steps and times. Rows written before the times existed read as null; a
 * database the timing columns could not be added to yet reads as no deploy (logged), never as an error.
 */
export async function loadSandboxLastDeploy(db: D1Like, project: string): Promise<SandboxLastDeploy | null> {
  try {
    return await readSandboxLastDeploy(db, project);
  } catch (error) {
    console.error(`sandbox deploy read for ${project} failed:`, error instanceof Error ? error.message : error);
    return null;
  }
}

async function readSandboxLastDeploy(db: D1Like, project: string): Promise<SandboxLastDeploy | null> {
  // deployment_steps_project_env_idx (project_id, env_name, created_at) serves this.
  const latest = await db
    .prepare(
      `SELECT deploy_id FROM deployment_steps
       WHERE project_id = ? AND env_name = ? AND deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\'
       ORDER BY created_at DESC, deploy_id DESC
       LIMIT 1`,
    )
    .bind(project, SANDBOX_DEPLOY_ENV_NAME)
    .first<{ deploy_id: string }>();
  if (!latest) return null;
  const deployId = latest.deploy_id;

  const rows = await db
    .prepare(
      `SELECT step_order, step_name, resource_kind, resource_name, action, status, summary, started_at, finished_at, duration_ms
       FROM deployment_steps
       WHERE deploy_id = ? AND project_id = ?
       ORDER BY step_order ASC`,
    )
    .bind(deployId, project)
    .all<{
      step_order: number;
      step_name: string;
      resource_kind: string;
      resource_name: string;
      action: string;
      status: string;
      summary: string;
      started_at: string | null;
      finished_at: string | null;
      duration_ms: number | null;
    }>();
  const steps: SandboxDeployStepRecord[] = (rows.results ?? []).map((r) => ({
    stepOrder: Number(r.step_order),
    stepName: r.step_name,
    resourceKind: r.resource_kind,
    resourceName: r.resource_name,
    action: r.action,
    status: r.status,
    summary: r.summary,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
    durationMs: nullableNumber(r.duration_ms),
  }));

  const record = await db
    .prepare(
      `SELECT status, started_at, finished_at, failed_at, duration_ms, error_code
       FROM sandbox_deploys
       WHERE deploy_id = ? AND project_id = ?
       LIMIT 1`,
    )
    .bind(deployId, project)
    .first<{
      status: string;
      started_at: string;
      finished_at: string | null;
      failed_at: string | null;
      duration_ms: number | null;
      error_code: string | null;
    }>();

  const recordedStatus = asStatus(record?.status);
  if (record && recordedStatus) {
    return {
      deployId,
      status: recordedStatus,
      startedAt: record.started_at ?? null,
      finishedAt: recordedStatus === "succeeded" ? (record.finished_at ?? null) : null,
      failedAt: recordedStatus === "failed" ? (record.failed_at ?? null) : null,
      durationMs: recordedStatus === "running" ? null : nullableNumber(record.duration_ms),
      errorCode: recordedStatus === "failed" ? (record.error_code ?? null) : null,
      steps,
    };
  }
  return {
    deployId,
    status: steps.some((s) => s.status === "failed") ? "failed" : "running",
    startedAt: steps[0]?.startedAt ?? null,
    finishedAt: null,
    failedAt: null,
    durationMs: null,
    errorCode: null,
    steps,
  };
}
