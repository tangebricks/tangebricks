/**
 * Story 9.13 (J2): Send message (omnichannel-outbound.send_message) can take its message from its own settings, which
 * the canvas inspector fills with text or with data from earlier steps. The brick's executor and Studio's test-mode
 * preview (packages/runtime dry-run.ts) both read the message through this one function, so they agree on it.
 *
 * - A step with none of Send to, Subject and Message set sends its input (the `in` port's message), as before.
 * - A step with any of them set takes its recipient from Send to only, never from the input: Send to is often a pill
 *   on data a caller sent (a webhook body), and a pill that resolves to null, nothing or an object must not let that
 *   caller's own `recipient` field choose who gets the owner's message. Such a step fails with SEND_TO_EMPTY and sends
 *   nothing. Its Message, where it holds text, replaces the input's body and template; its channel setting, where it
 *   holds text, replaces the input's channel.
 */

/** The step setting that fills each message field: the inspector's "Send to" is `to`. */
export const SEND_MESSAGE_SETTINGS = { recipient: "to", subject: "subject", body: "body" } as const;

/** The code a step fails with when it uses its settings and Send to resolves to no text. */
export const SEND_TO_EMPTY = "SEND_TO_EMPTY";

/** What the executor and the test preview say when Send to resolves to no text (Studio shows its own copy for it). */
export const SEND_TO_EMPTY_COPY = {
  why: "Send to is empty: it resolved to no address, so there is no one to send to and nothing was sent.",
  whatToDo: "Fill in Send to with an address, or pick a field from an earlier step that holds one.",
} as const;

export type SendMessageFromStep =
  | { ok: true; message: Record<string, unknown> }
  /** NO_MESSAGE: no setting is set and the input is not an object. SEND_TO_EMPTY: settings are used, Send to holds no text. */
  | { ok: false; code: "NO_MESSAGE" | typeof SEND_TO_EMPTY };

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Text, after its expressions are resolved: a non-blank string, or a number or boolean as a string. */
function asText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** The message a Send message step sends, from its (resolved) settings and its input. */
export function sendMessageFromStep(data: Readonly<Record<string, unknown>>, input: unknown): SendMessageFromStep {
  const usesSettings = Object.values(SEND_MESSAGE_SETTINGS).some((key) => data[key] !== undefined);
  if (!usesSettings) return isPlainObject(input) ? { ok: true, message: { ...input } } : { ok: false, code: "NO_MESSAGE" };

  const recipient = data[SEND_MESSAGE_SETTINGS.recipient];
  if (typeof recipient !== "string" || recipient.trim().length === 0) return { ok: false, code: SEND_TO_EMPTY };

  const message: Record<string, unknown> = { ...(isPlainObject(input) ? input : {}), recipient };
  const subject = asText(data[SEND_MESSAGE_SETTINGS.subject]);
  if (subject !== undefined) message.subject = subject;
  const body = asText(data[SEND_MESSAGE_SETTINGS.body]);
  if (body !== undefined) {
    message.body = body;
    delete message.template;
  }
  const channel = asText(data.channel);
  if (channel !== undefined) message.channel = channel;
  return { ok: true, message };
}
