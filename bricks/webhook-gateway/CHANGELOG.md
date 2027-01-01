# Changelog

## 2.0.0 — what counts as one event, and limits for the public routes

### Breaking

- **The event id of a delivery comes from the body.** It is the field of the subscription's `eventIdPath`; when the body has none
  there, it is `body:` and the SHA-256 of the whole body (`signed:` and that of id and body, when the
  scheme signs an id header). `X-Webhook-Delivery`, `X-Delivery-Id`, `X-Event-Id` and `X-Request-Id` are no longer used.
  - What to change: if your sender puts an id only in a header, set `eventIdPath` to a field of the body that is different for
    each event. Without one, two events with exactly the same body are one event.
  - An id is a text or a whole number. An id of more than 255 characters is stored as `id:` and its SHA-256.
  - A delivery stored before the upgrade is still known when the sender repeats it as it was.
- **A body can be at most 256 KB** on `/webhooks/in/:subscriptionId` and `/webhooks/ingress/:slug`. A larger one gets 413
  `PAYLOAD_TOO_LARGE`.
- **`connectionRef` finds only a connection of the subscription's own workspace, or one the project shares** (workspace `default`),
  as a workflow step does. In an app that knows its project (`PX_PROJECT_ID`) the connection must be of that project. Any other
  is treated as one that does not exist.
- **A signature scheme of your own must sign the body:** its `signedPayload` has to contain `{body}`. One without it is refused, and so are
  the calls of a subscription that has one.
- **`runId` is `null` when no workflow was started**, in the answer of `/webhooks/in/:subscriptionId` and in
  `px_webhook_deliveries`. A deployed app does not start workflows from webhooks yet, so there it is always `null`. It was an
  id of a run that did not exist. Telemetry events of an adapter can have `runId: null` too, and `trigger.fired` is sent only when
  the adapter has `onTriggerWorkflow`.

### Security

- The signature scheme of a subscription is read from its own row. A verifier that nothing knows refuses the call.
- The text that is checked against a signature holds the body exactly as it was sent. A body with `$$`, `$&` or `{timestamp}` in
  it, or a byte order mark before it, was refused although its signature was right.

### Fixed

- **Only correctly signed calls count towards the rate limit** of 300 a minute, and on `/webhooks/in/:subscriptionId` only new events:
  a repeat does not count. The buckets are still `webhook-in` and `webhook-ingress` in `PX_RATE_LIMITS`. An app that mounts the SDK's
  limiter on these routes itself can take it out.
- With a shared secret, events without an id in the body are told apart. They all counted as one event.
- When an adapter's `onTriggerWorkflow` throws, the delivery is not kept, so the sender's retry starts the workflow. The retry was
  answered as a duplicate. Throw only when nothing was started.
- Each delivery has a line in the app's log (`px_logs`), as `trigger.fired` or `webhook.received`. When the line can't be written, the
  Worker's own log says so.

## 1.0.2 — hono 4.13.28

### Changed

- The summary of the Inbound Webhook step says what the step is. It no longer says that a webhook starts a workflow, which
  it does not do in a deployed app yet.
- A privacy export lists `wh_endpoints` without `signing_secret` and `previous_secret`, and `wh_subscriptions` without
  `signing_secret`: the keys that sign and check webhooks.
- A privacy export lists `px_connections` without `ciphertext_b64` and `iv_b64`, the encrypted key, and says so under
  `$omitted_columns` with the reason. An erasure still deletes the whole row.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
