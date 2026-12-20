# @tangebricks/omnichannel-outbound

Outbound messages (email, SMS, WhatsApp, Slack, Discord) per workspace: channels with a verified sender and sealed
credentials, one recipient per send, retries for transient provider failures, a dispatch log in D1, and delivery-status
updates from signed provider webhooks.

Exports: `createMessageRoutes`, `MessageDispatcherService` (the service the routes use), the `DeliveryAdapter`
contract (re-exported from `@tangebricks/sdk`), `MockDeliveryAdapter` (tests only, refused in production),
`executeSendOutboundMessage` (the assembled workflow node: the outbox, else NOT_CONFIGURED) and
`createSendOutboundMessageExecutor`; story 3.3: the outbox (`OutboxDeliveryAdapter`, `storeInOutbox`, `listOutbox`,
`storeTransactional`, `listTransactional`) and the `transactional-email` capability (`transactionalEmail`,
`createTransactionalEmail`, `builtInEmailAdapters`); story 4.27: the built-in `cloudflare` provider
(`sendWithCloudflare`, `emailBindingOf`, `EMAIL_BINDING`).

## Using it

The Reference AI SaaS template (`presets/reference-ai-saas`) enables this brick, so core-auth's password reset and
sign-in links work with no configuration: they land in the **outbox**. With a signed-in owner's cookie (writes send the
app's `Origin`) and a workspace:

```sh
# An email channel through the built-in outbox: verified at once (nothing leaves the app).
curl -X POST "$APP/api/messages/channels" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" \
  -H "Content-Type: application/json" -d '{"channelType":"email","provider":"outbox","senderAddress":"noreply@example.com"}'

# Send: 200 { dispatch: { status: "sent", external_id: "outbox_obx_..." }, delivery: { delivered: false, note } }.
curl -X POST "$APP/api/messages/send" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" \
  -H "Content-Type: application/json" -d '{"channel":"email","recipient":"ada@example.com","subject":"Hi","body":"Hello"}'

# Read the outbox: only with the deployment's access key or as a platform operator; anyone else gets the app's 404.
curl "$APP/api/message-outbox?recipient=ada@example.com" -H "x-poc-key: $POC_ACCESS_KEY"   # the app's own mail
curl "$APP/api/message-outbox?workspaceId=$WS" -H "x-poc-key: $POC_ACCESS_KEY"             # a workspace's
curl "$APP/api/message-outbox/status" -H "x-poc-key: $POC_ACCESS_KEY"   # 200, or 503 while a configured provider cannot send
```

## The outbox (story 3.3)

The outbox is a provider, not a fake: a message sent through it is **stored in the app's own D1 (`msg_outbox`) and
delivered to nobody**, and it says so. A channel send answers `delivery: { delivered: false, note }` next to the
dispatch (recorded `sent` with an `outbox_` id, meaning stored), the workflow executor's output carries
`delivered: false`, the transactional sender answers `status: "stored"`, and the log line reads "stored, not delivered"
(it names the kind and id only, never the body). It is never a claim of real delivery: **to reach real inboxes,
configure a real provider** (a channel with another `provider` and its adapter, or a transactional provider below).

- Always available as provider `"outbox"` (email only), with or without host adapters; a host adapter registered under
  the name `"outbox"` replaces it.
- A workspace's channel mail (`msg_outbox`, workspace data) expires after 7 days, at most 200 per workspace. The app's
  own transactional mail (`msg_transactional_outbox`) is personal data about one user and holds live links, so it is
  kept only **24 hours**, at most 200 rows in all; older rows are deleted when a new one is stored. Its privacy rule
  (platform-wide, per `user_id`, exported with the user) is `retain` with that reason: there is no per-user erase hook
  for platform-wide tables, so the 24-hour expiry is the bound on how long a deleted account's mail can remain.
- `GET /message-outbox` reads it back, newest first: `?workspaceId=` for a workspace's outbox, else the app's own
  transactional mail; `?recipient=` (any letter case) and `?limit=` 1..50 (default 20). The answer also carries
  `transactional` (the configured provider and whether it can send). `GET /message-outbox/status` answers that alone (for the default sender and its built-in adapters):
  200, or 503 with the problem. Both are outside the workspace guard and never public: the access check runs first —
  the deployment's access key (`x-poc-key`, the deploy gate's key, compared in constant time) or a signed-in platform
  operator (`PX_PLATFORM_OPERATORS`) — and any other caller gets the app's own 404, exactly as for a path that does not
  exist, without the rate limiter ever counting it. Allowed readers are limited to 30 reads per minute per IP (429).

## Transactional email (story 3.3)

The brick provides the `transactional-email` capability (export `transactionalEmail`): a sender other bricks take as a
route option without importing this brick (core-auth's `mailer`). `send(env, { to, subject, text, kind, userId? })`
never throws and answers `stored` (outbox), `sent` (a real provider took it), `failed` or `not-configured`;
`status(env)` reports whether the configured provider can send, and `readiness(env)` says the same the way the app's
`/readyz` shows it (story 4.27; see below).

Choosing and setting up a provider, the sender domain, SPF, DKIM and DMARC, and the cost:
[docs/email.md](../../docs/email.md).

- Default: the transactional outbox (above).
- A real provider, by configuration alone (no host code). Set these on the Worker; the manifest declares them as
  optional secrets, so Studio shows and binds them:

  | Name | `cloudflare` (story 4.27) | `zeptomail` (story 2.4) |
  |------|---------------------------|-------------------------|
  | `PX_EMAIL_PROVIDER` | `cloudflare` | `zeptomail` |
  | `PX_EMAIL_FROM` | an address on a domain onboarded to Cloudflare Email Sending | the sender address, e.g. `noreply@example.com` |
  | `PX_EMAIL_CONFIG` | optional, e.g. `{"fromName":"Acme"}` | non-secret JSON, e.g. `{"region":"in"}` |
  | `PX_EMAIL_CREDENTIALS` | not used | the secret JSON, e.g. `{"apiKey":"<Send Mail token>"}` |

  Unset or `outbox`: the outbox. `cloudflare` sends through Cloudflare Email Sending's Workers binding, so it needs no
  API key, but the Worker needs the binding, named `EMAIL`, in `wrangler.jsonc`: `"send_email": [{ "name": "EMAIL" }]`.
  Without it, `status(env)` reports `EMAIL_BINDING_MISSING` and nothing is sent. A binding error is a `failed` send
  whose error is the binding's code, prefixed (`CLOUDFLARE_E_SENDER_DOMAIN_NOT_AVAILABLE`,
  `CLOUDFLARE_E_RECIPIENT_PLAN_RESTRICTED`, ...).
- `/readyz` (story 4.27): an assembled app with this brick answers `/readyz` with an `email` field, `{ provider,
  delivered }`, plus `warning` while mail only goes to the outbox, or `problem` (its name only) while a configured
  provider cannot send. It never holds a secret or an address, and it never changes `/readyz`'s status code. The
  manifest declares it (`worker.readyz: { field: "email", export: "emailReadiness" }`), so the assembler knows nothing
  about email.

- A host with another adapter passes it: `createTransactionalEmail({ adapters: { ...builtInEmailAdapters(), mine } })`.
- With a real provider selected, the outbox is not used: one send attempt, and a failure is reported (`failed`), never
  stored in the outbox instead. A provider that is unknown, or lacks its sender, settings or credentials, sends nothing:
  the send answers `not-configured`, an error is logged on every attempt, and `GET /message-outbox/status` answers 503
  with the problem. It never falls back to the outbox, and core-auth still answers its generic 200 (no enumeration).

## Delivery adapters

The brick never names a provider: each channel has a `provider` string, and the host passes one adapter per provider
string. The only built-in one is the outbox (above).

```ts
import { createMessageRoutes } from "@tangebricks/omnichannel-outbound";
import { createZeptoMailAdapter } from "@tangebricks/gateway-adapters/zeptomail";
import { createMetaWhatsAppAdapter } from "@tangebricks/gateway-adapters/meta-whatsapp";

app.route("/api", createMessageRoutes({
  adapters: { zeptomail: createZeptoMailAdapter(), "meta-whatsapp": createMetaWhatsAppAdapter() },
}));
```

- A channel whose provider has no adapter answers 503 `NOT_CONFIGURED` on send. With adapters configured, creating a
  channel for a provider none of them serves (and that is not `"outbox"`) is refused (400). With no host adapters (the
  assembled default) a channel for another provider can be recorded, but it stays unverified and nothing is sent; an
  `"outbox"` channel works.
- `send` returns `{ status: "sent", externalId }` or `{ status: "failed", error, retryable }`. The brick records
  `sent` only when the adapter returned a provider id; anything else is `failed`.
- **Retries.** Only a failure the provider says was not processed is tried again: an explicit 429, a 503 with
  `Retry-After`, or a provider throttling code. At most 3 attempts in all, after 250 ms and then 1 s, or after the
  provider's `Retry-After` up to 2 s. Any other 4xx or 5xx is not retried. The outcome is recorded once, with `attempts`.
- **Unknown outcome.** A network error, a timeout (the adapters give each request, reading the response body
  included, about 10 s) or an adapter that throws may come after the provider accepted the message, so it is never
  retried (a retry could deliver it twice): the dispatch is recorded `failed` with an error code ending in
  `UNKNOWN_OUTCOME`, and the message may in fact have been delivered. A request the egress guard refused before
  sending is `..._EGRESS_REFUSED` (definitely not sent).
- **Budget.** A whole send, retries included, has 20 s, and an attempt starts only while at least 10 s (the adapter
  timeout) remain. A retryable failure that cannot be retried within the budget is recorded as that failure (for
  example the provider's 429), not as an unknown outcome; when no attempt could start the dispatch is `failed`
  `SEND_BUDGET_EXHAUSTED` with 0 attempts. Verification code mails follow the same rules.
- **Templates.** `POST /messages/send` takes `template: { name, language?, variables? }` instead of, or with, `body`.

## Channels

`POST /messages/channels` (owner/admin):

```json
{
  "channelType": "email",
  "provider": "zeptomail",
  "senderAddress": "noreply@example.com",
  "config": { "region": "in" },
  "credentials": { "apiKey": "<Send Mail token>" }
}
```

- **Credentials (B9).** Secrets go in `credentials`, never in `config`. They are sealed with AES-GCM under the
  `PX_CHANNEL_CREDENTIALS_KEY` secret, with `workspace_id:channel_id` as associated data, so a ciphertext copied to
  another channel or workspace does not open. Without the secret, creating a channel with credentials answers 503
  `NOT_CONFIGURED`. List and create answers never include credentials, only `hasCredentials: true`.
- `config` holds non-secret settings only (at most 4096 characters of JSON). A key at any depth that contains `key`,
  `token`, `secret`, `password` or `authorization` is refused with 400, and so is config nested more than 8 levels deep
  or with more than 200 keys.
- `credentials` holds at most 16 string entries and 8192 characters of JSON (400 otherwise), so the sealed envelope
  always fits its column.
- `workflowSendAllowed` (default false): whether workflow runs may send through this channel. Only owners and admins
  set it, on create or with `PATCH /messages/channels/:id {"workflowSendAllowed": true}`.
- An email sender must be a valid address. Every sender is one address, without CR, LF or NUL.

## Sender verification (B8)

A channel is created with `verified: false`, and sending through an unverified channel answers 409
`SENDER_NOT_VERIFIED`. The adapter says how ownership is proven:

- **`credential`**: the provider confirms the sender belongs to the credentials (for the WhatsApp Cloud API, the
  phone-number id is readable with the channel's token). Checked when the channel is created, and again on
  `POST /messages/channels/:id/verify` with no body. A provider "no" leaves the channel unverified. A provider that
  cannot answer (429, 5xx, network error) is not a "no": the verified state is left as it was and verify answers 502
  `PROVIDER_UNAVAILABLE`.
- **`code`**: the brick sends a 6-digit one-time code to the sender address through the adapter, when the channel is
  created and on `POST /messages/channels/:id/verify` with no body (a new code replaces the old one). An admin confirms
  it with `POST /messages/channels/:id/verify {"code":"123456"}`. The code is stored only as a SHA-256 hash, expires
  after 15 minutes (410 `CODE_EXPIRED`) and allows 5 attempts (then 429 `TOO_MANY_ATTEMPTS`; ask for a new code). A
  wrong code is 400 `INVALID_CODE`. Each attempt is counted by one conditional database update before the code is
  compared, so parallel guesses all count; a code replaced by a newer one is refused (409 `CODE_SUPERSEDED`). At most 5
  codes are sent per channel per fixed hourly window, across create and re-verify, and at most 20 per workspace per
  hour across all its channels (counted with the SDK rate limiter; 429 `TOO_MANY_CODES`).
- A code mail the provider definitely refused clears that code (only that one: a newer code stored meanwhile stays)
  and answers 502 `VERIFICATION_NOT_SENT`. A code mail with an unknown outcome keeps the code, since it may have
  arrived, and answers 502 `VERIFICATION_OUTCOME_UNKNOWN`: check the sender's inbox, or ask for a new code later.

Only owners and admins may create channels, verify them, or send.

## Sending (B10) and history (B12)

- `recipient` is exactly one address or number: a comma or semicolon is refused, and so is CR, LF or NUL in the
  recipient or the subject. Email recipients must be valid addresses; WhatsApp and SMS recipients must be E.164
  (`+` and 7 to 15 digits).
- `GET /messages/history?limit=&offset=&channelId=`: `limit` is a whole number from 1 to 100 (default 50) and `offset`
  from 0 to 100000 (default 0); anything else is 400.

## Status webhooks

`POST /message-webhooks/:channelId` receives a provider's delivery-status webhook, and
`GET /message-webhooks/:channelId` answers a provider's subscription check (the WhatsApp Cloud API echoes
`hub.challenge` when `hub.verify_token` equals the channel's `verifyToken` credential). Give the provider this URL with
the channel's id, e.g. `https://<your app>/api/message-webhooks/<channel id>`. The webhook routes have their own route
prefix, so every `/messages` path stays behind the workspace guard (`/api/messages`, `/api/messages/*`).

- Neither route is behind the workspace guard: the provider calls them. The channel id (unguessable) names the
  channel; its own decrypted credentials check the signature (only adapters with a documented signature scheme handle
  webhooks). Bodies over 64 KiB are refused (413) before any check; both routes are rate-limited per IP.
- A forged or missing signature is 401. An unknown channel or an unknown dispatch is 200 `ignored`. Only dispatches of
  that channel, in that channel's workspace, are updated, and only forwards: sent -> delivered -> read, sent -> failed.
- Any other failure answers a generic 503 or 500 with no secret name or detail; the detail is logged with the channel id.
- **One webhook URL per Meta app.** A Meta app has a single webhook callback URL, so only the channel whose id is in
  that URL receives status updates. A second WhatsApp channel on the same app gets none (its dispatches stay `sent`)
  unless it uses its own Meta app.

## Workflow node

`omnichannel-outbound.send_message` as assembled sends through an `"outbox"` email channel with no adapter at all (the
outbox is built in; its output says `delivered: false`), and fails `NOT_CONFIGURED` for any other provider. A host with
adapters registers `createSendOutboundMessageExecutor({ adapters })` for that node type: it reads the message from the `in` port
(`{ recipient, body?, subject?, template?, channel? }`), or, when any of the node's `to`, `subject` and `body` settings is set, the message those settings give (since 2.1.0: the
recipient is then `to` alone, and a `to` that resolves to no text fails `SEND_TO_EMPTY` without sending), sends through the same dispatcher path in the run's verified
workspace (the node declares the `DB` binding and the `PX_CHANNEL_CREDENTIALS_KEY` secret), and throws on any refusal
or failed delivery. Anyone who can run a workflow could trigger it, so it sends only through a channel an owner or
admin marked `workflowSendAllowed`; any other channel refuses with `WORKFLOW_SEND_NOT_ALLOWED`.

## Migrations

- `0001`: `msg_channels`, `msg_dispatches`.
- `0002` (story 2.4): `msg_channels.verified`, `credentials_ciphertext`, `verify_code_hash`, `verify_code_expires_at`,
  `verify_code_attempts`, `verify_code_sends`, `verify_code_window_start`, `workflow_send_allowed`; `msg_dispatches`
  rebuilt with `attempts` and the `read` status.
- `0003` (story 3.3): `msg_outbox` (workspace data; erased and exported with the workspace) and
  `msg_transactional_outbox` (platform-wide, per user, 24 hours).

## Rate limits (manifest)

| Bucket | Route | Limit |
|--------|-------|-------|
| `messages-send` | `POST /messages/send` | 60/min per workspace |
| `messages-channel-create` | `POST /messages/channels` | 5/min per workspace |
| `messages-verify` | `POST /messages/channels/:id/verify` | 10/min per workspace |
| `messages-webhook` | `POST /message-webhooks/:channelId` | 300/min per IP |
| `messages-webhook-challenge` | `GET /message-webhooks/:channelId` | 30/min per IP |

`GET /message-outbox` and `/message-outbox/status` are not in this table on purpose: an assembled limiter runs before
the route, so it would count (and answer 429 to) callers the route must answer with a plain 404. The route limits
allowed readers itself (30/min per IP).
