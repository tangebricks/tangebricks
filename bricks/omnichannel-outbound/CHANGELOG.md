# Changelog

## 2.1.1 — sign-in email through Cloudflare Email Sending (story 4.27)

### Added

- **Built-in `cloudflare` provider for transactional mail.** `PX_EMAIL_PROVIDER=cloudflare` plus `PX_EMAIL_FROM` (an
  address on a domain onboarded to Cloudflare Email Sending) sends sign-in and reset mail through the Worker's
  `send_email` binding named `EMAIL`: no API key and no `PX_EMAIL_CREDENTIALS`. `PX_EMAIL_CONFIG` may carry a
  `fromName`. Without the binding, `status(env)` reports `EMAIL_BINDING_MISSING` and nothing is sent (never the
  outbox). One send per mail, never retried; a binding error is a `failed` send named by the binding's code
  (`CLOUDFLARE_E_...`), and no body or error text is logged.
- **`readiness(env)`** on the transactional-email service: `{ provider, delivered }`, plus `warning` while mail only
  goes to the outbox or `problem` (its name only) while a configured provider cannot send. The assembled app's
  `/readyz` shows it as its `email` field, through the manifest's new `worker.readyz` hook (`emailReadiness`). An
  unknown provider string is shown as `unknown`.
- Exports `emailReadiness`, `sendWithCloudflare`, `emailBindingOf`, `cloudflareFromName`, `CLOUDFLARE_PROVIDER`, `EMAIL_BINDING`,
  `EMAIL_BINDING_MISSING` and `OUTBOX_ONLY_WARNING`.

### Changed

- A privacy export lists `msg_channels` without `credentials_ciphertext`, the encrypted key of a channel, and
  `verify_code_hash`, and says so under `$omitted_columns` with the reason. An erasure still deletes the whole row.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.1.0 — the message from the step's settings (story 9.13)

### Added

- **Send to, Subject and Message settings.** The `send_message` node can take its message from its `to`, `subject`
  and `body` settings (after their `{{steps.…}}` expressions are resolved). With none of them set, it sends its `in`
  message as before. With any of them set, the recipient comes from `to` alone, never from the input: a `to` that
  resolves to no text (null, empty, an object) fails the step with `SEND_TO_EMPTY` and sends nothing. A `body` that
  holds text replaces the input's body and template, a `subject` that holds text its subject, and the `channel`
  setting the input's channel. The rule is `sendMessageFromStep` in `@tangebricks/sdk`, shared with Studio's test
  mode, which shows the same message as "would be sent" and sends nothing.

## 2.0.0 — real delivery adapters (story 2.4) and the outbox (story 3.3)

Story 2.4's changes were never released on their own; they ship here with story 3.3's, as a major version because of
the breaking changes below.

### Breaking

- **Adapters by provider.** The route option `adapter` is replaced by `adapters: Record<provider, DeliveryAdapter>`;
  a channel's `provider` selects its adapter. `MessageDispatcherService` takes `(db, { adapters, credentialsKey, ... })`
  and `sendMessage(workspaceId, channel, { recipient, body?, subject?, template? })`.
- **The adapter contract** (`DeliveryAdapter` in `@poc/sdk`): `send(channel, message, credentials)` returns
  `{ status: "sent", externalId } | { status: "failed", error, retryable }`; `verifySender`; optional `checkConfig`,
  `parseStatusWebhook` and `answerWebhookChallenge`. `sent` is recorded only with a provider id.
- **Unverified channels do not send.** Channels start unverified and send answers 409 `SENDER_NOT_VERIFIED` until the
  sender is verified (story 2.4, B8; detail under Added).

### Added

- **Sender ownership (B8).** Channels start unverified; send answers 409 `SENDER_NOT_VERIFIED` until verified by
  credential or by a one-time code (`POST /messages/channels/:id/verify`).
- **Credentials (B9).** Sealed with AES-GCM under the new `PX_CHANNEL_CREDENTIALS_KEY` secret (associated data
  `workspace_id:channel_id`), never returned (`hasCredentials` only). Secret-like keys in `config` are refused.
- **Input (B10).** CR/LF/NUL in subject or recipient, and more than one recipient, are refused; email and E.164 formats
  are checked.
- **Paging (B12).** `/messages/history` `limit` 1..100, `offset` 0..100000; anything else 400.
- **Retries.** Up to 3 attempts, only for failures the provider says were not processed (429, 503 with Retry-After,
  throttling codes), with backoff (250 ms, 1 s, Retry-After up to 2 s) and a 20 s budget per send. Network errors,
  timeouts and thrown adapter errors are recorded `failed` with `UNKNOWN_OUTCOME` and never retried.
- **Workflow sends** only through channels an owner/admin marked `workflowSendAllowed` (`PATCH /messages/channels/:id`).
- **Verification limits.** Atomic attempt counting, superseded codes refused, at most 5 codes per channel per fixed hourly window and 20 per workspace per hour; a
  provider that cannot answer leaves the verified state unchanged (502).
- **Webhooks.** Unguarded `POST`/`GET /message-webhooks/:channelId` (own route prefix, outside the `/messages` guard): signature checked with the channel's own
  credentials, forward-only status updates (`delivered`, `read`, `failed`) within that channel's workspace.
- **Workflow node.** `createSendOutboundMessageExecutor({ adapters })` sends through the same path (for the assembled node
  and the outbox, see below).
- **Manifest.** Migration 0002, secret `PX_CHANNEL_CREDENTIALS_KEY` (brick and node), `rateLimits` (including channel
  create), explicit guard paths (the webhook paths are outside them), `DB` binding on the node.
- **Outbox provider (story 3.3).** Provider `"outbox"` is always available (email only), with or without host
  adapters: a send is stored in the app's D1 (`msg_outbox`, migration 0003) and delivered to nobody. The send answer
  adds `delivery: { delivered: false, note }`; the workflow executor's output adds `delivered: false`. Messages expire
  after 7 days; at most 200 per workspace. Other providers behave as before.
- **The workflow node and the outbox (story 3.3).** `executeSendOutboundMessage` (the assembled node) sends through an
  `"outbox"` channel with no adapter; any other provider still fails `NOT_CONFIGURED`. `createSendOutboundMessageExecutor`
  accepts an empty `adapters` map.
- **`transactional-email` capability (story 3.3)** (export `transactionalEmail`, `createTransactionalEmail`,
  `builtInEmailAdapters`): mail for one person, for other bricks (core-auth's password reset and sign-in links). The
  outbox by default, in `msg_transactional_outbox` (platform-wide, per user, kept 24 hours, at most 200 rows). A real
  provider through `PX_EMAIL_PROVIDER` (the built-in `zeptomail`, or a host adapter) with `PX_EMAIL_FROM`,
  `PX_EMAIL_CONFIG` and `PX_EMAIL_CREDENTIALS` (all optional secrets in the manifest). An unknown or incomplete provider
  sends nothing, logs an error and reports it; it never falls back to the outbox.
- **`GET /message-outbox` and `GET /message-outbox/status` (story 3.3)** (route prefix `message-outbox`, outside the
  workspace guard): the transactional outbox, or a workspace's with `?workspaceId=`; the status answers 503 while a
  configured provider cannot send. Only with the deployment's access key or as a platform operator, checked before
  anything else; anyone else gets the app's 404. An allowed reader is limited to 30 reads per minute per IP.
- **Manifest (story 3.3).** `PX_CHANNEL_CREDENTIALS_KEY` is now optional (without it, channels with credentials answer
  503 `NOT_CONFIGURED`), so an app that enables the brick deploys without binding it.

## 1.0.0 — initial versioned release
