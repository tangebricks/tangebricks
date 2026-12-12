// Story 9.2: the test mode for brick actions. Studio has no executor for brick actions (story 0.9: each is wired to the
// NOT_CONFIGURED executor), so a test of a brick step cannot run it. In test mode that executor is swapped, for one
// request, for a dry executor: it checks the step's resolved settings and inputs and returns what the step would do,
// marked `sent: false` and `mode: "dry"`. It never calls the brick, a provider, a secret, a binding or a connection.
// Only the host chooses test mode (through runtime options); a signed request body cannot ask for it. Real runs are
// unchanged and still fail NOT_CONFIGURED.

import type { BrickManifest, ExecutionContext, Executor, Executors, Registry } from "@tangebricks/sdk";
import { SEND_TO_EMPTY, SEND_TO_EMPTY_COPY, sendMessageFromStep } from "@tangebricks/sdk";
import { isNotConfiguredExecutor } from "./not-configured-executor.ts";

/** Said with every dry result: nothing was sent. */
export const DRY_RUN_NOTE = "Not sent. A test shows what this step would do without running it, so nothing left Studio.";

/** The output (`out` port) of a brick step that was tested without running. */
export interface DryRunStepOutput {
  /** Always false: the step's action did not run. */
  readonly sent: false;
  readonly mode: "dry";
  readonly nodeType: string;
  /** One sentence: what the step would do. */
  readonly summary: string;
  /** What the step would do, from its resolved inputs (for Send message, the message that would be sent). */
  readonly wouldDo: Readonly<Record<string, unknown>>;
  readonly note: string;
}

/** Why a step downstream of a dry step is not run in a test run: it would act on data that was never sent. */
export const NOT_RUN_REASON = "depends on a step that was not sent";

/**
 * True for a dry output: a DryRunStepOutput itself, or a node's port map whose `out` is one. Such data was never sent,
 * so it is never pinned, seeded into a rerun or used as real upstream data.
 */
export function isDryRunOutput(value: unknown): boolean {
  const isDry = (v: unknown): boolean =>
    typeof v === "object" && v !== null && (v as { sent?: unknown }).sent === false && (v as { mode?: unknown }).mode === "dry";
  return isDry(value) || (typeof value === "object" && value !== null && isDry((value as { out?: unknown }).out));
}

/** A dry step whose inputs do not resolve or validate: what is wrong (why), where (field) and what to do. */
export class DryRunInputError extends Error {
  readonly code = "DRY_RUN_INVALID_INPUT" as const;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly field: string | null;
  readonly why: string;
  readonly whatToDo: string;

  constructor(nodeType: string, nodeId: string, field: string | null, why: string, whatToDo: string) {
    super(`DRY_RUN_INVALID_INPUT: ${nodeType} (${nodeId}) was not sent: ${why} ${whatToDo}`);
    this.name = "DryRunInputError";
    this.nodeId = nodeId;
    this.nodeType = nodeType;
    this.field = field;
    this.why = why;
    this.whatToDo = whatToDo;
  }
}

/** What one test-mode request saw: the steps that were not run, and the input errors of those that failed. */
export interface DryRunTracker {
  readonly notSent: Set<string>;
  readonly errors: Map<string, DryRunInputError>;
}

export function createDryRunTracker(): DryRunTracker {
  return { notSent: new Set(), errors: new Map() };
}

const dryExecutorFns = new WeakSet<object>();

/** True when `fn` is a dry executor from test mode. */
export function isDryRunExecutor(fn: unknown): boolean {
  return typeof fn === "function" && dryExecutorFns.has(fn);
}

/** The dry executor for one brick action: checks and describes the step, never runs it. */
export function dryBrickActionExecutor(nodeType: string, manifest: BrickManifest | undefined, tracker?: DryRunTracker): Executor {
  const fn: Executor = async (ctx) => {
    tracker?.notSent.add(ctx.nodeId);
    try {
      return { out: previewBrickAction(nodeType, manifest, ctx) };
    } catch (error) {
      if (error instanceof DryRunInputError) tracker?.errors.set(ctx.nodeId, error);
      throw error;
    }
  };
  dryExecutorFns.add(fn);
  return fn;
}

/**
 * The executors for a test-mode request: each brick action wired to the NOT_CONFIGURED executor becomes a dry
 * executor; every other executor (core nodes, integration operations, a real brick executor a host injected) is kept.
 */
export function withDryBrickActions(registry: Registry, executors: Executors, tracker?: DryRunTracker): Executors {
  const out = new Map<string, Executor>();
  for (const [nodeType, fn] of executors) {
    out.set(nodeType, isNotConfiguredExecutor(fn) ? dryBrickActionExecutor(nodeType, registry.get(nodeType), tracker) : fn);
  }
  return out;
}

type DryContext = Pick<ExecutionContext, "nodeId" | "data" | "inputs">;

const UNRESOLVED_PILL = /\{\{[^}]*\}\}/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first setting (by key) whose value still holds a `{{ }}` expression after resolution, if any. */
function unresolvedSetting(data: Readonly<Record<string, unknown>>): string | null {
  const walk = (value: unknown): boolean => {
    if (typeof value === "string") return UNRESOLVED_PILL.test(value);
    if (Array.isArray(value)) return value.some(walk);
    if (isPlainObject(value)) return Object.values(value).some(walk);
    return false;
  };
  for (const [key, value] of Object.entries(data)) {
    if (walk(value)) return key;
  }
  return null;
}

/** What a brick action would do with these resolved settings and inputs; throws DryRunInputError when they do not validate. */
export function previewBrickAction(nodeType: string, manifest: BrickManifest | undefined, ctx: DryContext): DryRunStepOutput {
  const fail = (field: string | null, why: string, whatToDo: string): never => {
    throw new DryRunInputError(nodeType, ctx.nodeId, field, why, whatToDo);
  };

  const pending = unresolvedSetting(ctx.data);
  if (pending !== null) {
    fail(
      pending,
      `The setting "${pending}" uses data from an earlier step that did not arrive.`,
      "Pick a field the earlier step really outputs, or test the earlier steps first.",
    );
  }

  if (manifest) {
    const parsed = manifest.configSchema.safeParse(ctx.data);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue && issue.path.length > 0 ? String(issue.path[0]) : null;
      fail(
        field,
        `The setting${field ? ` "${field}"` : "s"} ${field ? "is" : "are"} not valid: ${issue?.message ?? "invalid value"}.`,
        "Change it in Settings and test again.",
      );
    }
    for (const port of manifest.inputs) {
      if (port.required === true && (ctx.inputs[port.id] === undefined || ctx.inputs[port.id] === null)) {
        fail(port.id, `The step's input "${port.label ?? port.id}" is empty.`, "Connect an earlier step to it, or test this step with an input.");
      }
    }
  }

  const specific = SPECIFIC_PREVIEWS[nodeType];
  const described = specific
    ? specific(ctx, fail)
    : {
        summary: `Would run ${manifest?.label ?? nodeType}.`,
        wouldDo: { settings: { ...ctx.data }, inputs: { ...ctx.inputs } },
      };
  return { sent: false, mode: "dry", nodeType, summary: described.summary, wouldDo: described.wouldDo, note: DRY_RUN_NOTE };
}

type Fail = (field: string | null, why: string, whatToDo: string) => never;
type SpecificPreview = (ctx: DryContext, fail: Fail) => { summary: string; wouldDo: Record<string, unknown> };

// The rules below mirror `POST /messages/send` and `executeSendOutboundMessage` in bricks/omnichannel-outbound
// (dispatcher.ts: one recipient, no header break, email or E.164 by channel, subject up to 255, body 1-65536 or a
// template). Studio does not load brick packages (story 0.9), so they are restated here; keep the two in step.
const SEND_CHANNELS = ["email", "sms", "whatsapp", "slack"] as const;
const CHANNEL_WORDS: Readonly<Record<string, string>> = { email: "an email", sms: "an SMS", whatsapp: "a WhatsApp message", slack: "a Slack message" };
const HEADER_BREAK = /[\r\n\0]/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const E164 = /^\+[1-9]\d{6,14}$/;

const previewSendMessage: SpecificPreview = (ctx, fail) => {
  // Story 9.13: the step's Send to, Subject and Message settings, where they hold text, over its input's message.
  const read = sendMessageFromStep(ctx.data, ctx.inputs.in);
  if (!read.ok && read.code === SEND_TO_EMPTY) return fail("to", SEND_TO_EMPTY_COPY.why, SEND_TO_EMPTY_COPY.whatToDo);
  if (!read.ok) {
    return fail(
      "in",
      "The step's input is not a message, so there is no recipient or body to send.",
      "Fill in Send to and Message in the step's settings, or send it an object with recipient and body from an earlier step.",
    );
  }
  const input = read.message;
  const channel =
    typeof input.channel === "string" && input.channel.length > 0 ? input.channel : typeof ctx.data.channel === "string" ? ctx.data.channel : "email";
  if (!(SEND_CHANNELS as readonly string[]).includes(channel)) {
    fail("channel", `"${channel}" is not a channel this step can send on.`, `Use one of ${SEND_CHANNELS.join(", ")}.`);
  }

  if (typeof input.recipient !== "string" || input.recipient.trim().length === 0) {
    fail("recipient", "The message has no recipient.", "Fill in Send to in the step's settings, or add a recipient field to its input.");
  }
  const rawRecipient = input.recipient as string;
  const recipient = rawRecipient.trim();
  if (recipient.length > 255) fail("recipient", "The recipient is longer than 255 characters.", "Use one shorter address.");
  if (HEADER_BREAK.test(rawRecipient)) fail("recipient", "The recipient contains a line break.", "Remove the line break from the recipient.");
  if (/[,;]/.test(recipient)) fail("recipient", "The recipient lists more than one address.", "Send to exactly one recipient per step.");
  if (channel === "email" && !EMAIL.test(recipient))
    fail("recipient", "The recipient is not one valid email address.", "Use an address like name@example.com.");
  if ((channel === "sms" || channel === "whatsapp") && !E164.test(recipient)) {
    fail("recipient", "The recipient is not a phone number in international format.", "Use + and 7 to 15 digits, for example +14155550123.");
  }

  let subject: string | undefined;
  if (input.subject !== undefined) {
    if (typeof input.subject !== "string") fail("subject", "The subject is not text.", "Make the subject a piece of text.");
    const rawSubject = input.subject as string;
    if (HEADER_BREAK.test(rawSubject) || rawSubject.length > 255) {
      fail("subject", "The subject has a line break or is longer than 255 characters.", "Use one line of at most 255 characters.");
    }
    subject = rawSubject.trim() || undefined;
  }

  let template: Record<string, unknown> | undefined;
  if (input.template !== undefined) {
    const t = input.template;
    if (!isPlainObject(t) || typeof t.name !== "string" || t.name.length === 0 || t.name.length > 256) {
      fail("template", "The template has no name, or it is not an object.", "Give the template a name of up to 256 characters.");
    }
    const tt = t as Record<string, unknown>;
    if (tt.language !== undefined && typeof tt.language !== "string")
      fail("template", "The template's language is not text.", "Use a language code such as en.");
    if (tt.variables !== undefined && (!isPlainObject(tt.variables) || Object.values(tt.variables).some((v) => typeof v !== "string"))) {
      fail("template", "The template's variables are not all text.", "Give each template variable a text value.");
    }
    template = {
      name: tt.name,
      ...(tt.language !== undefined ? { language: tt.language } : {}),
      ...(tt.variables !== undefined ? { variables: { ...(tt.variables as Record<string, unknown>) } } : {}),
    };
  }

  if (input.body !== undefined && typeof input.body !== "string") fail("body", "The message body is not text.", "Make the body a piece of text.");
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body.length > 65536) fail("body", "The message body is longer than 65536 characters.", "Shorten the body.");
  if (!template && body.length === 0)
    fail("body", "The message has no body and no template.", "Fill in Message in the step's settings, or add a body field (or a template) to its input.");

  return {
    summary: `Would send ${CHANNEL_WORDS[channel] ?? "a message"} to ${recipient}.`,
    wouldDo: {
      channel,
      recipient,
      ...(subject !== undefined ? { subject } : {}),
      ...(body.length > 0 ? { body } : {}),
      ...(template ? { template } : {}),
    },
  };
};

const SPECIFIC_PREVIEWS: Readonly<Record<string, SpecificPreview>> = {
  "omnichannel-outbound.send_message": previewSendMessage,
};
