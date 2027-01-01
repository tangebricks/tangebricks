# Webhook Gateway (`@tangebricks/webhook-gateway`)

The Webhook Gateway provides multi-tenant inbound and outbound webhook handling, cryptographic signature verification (HMAC-SHA256, Stripe Signature, and Shared Secret), secret rotation grace periods, payload truncation defenses against D1 row exhaustion DoS, and idempotency deduplication.

## Security & Verification Schemes

By default, the gateway enforces cryptographic verification on all inbound webhooks:
- `stripe-signature`: Verifies timestamp tolerance (5-minute replay window) and v1 HMAC signature against sealed `px_connections` credentials.
- `hmac-sha256`: Constant-time HMAC-SHA256 verification using secret keys (`X-Hub-Signature-256`, `X-Signature-SHA256`).
- `shared-secret`: Constant-time string comparison for token-authenticated endpoints (`X-Webhook-Secret`, custom headers).

### What counts as one event

Each delivery to `/api/webhooks/in/:subscriptionId` is stored once per event id, and a repeat is answered with
`deduplicated: true`. The id comes from the body:

1. the field named by the subscription's `eventIdPath` (default `id`), when it is a text or a whole number;
2. otherwise `body:` and the SHA-256 of the whole body. When the scheme signs an id header (`{id}`), it is `signed:` and the SHA-256
   of that id and the body.

Other headers never give the id, because the signature does not cover them. So when there is no id in the body, two events with exactly
the same body are one event, also days apart. If your sender repeats a body on purpose, have it put an id or a time in it.

With `shared-secret` nothing in the request is signed: the secret proves who is calling, not that the body is unchanged. Whoever
has the secret can send any body with any id. Use a signature scheme when the sender has one. With `none` (development only)
nothing is checked at all. In both, event ids only keep an honest sender's retries apart from new events.

### Limits

- A body is at most 256 KB (413 `PAYLOAD_TOO_LARGE`), whether or not the request says how long it is.
- 300 new events a minute for each subscription, and 300 correctly signed calls for each endpoint of `/api/webhooks/ingress/:slug`,
  which does not look for repeats (429 `RATE_LIMITED`; change it with `PX_RATE_LIMITS`, buckets
  `webhook-in` and `webhook-ingress`). A call is counted after its signature is checked, so calls by others do not use up the
  sender's allowance, and write nothing to the database. Refused calls have no limit here; for that, use a rate limiting rule in Cloudflare.

### The signing secret

A subscription has its own `signingSecret`, or names a stored connection with `connectionRef`. The connection must belong to the
subscription's workspace or be shared by the project (workspace `default`), and be of the app's own project
when the app has `PX_PROJECT_ID`. Any other is treated as one that does not exist.

### Starting a workflow

The brick stores deliveries. It starts a workflow only through the `onTriggerWorkflow` of an adapter that your own code passes to
`createWebhookRoutes`; the assembled app passes none, and then `runId` in the answer is `null`. When the adapter throws, the delivery
is not kept and the sender's retry calls it again, so throw only when nothing was started.
Answer fast: a retry that arrives while the adapter is still working is answered as a repeat. If the Worker stops between storing
the delivery and starting the workflow, the delivery stays stored without a run.

### Development Flag (`PX_WEBHOOK_ALLOW_UNSIGNED`)

Unsigned webhooks (`verifier: "none"`) are **forbidden by default** across all environments:
- Attempting to register an endpoint or subscription with `verifier: "none"` returns HTTP `400 WEBHOOK_VERIFIER_NONE_FORBIDDEN`.
- Inbound requests for any stored subscription with `verifier = 'none'` return HTTP `401 WEBHOOK_VERIFIER_NONE_FORBIDDEN` and never invoke workflows.

To enable unsigned webhooks for local development (`wrangler dev`) or on a deployment behind the access key:
1. Set the environment variable / binding: `PX_WEBHOOK_ALLOW_UNSIGNED="dev"`, or pass option `allowUnsignedForDev: true` to `createWebhookRoutes` / `WebhookService`.
2. When enabled, unsigned webhooks are accepted and emit a `webhook.unsigned_accepted` telemetry warning event.
3. For endpoint ingress, accepted unsigned delivery rows record `signature_verified = 0`.

### Refused on public deployments

A deployment is public when its identity is a real guard (`core-auth`, `oidc-verify`): its `/api` routes answer without the access key, whatever the environment is called. With the flag, anyone could post an unsigned webhook to it, so:

- A deploy plan for `production` refuses the flag with `DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION`.
- A plan for any other public deployment (preview, staging) refuses it with `DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY`.
- A Studio or MCP deploy, promotion or rollback checks again just before the upload, and writes nothing when it refuses. If the Worker still holds a secret of that name from before, it is deleted before the public build is uploaded.
- `npm run deploy` in an app made with `npm create` refuses it for staging and production.

The value `"dev"` is refused wherever it is set. A secret named `PX_WEBHOOK_ALLOW_UNSIGNED` is refused by its name, because a plan cannot read its value. Local development, and a deployment behind the access key (the stub identity, not in production), keep the flag.

No check covers a plain `wrangler deploy` of an ejected app, a value set by hand on a running Worker (dashboard, `wrangler secret put`, or the deploy package's `putSecret`) until its next deploy, or the `allowUnsignedForDev: true` option in your own code. Do not use them on a public Worker.
