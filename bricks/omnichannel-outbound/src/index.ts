import { NotConfiguredError, SEND_TO_EMPTY, SEND_TO_EMPTY_COPY, sendMessageFromStep } from "@tangebricks/sdk";
import type { D1Like, DeliveryAdapter, ExecutionContext } from "@tangebricks/sdk";
import { CHANNEL_CREDENTIALS_KEY_ENV, MessageDispatcherService } from "./dispatcher.ts";
import type { OutboundTemplate } from "./dispatcher.ts";
export * from "./dispatcher.ts";
export * from "./outbox.ts";
export * from "./cloudflare-email.ts";
export * from "./routes.ts";

/**
 * The `omnichannel-outbound.send_message` workflow node as assembled. Story 3.3: the assembled app has the built-in
 * outbox, so a workspace email channel with provider "outbox" works here with no adapter (stored, `delivered: false`).
 * Any other provider still fails NOT_CONFIGURED (story 0.9, B11): the node never reports a message as dispatched that
 * was not. A context without the run's workspace and its `DB` binding cannot send at all and fails NOT_CONFIGURED too.
 * An app with real adapters builds its executor with `createSendOutboundMessageExecutor({ adapters })`.
 */
export async function executeSendOutboundMessage(
  ctx: {
    readonly nodeId: string;
    readonly data: Readonly<Record<string, unknown>>;
    readonly inputs: Readonly<Record<string, unknown>>;
  } & Partial<Pick<ExecutionContext, "workspaceId" | "secret" | "binding">>,
): Promise<Record<string, unknown>> {
  const inputChannel = (ctx.inputs.in as { channel?: unknown } | undefined)?.channel;
  const channel =
    typeof inputChannel === "string" && inputChannel.length > 0 ? inputChannel : typeof ctx.data.channel === "string" ? ctx.data.channel : "email";
  // The default node has no adapters: only email through the built-in outbox can send, so any other channel answers
  // NOT_CONFIGURED before its input is read, as it did before the outbox existed.
  if (channel !== "email" || typeof ctx.workspaceId !== "string" || typeof ctx.binding !== "function" || typeof ctx.secret !== "function") {
    throw new NotConfiguredError(
      `omnichannel-outbound.send_message (${ctx.nodeId}): no delivery adapter is configured for ${channel}; the message was not dispatched.`,
    );
  }
  return createSendOutboundMessageExecutor({ adapters: {} })(
    ctx as Pick<ExecutionContext, "nodeId" | "workspaceId" | "data" | "inputs" | "secret" | "binding">,
  );
}

export interface SendOutboundMessageExecutorOptions {
  /** One adapter per provider string, as for the routes. May be empty: the built-in outbox (provider "outbox") needs none. */
  adapters: Readonly<Record<string, DeliveryAdapter>>;
  /** Waits between retries. Tests only. */
  sleep?: (ms: number) => Promise<void>;
  /** `PX_ENVIRONMENT`: in production a test-only mock adapter is never used. */
  environment?: string;
}

/**
 * The node declares the secret (manifest `nodes[].secrets`), so the runtime hands it over when the host set it. A host
 * that did not set it gets undefined (channels with credentials then answer NOT_CONFIGURED); any other refusal, such
 * as an undeclared secret, is a wiring bug and is thrown, never hidden.
 */
function optionalSecret(ctx: Pick<ExecutionContext, "secret">, name: string): string | undefined {
  try {
    return ctx.secret(name);
  } catch (error) {
    if (error instanceof Error && /was not provided/.test(error.message)) return undefined;
    throw error;
  }
}

/**
 * Story 2.4: the send node over the same dispatcher path as `POST /messages/send` (verified sender, one recipient, no
 * header break, retries, `sent` only with a provider id) in the run's verified workspace. The message comes from the
 * `in` port: `{ recipient, body?, subject?, template?, channel? }`; the node's `channel` setting is the default channel.
 * Story 9.13: the node's `to`, `subject` and `body` settings, where they hold text, fill the recipient, subject and body
 * over the input's (`sendMessageFromStep` in @tangebricks/sdk); empty settings leave the input's message as it was.
 * A refusal or a failed delivery throws, so a run never records a message as dispatched that was not.
 */
export function createSendOutboundMessageExecutor(options: SendOutboundMessageExecutorOptions) {
  if (!options || !options.adapters)
    throw new NotConfiguredError("createSendOutboundMessageExecutor needs an adapters map (it may be empty: the outbox is built in)");
  return async (ctx: Pick<ExecutionContext, "nodeId" | "workspaceId" | "data" | "inputs" | "secret" | "binding">): Promise<Record<string, unknown>> => {
    // Story 9.13: with any of Send to (`to`), Subject and Message (`body`) set, the recipient is Send to's alone; an empty
    // Send to fails here, before anything is sent.
    const read = sendMessageFromStep(ctx.data, ctx.inputs.in);
    if (!read.ok && read.code === SEND_TO_EMPTY)
      throw new Error(`omnichannel-outbound.send_message (${ctx.nodeId}): ${SEND_TO_EMPTY}: ${SEND_TO_EMPTY_COPY.why}`);
    const input = read.ok ? read.message : {};
    const channel =
      typeof input.channel === "string" && input.channel.length > 0 ? input.channel : typeof ctx.data.channel === "string" ? ctx.data.channel : "email";
    if (typeof input.recipient !== "string")
      throw new Error(`omnichannel-outbound.send_message (${ctx.nodeId}): a recipient is required (the "to" setting or the input's "recipient")`);
    const service = new MessageDispatcherService(ctx.binding<D1Like>("DB"), {
      adapters: options.adapters,
      credentialsKey: optionalSecret(ctx, CHANNEL_CREDENTIALS_KEY_ENV),
      ...(options.environment !== undefined ? { environment: options.environment } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    const result = await service.sendMessage(ctx.workspaceId, channel, {
      recipient: input.recipient,
      ...(typeof input.body === "string" ? { body: input.body } : {}),
      ...(typeof input.subject === "string" ? { subject: input.subject } : {}),
      ...(input.template && typeof input.template === "object" ? { template: input.template as OutboundTemplate } : {}),
      // Only a channel an owner/admin opened to workflows (workflowSendAllowed) sends for a run.
      viaWorkflow: true,
    });
    if (!result.ok) {
      if (result.errorCode === "NOT_CONFIGURED")
        throw new NotConfiguredError(`omnichannel-outbound.send_message (${ctx.nodeId}): ${result.error.replace(/^NOT_CONFIGURED: /, "")}`);
      throw new Error(`omnichannel-outbound.send_message (${ctx.nodeId}): ${result.errorCode ?? "REFUSED"}: ${result.error}`);
    }
    const dispatch = result.dispatch;
    if (dispatch.status !== "sent") {
      throw new Error(
        `omnichannel-outbound.send_message (${ctx.nodeId}): delivery failed (${dispatch.error_text ?? "unknown"}) after ${dispatch.attempts} attempt(s); dispatch ${dispatch.id}`,
      );
    }
    return {
      out: {
        dispatched: true,
        dispatchId: dispatch.id,
        externalId: dispatch.external_id,
        attempts: dispatch.attempts,
        // Story 3.3: through the outbox the message is stored, not delivered.
        ...(result.outbox ? { delivered: false, note: result.outbox.note } : {}),
      },
    };
  };
}
