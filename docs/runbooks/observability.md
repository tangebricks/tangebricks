# Runbook: Workers Observability Preset, Logpush & Tail Worker Alerts

## Overview
tangebricks provides a production observability preset configured through a single blueprint field. When enabled, it provisions:
1. **Workers Logs & Traces:** Real-time log capture and invocation tracing enabled natively on Cloudflare Workers.
2. **Logpush Readiness:** Metadata flag enabling Logpush trace streaming to long-term audit/analytics storage (R2, S3, Datadog, Splunk).
3. **Tail Worker Alert Path:** A dedicated tail consumer Worker (`<project>-tail`) that receives invocations asynchronously, filters for failures and 5xx errors, scrubs secrets via `@tangebricks/telemetry` value patterns, and dispatches HMAC-signed alert batches to an alert webhook.

---

## 1. How to Enable in Blueprints

In your project blueprint (`blueprint.json`), add the `observability` configuration:

```json
{
  "project": "my-service",
  "bricks": [
    "multi-workspace",
    "credit-wallet"
  ],
  "observability": {
    "logs": true,
    "logpush": true,
    "alerts": {
      "webhookSecret": "PX_ALERT_WEBHOOK_URL"
    }
  }
}
```

### Configuration Options
- **`logs` (boolean, optional):** Workers Logs are on unless this is `false` (story 4.28). On, `wrangler.jsonc` and the upload metadata carry `observability: { enabled: true, head_sampling_rate: 1 }`; `false` leaves `observability` out. See [Workers Logs: on by default](#workers-logs-on-by-default).
- **`logpush` (boolean, optional):** Enables Logpush ingestion for the Worker (`logpush: true`) in `wrangler.jsonc` and upload metadata.
- **`alerts` (object, optional):**
  - **`webhookSecret` (string, optional):** Environment variable or secret name holding the destination webhook URL (defaults to `"PX_ALERT_WEBHOOK_URL"`).
  - **`signingSecret` (string, optional):** Environment variable holding the HMAC secret used to sign alert POSTs (defaults to checking `PX_ALERT_SIGNING_SECRET`, then `PX_ALERT_SECRET`; since story 1.17 the control-plane `PX_TELEMETRY_SECRET` is never used to sign alerts).

When `alerts` is specified, the assembler emits:
- `wrangler.jsonc`: configures `tail_consumers: [{ service: "<project>-tail" }]`.
- `tail/src/index.ts`: the tail Worker alert handler with pattern scrubbing and signing.
- `tail/wrangler.jsonc`: configuration for the `<project>-tail` Worker.

The deploy provisioner automatically uploads the tail Worker script to Cloudflare before uploading the primary Worker. Teardown removes both scripts safely in reverse dependency order.

### Workers Logs: on by default

Every app has Workers Logs on, written out in `wrangler.jsonc` so you can see and change it:

```jsonc
"observability": { "enabled": true, "head_sampling_rate": 1 }
```

- **Turn them off:** set `"observability": { "logs": false }` in the blueprint and assemble again, or, in an app
  made with `npm create` or ejected, delete the `observability` block from `wrangler.jsonc` (or set
  `"enabled": false`) and deploy.
- **Sample fewer requests:** lower `head_sampling_rate` in `wrangler.jsonc` (`0.1` keeps one request in ten). A
  failure line is only kept when its request is sampled.
- **What it costs** (Cloudflare Observability pricing, checked 2026-12-20, in effect from 2026-12-01): Free includes
  0.5 GB of logs and traces a day per account, kept 7 days; past that Cloudflare stops ingesting until 00:00 UTC and the
  app keeps serving. Paid includes 50 GB ingested and 10 GB-month stored per billing cycle, then $0.25 per GB and
  $0.10 per GB-month. One log line can be at most 256 KB.
- **What the app writes:** every response carries `x-request-id`, and each response of 400 or more (or thrown error)
  writes one JSON line with the request ID, the route pattern, the status and the error code, never a message, header,
  query or body. See [Find a failing request by its ID](../troubleshooting.md#find-a-failing-request-by-its-id).
  Successful requests add nothing beyond Cloudflare's own invocation log.

Sources: <https://developers.cloudflare.com/observability/pricing/>,
<https://developers.cloudflare.com/workers/observability/logs/workers-logs/>.

### Send errors to Sentry or another service

Off by default. An app can set one function that is told about each unhandled request error, so that it can pass it on.
It needs an `@tangebricks/sdk` newer than 0.6.0.

**Turn it on.** Write the function in a file of your own, then change one line of `src/index.ts`:

```ts
import { reportError } from "./report-error.ts";

app.use("*", requestIds({ reportError })); // was: requestIds()
```

This is for an app made with `npm create` or ejected, where `src/index.ts` is yours. Assembling from a blueprint writes
the file again without your change. To turn it off, put `requestIds()` back.

**When it is called.** Once for each error that a route or middleware threw and nothing caught, when the response is a
5xx. It is not called for a 4xx, or for a 5xx the app answered itself without throwing; those have only their log line.
A tool call through `/mcp` runs a route inside the app: an error there is reported for that route, although `/mcp` itself
answers 200 with the tool's failure in it.

**What it gets.** One object:

| Field | Value |
|---|---|
| `requestId` | The ID in the log line and in the response's `x-request-id`, to [find the log line](../troubleshooting.md#find-a-failing-request-by-its-id) with |
| `method` | A standard HTTP method, otherwise `OTHER` |
| `route` | The route's pattern (`/api/workspaces/:id`), never the path that was asked for; `unknown` when none matched |
| `status` | 500 to 599 |
| `errorName` | The error's name when it looks like a class name ending in `Error` or `Exception` (`TypeError`), otherwise `Error` |
| `workspaceId` | The workspace the request was checked for; left out when it did not get that far |

- **The error's message and stack are left out on purpose.** They often quote user input, SQL values or another service's
  answer, and no filter finds every name or address in them. The URL, body, headers and cookies are left out too.
  Don't build an error's `name` from user data.
- A caller can choose the request ID by sending its own `x-request-id`. It then appears in the response, the log line and
  the report as sent, so callers must not put anything private in it.
- `workspaceId` is random in an app made with tangebricks, but it does point to one customer. Send it to another company
  only if your privacy terms allow it. The example below doesn't.

The second argument is `{ env, signal }`. `env` holds all the Worker's bindings and secrets, so read your service's key
from it and never send `env` itself.

**It can't change or hold up a response.** It starts after the response has been returned, under `waitUntil`. If it throws,
rejects or takes more than 5 seconds, the app writes one line, `{"level":"warn","event":"error_report_failed",...}`, with
the request ID and the reason (`failed` or `timeout`), but not the function's own error. At 5 seconds `signal` is aborted,
so pass it to `fetch`. A report is tried once. Code that keeps the CPU busy can't be interrupted, so keep the function
to one `fetch`.

**Queues, cron jobs and workflows are not covered.** They are not requests: they have no request ID and don't pass through
the app's middleware. A queue or cron handler that throws shows in Workers Logs and in the
[tail Worker alerts](#3-tail-worker-alert-path--payload-shape) below; a failed workflow run is listed under Workflows in
the Cloudflare dashboard. An error thrown while a response is
already streaming is not reported either.

#### Example: Sentry

This uses `fetch` and Sentry's documented envelope format, with no added package. **It has not been run against Sentry**,
only against a stand-in in this repository's tests. Send yourself a test error before you rely on it.

```ts
// src/report-error.ts
import type { ReportError } from "@tangebricks/sdk";

export const reportError: ReportError = async (report, { env, signal }) => {
  const dsn = env.SENTRY_DSN;
  if (typeof dsn !== "string" || dsn === "") return;
  // A DSN is https://<key>@<host>/<project id>
  const { protocol, host, username: key, pathname } = new URL(dsn);
  const path = pathname.replace(/\/+$/, "");
  const cut = path.lastIndexOf("/");
  const url = `${protocol}//${host}${path.slice(0, cut)}/api/${path.slice(cut + 1)}/envelope/`;

  const eventId = crypto.randomUUID().replaceAll("-", "");
  const now = new Date().toISOString();
  const place = `${report.method} ${report.route}`;
  const event = {
    event_id: eventId,
    timestamp: now,
    platform: "javascript",
    level: "error",
    transaction: place,
    exception: { values: [{ type: report.errorName, value: `${report.status} at ${place}` }] },
    fingerprint: [report.errorName, place],
    tags: { request_id: report.requestId, status: String(report.status) },
  };
  const envelope = [{ event_id: eventId, sent_at: now }, { type: "event" }, event];

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-sentry-envelope",
      "x-sentry-auth": `Sentry sentry_version=7, sentry_client=my-app/1.0, sentry_key=${key}`,
    },
    body: envelope.map((part) => JSON.stringify(part)).join("\n"),
    signal,
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error("Sentry refused the event");
};
```

Set the DSN with `npx wrangler secret put SENTRY_DSN`. Sentry's formats:
<https://develop.sentry.dev/sdk/foundations/transport/envelopes/>,
<https://develop.sentry.dev/sdk/foundations/transport/event-payloads/>.

---

## 2. Where Logs and Traces Are

### Cloudflare Dashboard
1. Log in to the Cloudflare Dashboard.
2. Navigate to **Workers & Pages** > Select your Worker (`<project>`).
3. Click the **Logs** / **Observability** tab to inspect invocations, CPU time, uncaught exceptions, and status codes.

### Real-Time Streaming via Wrangler
To stream real-time logs in your terminal:
```bash
wrangler tail <project>
```
To monitor the tail alert processor Worker itself:
```bash
wrangler tail <project>-tail
```

---

## 3. Tail Worker Alert Path & Payload Shape

### Filter Criteria
The tail handler processes every trace item emitted by the parent Worker and filters for events meeting any of the following criteria:
- `outcome !== "ok"` (e.g. `exception`, `exceededCpu`, `exceededMemory`, `unknown`)
- `exceptions.length > 0`
- HTTP response status code >= 500 (`response.status >= 500` or `event.response.status >= 500`)

If no events meet these criteria, the batch is dropped and no webhook request is sent.
If the alert webhook URL is not set in the environment, the event is silently dropped without throwing.

### Secret Scrubbing
Before alert payloads leave the Cloudflare account, the JSON payload is scrubbed using `@tangebricks/telemetry` value patterns (`scrubValuePatterns`). Sensitive tokens are replaced with kinded placeholders:
- Stripe API keys (`sk_live_...`, `rk_live_...`) -> `[REDACTED:stripe]`
- JWT and Bearer tokens -> `[REDACTED:bearer]`
- Private keys (`-----BEGIN PRIVATE KEY-----`) -> `[REDACTED:private_key]`
- URL query parameters (`?key=...`, `?token=...`) -> `[REDACTED:url_query]`

### Alert Payload Shape
The alert webhook receives a `POST` request with `Content-Type: application/json` formatted as:

```json
{
  "type": "tail_alert",
  "service": "my-service",
  "timestamp": "2026-11-06T18:30:00.000Z",
  "batchSize": 1,
  "events": [
    {
      "outcome": "exception",
      "scriptName": "my-service",
      "eventTimestamp": 1700000000000,
      "exceptions": [
        {
          "name": "StripeError",
          "message": "Payment processing failed: [REDACTED:stripe] insufficient funds",
          "timestamp": 1700000000000
        }
      ],
      "event": {
        "request": {
          "url": "https://my-service.workers.dev/api/checkout",
          "method": "POST"
        },
        "response": {
          "status": 500
        }
      }
    }
  ]
}
```

### HMAC Signature Header
Alert deliveries include the signature header:
```
x-px-signature: sha256=<hex-digest>
```
The signature is generated using HMAC-SHA256 over the raw JSON payload. Your receiving endpoint can verify this header using `verifyTelemetrySignature` from `@tangebricks/telemetry`.

---

## 4. How to Test with Wrangler Tail

1. In one terminal, begin streaming tail alerts:
   ```bash
   wrangler tail <project>-tail
   ```
2. Trigger an application error or simulated 500 in your deployed Worker:
   ```bash
   curl -i -X POST https://<project>.<subdomain>.workers.dev/api/cause-error
   ```
3. Observe the tail worker receiving the event, filtering `outcome !== "ok"`, scrubbing any secrets, and dispatching the HTTP POST to your alert receiver.

---

## 5. Logpush Job Creation (Manual Account-Level Setup)

Logpush pushes batches of Worker invocation logs directly to object storage or third-party monitoring vendors. Because Logpush requires account-level permissions and vendor-specific destination credentials, Logpush jobs are created at the account level rather than per-deploy.

### Prerequisites
- Cloudflare Workers Paid or Enterprise plan.
- Destination storage or service credentials (e.g. Cloudflare R2 bucket, AWS S3 bucket, Datadog API key, Splunk HEC).

### Step-by-Step Dashboard Setup
1. In Cloudflare Dashboard, go to **Analytics & Logs** > **Logpush**.
2. Click **Create a Logpush job**.
3. Under **Select dataset**, select **Workers Trace Events**.
4. Choose your destination (e.g. **Cloudflare R2**, **Amazon S3**, **Datadog**).
5. Enter destination credentials and run the ownership challenge verification.
6. Under **Filter events**, specify:
   - Service: select your Worker (`<project>`).
7. Save and enable the Logpush job.

### Cloudflare API Setup
You can also automate Logpush creation in your organization's terraform/infrastructure repo via the Cloudflare API:
```bash
curl -X POST "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/logpush/jobs" \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "tangebricks-workers-logpush",
    "dataset": "workers_trace_events",
    "filter": "{\"where\":{\"and\":[{\"key\":\"ScriptName\",\"operator\":\"eq\",\"value\":\"my-service\"}]}}",
    "destination_conf": "r2://<bucket-path>?account-id=<account-id>&access-key-id=<key>&secret-access-key=<secret>",
    "enabled": true
  }'
```
