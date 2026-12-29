# Webhook Gateway (`@tangebricks/webhook-gateway`)

The Webhook Gateway provides multi-tenant inbound and outbound webhook handling, cryptographic signature verification (HMAC-SHA256, Stripe Signature, and Shared Secret), secret rotation grace periods, payload truncation defenses against D1 row exhaustion DoS, and idempotency deduplication.

## Security & Verification Schemes

By default, the gateway enforces cryptographic verification on all inbound webhooks:
- `stripe-signature`: Verifies timestamp tolerance (5-minute replay window) and v1 HMAC signature against sealed `px_connections` credentials.
- `hmac-sha256`: Constant-time HMAC-SHA256 verification using secret keys (`X-Hub-Signature-256`, `X-Signature-SHA256`).
- `shared-secret`: Constant-time string comparison for token-authenticated endpoints (`X-Webhook-Secret`, custom headers).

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
