import { NotConfiguredError, findWorkspaceState, parseEntities } from "@tangebricks/sdk";
import type { D1Like, ExecutionContext } from "@tangebricks/sdk";
import { entityRecords } from "./records.ts";
import type { EntityRoutesOptions } from "./routes.ts";

type StepContext = Pick<ExecutionContext, "nodeId" | "workspaceId" | "idempotencyKey" | "data" | "inputs" | "binding">;

const STEP = "dynamic-entities.create_record";

/** A refusal the same input always gets, so the Workflow engine does not repeat the step. */
class StepRefusedError extends Error {
  readonly retryable = false;
  constructor(nodeId: string, code: string, message: string) {
    super(`${STEP} (${nodeId}): ${code}: ${message}`);
    this.name = "StepRefusedError";
  }
}

/** The id of the one record a step makes: the same workspace and idempotency key always give the same UUID. */
async function recordId(workspaceId: string, idempotencyKey: string): Promise<string> {
  const text = JSON.stringify([STEP, workspaceId, idempotencyKey]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).slice(0, 16);
  // Version 8 (made by the application), RFC 9562 variant.
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The `create_record` workflow step for an app's declared entities (its `src/entities.json`). It checks and stores the
 * record on its input as `POST /api/<entity>` does, in the run's own workspace, once per step of a run: the runtime's
 * idempotency key (run and step) decides the record's id, so a repeated step finds the record it already made. An
 * entity that is not declared, or a record that does not pass, fails the step and writes nothing.
 *
 * A run has no signed-in user, so no person's role is asked: whoever may define the app's workflows decides what is
 * written, as with `credit-wallet.debit`. The workspace is never taken from the input.
 */
export function createEntityRecordExecutor(options: EntityRoutesOptions) {
  const parsed = parseEntities(options.entities);
  if (!parsed.ok) throw new Error(`invalid entity declaration: ${parsed.errors.join("; ")}`);
  const byName = new Map(parsed.entities.map((entity) => [entity.name, entityRecords(entity)]));
  return async (ctx: StepContext): Promise<Record<string, unknown>> => {
    const { workspaceId, idempotencyKey } = ctx;
    if (typeof workspaceId !== "string" || workspaceId.length === 0)
      throw new StepRefusedError(ctx.nodeId, "NO_WORKSPACE", "the run has no verified workspace; nothing was created");
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0)
      throw new StepRefusedError(ctx.nodeId, "NO_IDEMPOTENCY_KEY", "the run gave no key to create the record once; nothing was created");
    const name = ctx.data.entity;
    const records = typeof name === "string" ? byName.get(name) : undefined;
    if (!records) {
      const wanted = typeof name === "string" && name !== "" ? `this app declares no entity "${name}"` : 'the "entity" setting is empty';
      throw new StepRefusedError(ctx.nodeId, "UNKNOWN_ENTITY", `${wanted} (declared: ${[...byName.keys()].join(", ") || "none"}); nothing was created`);
    }
    const db = ctx.binding<D1Like>("DB");
    // The routes stop at the workspace guard for a workspace that is gone or suspended; a run may outlive its workspace.
    const workspace = await findWorkspaceState(db, workspaceId);
    if (!workspace || workspace.suspended)
      throw new StepRefusedError(
        ctx.nodeId,
        workspace ? "WORKSPACE_SUSPENDED" : "NO_WORKSPACE",
        `the run's workspace ${workspace ? "is suspended" : "does not exist"}; nothing was created`,
      );
    const created = await records.create(db, workspaceId, ctx.inputs.in, await recordId(workspaceId, idempotencyKey));
    if (!created.ok) throw new StepRefusedError(ctx.nodeId, "VALIDATION_ERROR", `${created.message}; no ${String(name)} record was created`);
    return { out: { entity: name, created: true, record: created.item } };
  };
}

/** The step without an app's declarations: there is no table to write to, so it fails instead of reporting a record. */
export async function executeEntityCreateRecord(ctx: Pick<ExecutionContext, "nodeId">): Promise<Record<string, unknown>> {
  throw new NotConfiguredError(
    `${STEP} (${ctx.nodeId}): no declared entities were given to this step, so no record was created. Wire createEntityRecordExecutor({ entities }).`,
  );
}
