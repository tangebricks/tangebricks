import type {
  ChannelCredentials,
  D1Like,
  DeliveryAdapter,
  DeliveryChannel,
  DeliveryResult,
  OutboundMessage,
  SenderVerification,
  TransactionalEmail,
  TransactionalEmailResult,
  TransactionalEmailSender,
} from "@tangebricks/sdk";
import { isProductionEnvironment, scoped } from "@tangebricks/sdk";
import { createZeptoMailAdapter } from "@tangebricks/gateway-adapters/zeptomail";
import { MockDeliveryAdapter } from "./dispatcher.ts";
import { CLOUDFLARE_PROVIDER, EMAIL_BINDING_MISSING, cloudflareFromName, emailBindingOf, sendWithCloudflare } from "./cloudflare-email.ts";
import type { SendEmailBinding } from "./cloudflare-email.ts";

/**
 * Story 3.3: the outbox, the email provider that needs no configuration. It is a provider, not a fake: a message sent
 * through it is stored in the app's own D1 and delivered to NOBODY, and every answer and log line says so. It is read
 * back only through the key- or operator-gated `GET /message-outbox` route.
 *
 * - A workspace channel's mail goes to `msg_outbox` (workspace data): kept 7 days, at most 200 per workspace.
 * - The app's own transactional mail (password reset, sign-in links) goes to `msg_transactional_outbox` (platform-wide,
 *   personal data about one user, holding live links): kept 24 hours, at most 200 in all.
 */
export const OUTBOX_PROVIDER = "outbox";
export const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_MAX_PER_SCOPE = 200;
export const TRANSACTIONAL_OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
export const TRANSACTIONAL_OUTBOX_MAX = 200;
/** What every outbox answer says about delivery. */
export const OUTBOX_NOTE = "Stored in the outbox, not delivered to any inbox. Configure a real provider to reach real inboxes.";

/** The env names that select a real provider for transactional mail instead of the outbox. */
export const EMAIL_PROVIDER_ENV = "PX_EMAIL_PROVIDER";
export const EMAIL_FROM_ENV = "PX_EMAIL_FROM";
export const EMAIL_CONFIG_ENV = "PX_EMAIL_CONFIG";
export const EMAIL_CREDENTIALS_ENV = "PX_EMAIL_CREDENTIALS";

const TRANSACTIONAL_TABLE = "msg_transactional_outbox";
const HEADER_BREAK = /[\r\n\0]/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface OutboxMessage {
  id: string;
  kind: string;
  channelId: string | null;
  sender: string | null;
  recipient: string;
  subject: string | null;
  body: string;
  createdAt: string;
  expiresAt: string;
}

interface OutboxRow {
  id: string;
  channel_id?: string | null;
  kind: string;
  sender?: string | null;
  recipient: string;
  subject: string | null;
  body_text: string;
  created_at: string;
  expires_at: string;
}

const toMessage = (row: OutboxRow): OutboxMessage => ({
  id: row.id,
  kind: row.kind,
  channelId: row.channel_id ?? null,
  sender: row.sender ?? null,
  recipient: row.recipient,
  subject: row.subject,
  body: row.body_text,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export interface OutboxInput {
  kind: string;
  recipient: string;
  body: string;
  subject?: string | null;
  sender?: string | null;
  channelId?: string | null;
}

/**
 * Stores one message in a workspace's outbox and returns its id. That workspace's expired rows are deleted first, and
 * after the insert only the newest OUTBOX_MAX_PER_SCOPE are kept. The log line names the kind and id only: never the body.
 */
export async function storeInOutbox(db: D1Like, workspaceId: string, input: OutboxInput, nowMs: number = Date.now()): Promise<string> {
  const store = scoped(db, workspaceId);
  const now = new Date(nowMs).toISOString();
  await store.delete("msg_outbox", "expires_at <= ?", [now]);
  const id = `obx_${crypto.randomUUID().replace(/-/g, "")}`;
  await store.insert("msg_outbox", {
    id,
    channel_id: input.channelId ?? null,
    kind: input.kind,
    sender: input.sender ?? null,
    recipient: input.recipient,
    subject: input.subject ?? null,
    body_text: input.body,
    created_at: now,
    expires_at: new Date(nowMs + OUTBOX_TTL_MS).toISOString(),
  });
  // The cap: find the newest row past the cap (if any) and delete it and everything older.
  const [firstOver] = await store.select<Pick<OutboxRow, "id" | "created_at">>("msg_outbox", undefined, [], {
    orderBy: "created_at DESC, id DESC",
    limit: 1,
    offset: OUTBOX_MAX_PER_SCOPE,
  });
  if (firstOver) {
    await store.delete("msg_outbox", "created_at < ? OR (created_at = ? AND id <= ?)", [firstOver.created_at, firstOver.created_at, firstOver.id]);
  }
  console.info(`omnichannel-outbound: outbox: ${input.kind} message ${id} stored, not delivered`);
  return id;
}

/** A workspace's unexpired outbox messages, newest first; `recipient` matches regardless of letter case. */
export async function listOutbox(
  db: D1Like,
  workspaceId: string,
  options: { recipient?: string; limit?: number } = {},
  nowMs: number = Date.now(),
): Promise<OutboxMessage[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 50);
  const now = new Date(nowMs).toISOString();
  const store = scoped(db, workspaceId);
  const rows = options.recipient
    ? await store.select<OutboxRow>("msg_outbox", "expires_at > ? AND lower(recipient) = lower(?)", [now, options.recipient], {
        orderBy: "created_at DESC, id DESC",
        limit,
      })
    : await store.select<OutboxRow>("msg_outbox", "expires_at > ?", [now], { orderBy: "created_at DESC, id DESC", limit });
  return rows.map(toMessage);
}

/**
 * Stores one transactional mail (no workspace) and returns its id: expired rows are deleted first, and only the newest
 * TRANSACTIONAL_OUTBOX_MAX are kept. `userId` names the person it is about, for privacy export.
 */
export async function storeTransactional(
  db: D1Like,
  input: { kind: string; recipient: string; subject: string; body: string; userId?: string | null },
  nowMs: number = Date.now(),
): Promise<string> {
  const now = new Date(nowMs).toISOString();
  await db.prepare(`DELETE FROM ${TRANSACTIONAL_TABLE} WHERE expires_at <= ?`).bind(now).run();
  const id = `obx_${crypto.randomUUID().replace(/-/g, "")}`;
  await db
    .prepare(`INSERT INTO ${TRANSACTIONAL_TABLE} (id, user_id, kind, recipient, subject, body_text, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, input.userId ?? null, input.kind, input.recipient, input.subject, input.body, now, new Date(nowMs + TRANSACTIONAL_OUTBOX_TTL_MS).toISOString())
    .run();
  const firstOver = await db
    .prepare(`SELECT id, created_at FROM ${TRANSACTIONAL_TABLE} ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?`)
    .bind(TRANSACTIONAL_OUTBOX_MAX)
    .first<{ id: string; created_at: string }>();
  if (firstOver) {
    await db
      .prepare(`DELETE FROM ${TRANSACTIONAL_TABLE} WHERE created_at < ? OR (created_at = ? AND id <= ?)`)
      .bind(firstOver.created_at, firstOver.created_at, firstOver.id)
      .run();
  }
  console.info(`omnichannel-outbound: outbox: ${input.kind} message ${id} stored, not delivered`);
  return id;
}

/** The unexpired transactional mail, newest first; `recipient` matches regardless of letter case. */
export async function listTransactional(
  db: D1Like,
  options: { recipient?: string; limit?: number } = {},
  nowMs: number = Date.now(),
): Promise<OutboxMessage[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 50);
  const now = new Date(nowMs).toISOString();
  const columns = "id, kind, recipient, subject, body_text, created_at, expires_at";
  const res = options.recipient
    ? await db
        .prepare(`SELECT ${columns} FROM ${TRANSACTIONAL_TABLE} WHERE expires_at > ? AND lower(recipient) = lower(?) ORDER BY created_at DESC, id DESC LIMIT ?`)
        .bind(now, options.recipient, limit)
        .all<OutboxRow>()
    : await db
        .prepare(`SELECT ${columns} FROM ${TRANSACTIONAL_TABLE} WHERE expires_at > ? ORDER BY created_at DESC, id DESC LIMIT ?`)
        .bind(now, limit)
        .all<OutboxRow>();
  return (res.results ?? []).map(toMessage);
}

/**
 * The outbox as a channel's delivery adapter (provider "outbox", email only). A send stores the message in the
 * channel's workspace outbox and reports it with an `outbox_` id; nothing leaves the app, so there is no sender to
 * prove and the sender is taken as verified.
 */
export class OutboxDeliveryAdapter implements DeliveryAdapter {
  private readonly db: D1Like;
  private readonly now: () => number;

  constructor(db: D1Like, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  checkConfig(channel: Pick<DeliveryChannel, "channel_type">): string | null {
    return channel.channel_type === "email" ? null : "the outbox stores email only";
  }

  async send(channel: DeliveryChannel, message: OutboundMessage, _credentials: ChannelCredentials): Promise<DeliveryResult> {
    if (channel.channel_type !== "email") return { status: "failed", error: "OUTBOX_EMAIL_ONLY", retryable: false };
    const body = message.body || (message.template ? `template:${message.template.name} ${JSON.stringify(message.template.variables ?? {})}` : "");
    const id = await storeInOutbox(
      this.db,
      channel.workspace_id,
      { kind: "channel", channelId: channel.id, sender: channel.sender_address, recipient: message.recipient, subject: message.subject ?? null, body },
      this.now(),
    );
    return { status: "sent", externalId: `outbox_${id}` };
  }

  async verifySender(): Promise<SenderVerification> {
    return { method: "credential", verified: true };
  }
}

export interface TransactionalEmailOptions {
  /**
   * Real delivery adapters by provider string. The default sender registers the real adapters in this repository that
   * need no host code (ZeptoMail as "zeptomail"); a host adds its own here. The provider is `provider`, else the
   * `PX_EMAIL_PROVIDER` env value, else "outbox".
   */
  adapters?: Readonly<Record<string, DeliveryAdapter>>;
  provider?: string;
  /** The sender address for a real provider; else `PX_EMAIL_FROM`. */
  from?: string;
  /** Non-secret provider settings (for ZeptoMail `{ region }`); else the JSON in `PX_EMAIL_CONFIG`. */
  config?: Record<string, unknown>;
  /** The provider's secrets; else the JSON in the `PX_EMAIL_CREDENTIALS` secret. */
  credentials?: ChannelCredentials;
  /** The clock, in milliseconds. Tests only. */
  now?: () => number;
}

/** Whether transactional mail can go out as configured: the provider, and the problem when it cannot. */
export interface TransactionalEmailStatus {
  provider: string;
  ready: boolean;
  delivered: boolean;
  problem?: string;
}

/**
 * Story 4.27: what the app's `/readyz` shows about email. `warning` only when mail goes to the outbox; `problem` is the
 * problem's name only. Never a secret, a credential or an address.
 */
export interface TransactionalEmailReadiness {
  provider: string;
  delivered: boolean;
  warning?: string;
  problem?: string;
}

/** The `/readyz` warning while sign-in mail only goes to the outbox. */
export const OUTBOX_ONLY_WARNING = "sign-in email is stored in the outbox, not delivered; set PX_EMAIL_PROVIDER";

export interface TransactionalEmailService extends TransactionalEmailSender {
  /** The configuration check `send` runs, without sending: what a health or readiness check reports. */
  status(env: unknown): TransactionalEmailStatus;
  /** Story 4.27: `status` as the app's `/readyz` shows it. Never throws. */
  readiness(env: unknown): TransactionalEmailReadiness;
}

function envString(env: unknown, name: string): string | undefined {
  if (!env || typeof env !== "object") return undefined;
  const value = (env as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type Resolved =
  | { kind: "outbox"; provider: string }
  | { kind: "provider"; provider: string; adapter: DeliveryAdapter; channel: DeliveryChannel; credentials: ChannelCredentials }
  | { kind: "cloudflare"; provider: string; binding: SendEmailBinding; from: string; fromName?: string }
  | { kind: "problem"; provider: string; problem: string };

/**
 * Story 3.3: the `transactional-email` capability's sender. With no provider configured it stores each mail in the
 * transactional outbox (status `stored`, `delivered: false`). With one, it sends through that provider's adapter, once.
 * A configured provider that is unknown, or lacks its sender, settings or credentials, sends NOTHING: the send answers
 * `not-configured`, an error is logged, and `status(env)` reports it (never a silent drop, never a fallback to the
 * outbox). It never throws and never logs a body.
 */
export function createTransactionalEmail(options: TransactionalEmailOptions = {}): TransactionalEmailService {
  const now = options.now ?? (() => Date.now());
  const adapters = options.adapters ?? {};

  const resolve = (env: unknown): Resolved => {
    const provider = (options.provider ?? envString(env, EMAIL_PROVIDER_ENV) ?? OUTBOX_PROVIDER).toLowerCase().slice(0, 64);
    if (provider === OUTBOX_PROVIDER) {
      const db = env && typeof env === "object" ? ((env as Record<string, unknown>).DB as D1Like | undefined) : undefined;
      if (!db || typeof db.prepare !== "function") return { kind: "problem", provider, problem: "OUTBOX_NO_DATABASE" };
      return { kind: "outbox", provider };
    }
    // Story 4.27: the built-in Cloudflare Email Sending provider needs its send_email binding, never credentials.
    const builtIn = provider === CLOUDFLARE_PROVIDER;
    const adapter = !builtIn && Object.prototype.hasOwnProperty.call(adapters, provider) ? adapters[provider] : undefined;
    if (!builtIn && !adapter) {
      return { kind: "problem", provider, problem: `UNKNOWN_PROVIDER (${[...Object.keys(adapters), CLOUDFLARE_PROVIDER].join(", ")} or outbox)` };
    }
    if (builtIn && !emailBindingOf(env)) return { kind: "problem", provider, problem: EMAIL_BINDING_MISSING };
    if (isProductionEnvironment(envString(env, "PX_ENVIRONMENT")) && adapter instanceof MockDeliveryAdapter) {
      return { kind: "problem", provider, problem: "TEST_ADAPTER_IN_PRODUCTION" };
    }
    const from = options.from ?? envString(env, EMAIL_FROM_ENV);
    if (!from || !EMAIL.test(from) || HEADER_BREAK.test(from)) return { kind: "problem", provider, problem: `${EMAIL_FROM_ENV}_MISSING_OR_INVALID` };
    const config = options.config ?? parseJsonObject(envString(env, EMAIL_CONFIG_ENV)) ?? (envString(env, EMAIL_CONFIG_ENV) ? null : {});
    if (config === null) return { kind: "problem", provider, problem: `${EMAIL_CONFIG_ENV}_INVALID` };
    if (builtIn) {
      const name = cloudflareFromName(config);
      if ("error" in name) return { kind: "problem", provider, problem: `${EMAIL_CONFIG_ENV}_REFUSED` };
      return { kind: "cloudflare", provider, binding: emailBindingOf(env)!, from, ...name };
    }
    const credentials = options.credentials ?? parseJsonObject(envString(env, EMAIL_CREDENTIALS_ENV)) ?? (envString(env, EMAIL_CREDENTIALS_ENV) ? null : {});
    if (credentials === null || Object.values(credentials).some((v) => typeof v !== "string")) {
      return { kind: "problem", provider, problem: `${EMAIL_CREDENTIALS_ENV}_INVALID` };
    }
    if (Object.keys(credentials).length === 0) return { kind: "problem", provider, problem: `${EMAIL_CREDENTIALS_ENV}_MISSING` };
    const channel: DeliveryChannel = { id: "transactional", workspace_id: "platform", channel_type: "email", provider, sender_address: from, config };
    if ((adapter!.checkConfig?.(channel) ?? null) !== null) return { kind: "problem", provider, problem: `${EMAIL_CONFIG_ENV}_REFUSED` };
    return { kind: "provider", provider, adapter: adapter!, channel, credentials: credentials as ChannelCredentials };
  };

  const status = (env: unknown): TransactionalEmailStatus => {
    const resolved = resolve(env);
    if (resolved.kind === "problem") return { provider: resolved.provider, ready: false, delivered: false, problem: resolved.problem };
    return { provider: resolved.provider, ready: true, delivered: resolved.kind !== "outbox" };
  };

  return {
    status,

    readiness(env: unknown): TransactionalEmailReadiness {
      try {
        const s = status(env);
        // An unknown provider string is the deployer's own text: shown as "unknown", so nothing typed there is echoed.
        const known = s.provider === OUTBOX_PROVIDER || s.provider === CLOUDFLARE_PROVIDER || Object.prototype.hasOwnProperty.call(adapters, s.provider);
        const provider = known ? s.provider : "unknown";
        if (!s.ready) return { provider, delivered: false, problem: (s.problem ?? "NOT_CONFIGURED").split(" ")[0]! };
        return s.delivered ? { provider, delivered: true } : { provider, delivered: false, warning: OUTBOX_ONLY_WARNING };
      } catch {
        return { provider: "unknown", delivered: false, problem: "EMAIL_STATUS_ERROR" };
      }
    },

    async send(env: unknown, email: TransactionalEmail): Promise<TransactionalEmailResult> {
      try {
        const to = typeof email?.to === "string" ? email.to.trim() : "";
        if (!EMAIL.test(to) || HEADER_BREAK.test(email.to)) return { status: "failed", error: "INVALID_RECIPIENT", delivered: false };
        if (typeof email.subject !== "string" || email.subject.length > 255 || HEADER_BREAK.test(email.subject))
          return { status: "failed", error: "INVALID_SUBJECT", delivered: false };
        if (typeof email.text !== "string" || email.text.length === 0 || email.text.length > 65536)
          return { status: "failed", error: "INVALID_BODY", delivered: false };
        const kind = typeof email.kind === "string" && KIND.test(email.kind) ? email.kind : "transactional";
        const userId = typeof email.userId === "string" && USER_ID.test(email.userId) ? email.userId : null;

        const resolved = resolve(env);
        if (resolved.kind === "problem") {
          console.error(`omnichannel-outbound: transactional ${kind} email NOT sent: provider "${resolved.provider}" is not configured: ${resolved.problem}`);
          return { status: "not-configured", error: resolved.problem, delivered: false };
        }
        if (resolved.kind === "outbox") {
          const db = (env as Record<string, unknown>).DB as D1Like;
          const id = await storeTransactional(db, { kind, recipient: to, subject: email.subject, body: email.text, userId }, now());
          return { status: "stored", id, delivered: false };
        }
        const result =
          resolved.kind === "cloudflare"
            ? await sendWithCloudflare(resolved.binding, { from: resolved.from, fromName: resolved.fromName, to, subject: email.subject, text: email.text })
            : await resolved.adapter.send(resolved.channel, { recipient: to, subject: email.subject, body: email.text }, resolved.credentials);
        if (result.status === "sent" && typeof result.externalId === "string" && result.externalId.trim().length > 0) {
          return { status: "sent", externalId: result.externalId.slice(0, 255), delivered: true };
        }
        const error = result.status === "failed" && typeof result.error === "string" ? result.error.slice(0, 64) : "NO_PROVIDER_ID";
        console.error(`omnichannel-outbound: transactional ${kind} email failed through ${resolved.provider}: ${error}`);
        return { status: "failed", error, delivered: false };
      } catch (error) {
        console.error(`omnichannel-outbound: transactional email failed: ${error instanceof Error ? error.name : "error"}`);
        return { status: "failed", error: "SEND_ERROR_UNKNOWN_OUTCOME", delivered: false };
      }
    },
  };
}

/** The real adapters in this repository that work without host code, by provider string. */
export function builtInEmailAdapters(): Record<string, DeliveryAdapter> {
  return { zeptomail: createZeptoMailAdapter() };
}

/**
 * The `transactional-email` capability export the assembler hands to other bricks (`transactional-email.transactionalEmail`):
 * the outbox, unless `PX_EMAIL_PROVIDER` selects a built-in real provider: `cloudflare` (story 4.27: `PX_EMAIL_FROM` and
 * the `send_email` binding EMAIL, no credentials) or `zeptomail` (with `PX_EMAIL_FROM`, `PX_EMAIL_CONFIG` and the
 * `PX_EMAIL_CREDENTIALS` secret). An unknown or incomplete provider sends nothing, visibly.
 */
export const transactionalEmail: TransactionalEmailService = createTransactionalEmail({ adapters: builtInEmailAdapters() });

/**
 * Story 4.27: the manifest's `worker.readyz` hook. The assembled app's `/readyz` shows its answer as the `email` field:
 * the provider, whether mail is delivered, and a warning while mail only goes to the outbox.
 */
export function emailReadiness(env: unknown): TransactionalEmailReadiness {
  return transactionalEmail.readiness(env);
}
