// Story 8.3 (AD-8): Inbox events have one emit point.
//
// `emitInboxEvent` is the only producer of `inbox` frames. Every write of a proposal (created, accepted, partially
// accepted, rejected) or an approval request (created, approved, rejected, consumed, released, expired) calls it, and it
// sends one frame on the project's WebSocket through the Blueprint DO:
//
//   { type: "inbox", project, kind, id, event, title?, risk?, at }
//
// The frame carries ids, the event, the item's plain title (a proposal's plain summary, an approval's one-line action)
// and its risk level only: never diff contents, ops, SQL or secrets (AD-8's payload rule). Story 12.7: the DO also
// starts a web push for a created item (push/send.ts), whose payload is narrower still (push/payload.ts).
// Delivery is best effort: a failure is logged and never fails the write that emitted it.

type InboxEventKind = "proposal" | "approval";
export type InboxEventName = "created" | "updated" | "decided" | "expired";
type InboxRiskLevel = "risky" | "normal";

export interface InboxEventInput {
  kind: InboxEventKind;
  id: string;
  event: InboxEventName;
  /** The item's plain title: a proposal's plain summary, or an approval request's one-line action. */
  title?: string | null;
  /** The item's risk level (AD-9), never its reasons. */
  risk?: InboxRiskLevel | null;
}

export interface InboxFrame {
  type: "inbox";
  project: string;
  kind: InboxEventKind;
  id: string;
  event: InboxEventName;
  title?: string;
  risk?: InboxRiskLevel;
  at: string;
}

/**
 * A worker-side target: the project's Blueprint DO, reached through its namespace. With `waitUntil` (the request's
 * execution context), delivery runs after the response instead of holding the request path (review fix 2).
 */
export interface InboxDoTarget {
  BLUEPRINT_DO: DurableObjectNamespace;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** A DO-side target: the Blueprint DO itself, which hands the frame to its own sockets for the project. */
export interface InboxSocketTarget {
  inboxSockets(project: string): Iterable<WebSocket>;
  /** Story 12.7: told of each frame after it is delivered (the DO starts a push for a created item). Never awaited. */
  inboxFrameSent?(frame: InboxFrame): void;
}

export type InboxTarget = InboxDoTarget | InboxSocketTarget;

const KINDS: readonly InboxEventKind[] = ["proposal", "approval"];
const EVENTS: readonly InboxEventName[] = ["created", "updated", "decided", "expired"];
const RISKS: readonly InboxRiskLevel[] = ["risky", "normal"];
/** A title is one plain line; anything longer is cut, so a frame never grows with the item. */
const TITLE_MAX = 200;

function plainTitle(title: unknown): string | undefined {
  if (typeof title !== "string") return undefined;
  const line = title.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/**
 * The frame for one event, keeping only the fields AD-8 allows. Also reads a frame posted to the DO's
 * `/inbox-broadcast` route, so nothing else a caller adds can reach a socket. Null when a required field is invalid.
 */
export function inboxFrameOf(project: string, input: Partial<Record<keyof InboxEventInput | "at", unknown>>, now: Date = new Date()): InboxFrame | null {
  const kind = KINDS.find((k) => k === input.kind);
  const event = EVENTS.find((e) => e === input.event);
  const id = typeof input.id === "string" && input.id.trim().length > 0 ? input.id.trim() : null;
  if (!kind || !event || !id || !project) return null;
  const title = plainTitle(input.title);
  const risk = RISKS.find((r) => r === input.risk);
  const at = typeof input.at === "string" && !Number.isNaN(Date.parse(input.at)) ? new Date(Date.parse(input.at)).toISOString() : now.toISOString();
  return { type: "inbox", project, kind, id, event, ...(title ? { title } : {}), ...(risk ? { risk } : {}), at };
}

/** Sends a frame to the given sockets; a closed socket is skipped. Returns how many sockets took it. */
export function deliverInboxFrame(sockets: Iterable<WebSocket>, frame: InboxFrame): number {
  const payload = JSON.stringify(frame);
  let delivered = 0;
  for (const ws of sockets) {
    try {
      ws.send(payload);
      delivered += 1;
    } catch {
      // A closing socket: its client reconnects and refetches.
    }
  }
  return delivered;
}

function isSocketTarget(target: InboxTarget): target is InboxSocketTarget {
  return typeof (target as InboxSocketTarget).inboxSockets === "function";
}

/**
 * AD-8: the one emit point for Inbox events. Sends an `inbox` frame to the project's sockets only. Never throws: a
 * failure is logged, and the write that emitted it stands.
 */
export async function emitInboxEvent(target: InboxTarget | null | undefined, project: string, input: InboxEventInput): Promise<void> {
  try {
    if (!target) return;
    const frame = inboxFrameOf(project, input);
    if (!frame) {
      console.error("inbox event not sent: invalid event", { kind: input.kind, event: input.event });
      return;
    }
    if (isSocketTarget(target)) {
      deliverInboxFrame(target.inboxSockets(project), frame);
      target.inboxFrameSent?.(frame);
      return;
    }
    const delivery = postToDo(target, project, frame);
    if (target.waitUntil) {
      target.waitUntil(delivery);
      return;
    }
    await delivery;
  } catch (error) {
    console.error("inbox event not delivered:", error instanceof Error ? error.message : error);
  }
}

/** Posts the frame to the project's DO; resolves either way (a failure is logged). */
async function postToDo(target: InboxDoTarget, project: string, frame: InboxFrame): Promise<void> {
  try {
    const stub = target.BLUEPRINT_DO.get(target.BLUEPRINT_DO.idFromName(project));
    const res = await stub.fetch(`http://blueprint-do/inbox-broadcast?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(frame),
    });
    if (!res.ok) console.error("inbox event not delivered:", res.status);
    // Drain the body so the stub's response is released.
    await res.body?.cancel().catch(() => {});
  } catch (error) {
    console.error("inbox event not delivered:", error instanceof Error ? error.message : error);
  }
}

/**
 * The worker-side target of a request: its env's Blueprint DO and, when the request has one, its execution context's
 * `waitUntil` (Hono throws on `executionCtx` when there is none, as in tests that call `app.fetch(req, env)`).
 */
export function inboxTargetOf(c: { env: { BLUEPRINT_DO: DurableObjectNamespace } }): InboxDoTarget {
  let waitUntil: InboxDoTarget["waitUntil"];
  try {
    const ctx = (c as unknown as { executionCtx?: { waitUntil(promise: Promise<unknown>): void } }).executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") waitUntil = (promise) => ctx.waitUntil(promise);
  } catch {
    waitUntil = undefined;
  }
  return { BLUEPRINT_DO: c.env.BLUEPRINT_DO, ...(waitUntil ? { waitUntil } : {}) };
}

const APPROVAL_ACTION_TITLES: Record<string, (env: string | null, target: string | null) => string> = {
  deploy: (env) => (env ? `Deploy to ${env}` : "Deploy"),
  promote: (env) => (env ? `Promote to ${env}` : "Promote"),
  rollback: (env) => (env ? `Roll back ${env}` : "Roll back"),
  revert: (_env, target) => (target && /^\d+$/.test(target) ? `Revert to revision ${target}` : "Revert the blueprint"),
  sandbox_deploy: () => "Deploy the sandbox",
  promote_to_byoc: () => "Move the sandbox to your Cloudflare account",
  import: () => "Import a blueprint over this project",
};

/** An approval request's one-line action, as its Inbox event carries it (no summary contents). */
export function approvalInboxTitle(action: string, env: string | null, target: string | null): string {
  const title = APPROVAL_ACTION_TITLES[action];
  return title ? title(env, target) : action.replace(/_/g, " ");
}
