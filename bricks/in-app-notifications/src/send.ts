import { z } from "zod";
import { findWorkspaceState, scoped } from "@tangebricks/sdk";
import type { D1Like, ExecutionContext } from "@tangebricks/sdk";
import { NotificationService } from "./notifications.ts";
import type { CreateOnceResult } from "./notifications.ts";

// Sending one notification to a member of a workspace: shared by `POST /notifications` and the workflow step.

export const CreateNotificationSchema = z.object({
  userId: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(255),
  body: z.string().min(1).max(1024),
  type: z.enum(["info", "success", "warning", "error", "action_required"]).optional(),
  actionUrl: z.string().max(512).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type SendResult = CreateOnceResult | { status: "not_a_member" };

/**
 * Stores a notification for a member of the workspace. The caller passes the verified workspace. With `onceKey` it is
 * stored once per key in that workspace.
 */
export async function sendToMember(
  db: D1Like,
  workspaceId: string,
  message: z.infer<typeof CreateNotificationSchema> & { userId: string },
  onceKey?: string,
): Promise<SendResult> {
  // Membership lives in the workspace-context brick's table. If it cannot be read the target is not proven to be a
  // member, so the call is refused (fail closed).
  let isMember = false;
  try {
    isMember = Boolean(await scoped(db, workspaceId).first<{ user_id: string }>("mw_members", "user_id = ?", [message.userId]));
  } catch {
    isMember = false;
  }
  if (!isMember) return { status: "not_a_member" };
  const service = new NotificationService(db);
  const input = { ...message, workspaceId };
  return onceKey === undefined ? { status: "created", notification: await service.create(input) } : service.createOnce(input, onceKey);
}

const STEP = "in-app-notifications.send";

/** What the step takes: a recipient always, and the table's own limits, so that a bad value is named and not repeated. */
const StepInputSchema = CreateNotificationSchema.required({ userId: true }).extend({
  title: z
    .string()
    .max(255)
    .refine((title) => title.trim() !== "", "must not be empty"),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((metadata) => JSON.stringify(metadata).length <= 2048, "must be at most 2048 characters as JSON")
    .optional(),
});

/** One key per step of a run. Hashed, because step ids can be longer than the column; the prefix keeps it apart from callers' keys. */
async function onceKey(idempotencyKey: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(idempotencyKey)));
  return `workflow:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A refusal the same input always gets, so the Workflow engine does not repeat the step. */
class StepRefusedError extends Error {
  readonly retryable = false;
  constructor(nodeId: string, code: string, message: string) {
    super(`${STEP} (${nodeId}): ${code}: ${message}; nothing was sent`);
    this.name = "StepRefusedError";
  }
}

/**
 * The `send` workflow step: stores the notification on its input (`{ userId, title, body, type?, actionUrl?, metadata? }`)
 * as `POST /notifications` does, for a member of the run's own workspace, once per step of a run.
 *
 * A run has no signed-in user, so no person's role is asked and `userId` is required: whoever may define the app's
 * workflows decides who is notified, as with `credit-wallet.debit`. The workspace is never taken from the input.
 */
export function createSendInAppNotificationExecutor() {
  return async (ctx: Pick<ExecutionContext, "nodeId" | "workspaceId" | "idempotencyKey" | "inputs" | "binding">): Promise<Record<string, unknown>> => {
    const { workspaceId, idempotencyKey } = ctx;
    if (typeof workspaceId !== "string" || workspaceId.length === 0)
      throw new StepRefusedError(ctx.nodeId, "NO_WORKSPACE", "the run has no verified workspace");
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0)
      throw new StepRefusedError(ctx.nodeId, "NO_IDEMPOTENCY_KEY", "the run gave no key to send the notification once");
    const parsed = StepInputSchema.safeParse(ctx.inputs.in);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      throw new StepRefusedError(ctx.nodeId, "VALIDATION_ERROR", issues);
    }
    const db = ctx.binding<D1Like>("DB");
    // The route stops at the workspace guard for a suspended workspace; one that is gone has no members either.
    if ((await findWorkspaceState(db, workspaceId))?.suspended)
      throw new StepRefusedError(ctx.nodeId, "WORKSPACE_SUSPENDED", "the run's workspace is suspended");
    const sent = await sendToMember(db, workspaceId, parsed.data, await onceKey(idempotencyKey));
    if (sent.status === "not_a_member") throw new StepRefusedError(ctx.nodeId, "NOT_A_MEMBER", "userId is not a member of the run's workspace");
    if (sent.status === "key_reused")
      throw new StepRefusedError(ctx.nodeId, "IDEMPOTENCY_KEY_REUSED", "this step of the run already sent a different notification");
    return { out: { delivered: true, notification: sent.notification } };
  };
}

export const executeSendInAppNotification = createSendInAppNotificationExecutor();
