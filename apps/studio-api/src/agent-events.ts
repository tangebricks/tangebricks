// Story 11.24 (AD-7, AD-8 style): the agent-connected frame has one emit point.
//
// `emitAgentConnected` is the only producer of `agent-connected` frames. `resolveStudioCaller` calls it once per project
// token: when the token's first use is recorded (its last_used_at goes from null to set, and the conditional UPDATE
// changed the row). It sends one frame on the token's project's WebSocket through the Blueprint DO:
//
//   { type: "agent-connected", project, id, name, invalidate: [["o", orgId, "agents", projectId]] }
//
// `id` is the token id, `name` the agent's client name as one plain line, and `invalidate` the Agents list's query key
// (studio-web's `['o', orgId, 'agents', projectId]`). Nothing else: no scopes, user, token or hash. Org-wide tokens are
// refused before their use is recorded, so they send nothing. The frame goes when the token resolves, before the route
// checks it (as last_used_at is written), so a first call the route then refuses still counts as connecting. Delivery is
// best effort and bounded: it waits at most DELIVERY_WAIT_MS on the auth path, and a failure is logged and never fails
// the call that emitted it.

export interface AgentConnectedInput {
  orgId: string;
  /** The token id. */
  id: string;
  /** The agent's client name. */
  name: string;
}

export interface AgentConnectedFrame {
  type: "agent-connected";
  project: string;
  id: string;
  name: string;
  invalidate: [["o", string, "agents", string]];
}

/** A worker-side target: the project's Blueprint DO, reached through its namespace (absent in some test envs). */
export interface AgentEventTarget {
  BLUEPRINT_DO?: DurableObjectNamespace;
}

/** The longest the first call of a token waits on the DO; after that the frame is left to arrive (or not) on its own. */
const DELIVERY_WAIT_MS = 1_000;

/** A name is one plain line; anything longer is cut, so a frame never grows with what a client sent. */
const NAME_MAX = 120;

function plainLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const line = value.replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The frame for one first connection, keeping only the allowed fields. Also reads a body posted to the DO's
 * `/agent-broadcast` route, so nothing else a caller adds can reach a socket. Null when a required field is invalid.
 */
export function agentConnectedFrameOf(project: string, input: Partial<Record<keyof AgentConnectedInput, unknown>>): AgentConnectedFrame | null {
  const id = plainLine(input.id, 200);
  const orgId = plainLine(input.orgId, 200);
  const name = plainLine(input.name, NAME_MAX);
  if (!project || !id || !orgId || !name) return null;
  return { type: "agent-connected", project, id, name, invalidate: [["o", orgId, "agents", project]] };
}

/** The body the worker posts to the DO: the frame's inputs, not the frame, so the DO rebuilds it from allowed fields. */
function bodyOf(frame: AgentConnectedFrame): AgentConnectedInput {
  return { orgId: frame.invalidate[0][1], id: frame.id, name: frame.name };
}

/** Sends a frame to the given sockets; a closed socket is skipped. Returns how many sockets took it. */
export function deliverAgentFrame(sockets: Iterable<WebSocket>, frame: AgentConnectedFrame): number {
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

/** The one emit point for agent-connected frames. Sends to the project's sockets only. Never throws. */
export async function emitAgentConnected(target: AgentEventTarget | null | undefined, project: string, input: AgentConnectedInput): Promise<void> {
  try {
    if (!target?.BLUEPRINT_DO) return;
    const frame = agentConnectedFrameOf(project, input);
    if (!frame) {
      console.error("agent-connected frame not sent: invalid input");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"slow">((resolve) => {
      timer = setTimeout(() => resolve("slow"), DELIVERY_WAIT_MS);
    });
    const outcome = await Promise.race([postFrame(target.BLUEPRINT_DO, project, frame), waited]);
    clearTimeout(timer);
    if (outcome === "slow") console.error("agent-connected frame not confirmed within", DELIVERY_WAIT_MS, "ms");
  } catch (error) {
    console.error("agent-connected frame not delivered:", error instanceof Error ? error.message : error);
  }
}

/** Posts the frame's inputs to the project's DO; resolves either way (a failure is logged). */
async function postFrame(namespace: DurableObjectNamespace, project: string, frame: AgentConnectedFrame): Promise<"sent"> {
  try {
    const stub = namespace.get(namespace.idFromName(project));
    const res = await stub.fetch(`http://blueprint-do/agent-broadcast?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bodyOf(frame)),
    });
    if (!res.ok) console.error("agent-connected frame not delivered:", res.status);
    // Drain the body so the stub's response is released.
    await res.body?.cancel().catch(() => {});
  } catch (error) {
    console.error("agent-connected frame not delivered:", error instanceof Error ? error.message : error);
  }
  return "sent";
}
