// Story 14.15: what Studio's MCP endpoint takes as a message and how it answers one it refuses, as the protocol says
// (modelcontextprotocol.io, "Messages" and "Streamable HTTP"): a request has a string or number id; a message without one is
// a notification, which gets no answer; an error's code is an integer.

/** JSON-RPC's code for a request the server does not take. Studio's own code is in `data.code`. */
const INVALID_REQUEST = -32600;

type Id = string | number;
export type RpcMessage = { ok: true; id: Id; method: string; params: Record<string, unknown> } | { ok: false; response: Response };

const refuse = (message: string): RpcMessage => ({
  ok: false,
  response: Response.json({ jsonrpc: "2.0", error: { code: INVALID_REQUEST, message } }, { status: 400 }),
});

/** Reads one request. A notification or an answer is accepted with 202; anything else without an id is refused and never run. */
export function readRpcMessage(message: unknown): RpcMessage {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return refuse("Send one JSON-RPC message, not a list. Nothing was run.");
  const { id, method, params } = message as Record<string, unknown>;
  const answer = method === undefined && ("result" in message || "error" in message);
  if (answer || (typeof method === "string" && method.startsWith("notifications/") && !("id" in message))) {
    return { ok: false, response: new Response(null, { status: 202 }) };
  }
  if (typeof id !== "string" && typeof id !== "number")
    return refuse("This message has no id, so nothing was run. Send it again with an id that is a string or a number.");
  if (typeof method !== "string") return refuse("This message names no method. Nothing was run.");
  return { ok: true, id, method, params: typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {} };
}

/** The body for a refusal of Studio's own, such as FORBIDDEN_PROJECT: its text code and whatever else it says are in `data`. */
export const refusedCall = (id: Id, error: { code: string; message: string }) => ({
  jsonrpc: "2.0",
  id,
  error: { code: INVALID_REQUEST, message: error.message, data: error },
});
