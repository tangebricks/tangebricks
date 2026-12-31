# Cron & Distributed Alarms (`@tangebricks/cron-alarms`)

The Cron Alarms brick provides multi-tenant recurring schedule execution, distributed alarm management, execution history tracking, and failure reporting.

## Configuration: `CRON_WORKFLOW_TARGETS` (Story 0.20)

A schedule may start only the Workflow bindings the app lists in the `CRON_WORKFLOW_TARGETS` env var (a Worker `vars`
entry): a comma-separated list of binding names, for example `"REPORTS_WF,NIGHTLY_SYNC_WF"`. Entries are trimmed and
empty entries ignored.

- An app made with tangebricks, or deployed from Studio, does not set it: a schedule there does not start one of the app's
  workflows yet. Set it yourself, with a binding for each Workflow you wrote.
- Unset or empty: no Workflow target is allowed. URL targets (`targetUrl`) are unaffected and keep the SSRF guard.
- `POST /api/schedules` with a `targetWorkflowId` not on the list answers `400 { error, code: "WORKFLOW_TARGET_NOT_ALLOWED" }` and writes nothing.
- The list is checked again when a schedule fires. A target removed from the list since the schedule was made is recorded
  as a failure (`NOT_ALLOWED: ...`) and its binding is never called. A listed name with no binding is `NOT_CONFIGURED`.
  There is no fallback runner.
- The list is app configuration only; no route lets a workspace change it. Code embedding `CronService` directly may
  pass `allowedWorkflowTargets` in its options instead, which takes precedence over the env var.

## When a schedule runs

A cron expression has five fields: minute, hour, day of month, month, day of week (0 is Sunday). Each is `*`, a number, a range
(`1-5`; `22-2` goes round) or a step (`*/15`). `0 9 * * 1-5` is 09:00 from Monday to Friday. When both day fields are set, a day that fits
either of them counts, as in standard cron.

**Times are in UTC.** `timezone` is stored with the schedule and does not change when it runs; the answer to `POST /schedules` says so when
it is another zone. Until 2.0.0 only the minute was read.

## Concurrency & Execution Semantics (Story UC7.6)

### Atomic CAS Slot Claim
To prevent race conditions, concurrent double-firing, and overlapping executions from long-running tasks or Cloudflare platform re-deliveries:
- Invocations atomically claim a schedule slot via a Compare-And-Set (CAS) query:
  ```sql
  UPDATE cron_schedules
  SET next_run_at = ?, last_run_at = ?
  WHERE id = ? AND next_run_at = ? AND active = 1
  RETURNING id
  ```
- Only the invocation that receives a returned row proceeds with triggering the schedule.
- All competing or overlapping concurrent dispatcher invocations receive zero rows and return immediately without creating duplicate history entries or triggering duplicate runs.
- The assembled shell's top-level `scheduled()` handler claims the due rows of `px_schedules` in one conditional `UPDATE` before it calls the brick, so an overlapping run gets none of them.

### Deterministic Target Invocation & Deduplication
- **Workflows (`target_workflow_id`)**: Invokes the Workflow binding using a deterministic instance ID:
  ```
  <scheduleId>-<slot>        for example cron_0123456789abcdef0123456789abcdef-20261231T152500000Z
  ```
  Cloudflare allows letters, digits, `-` and `_` in it, and 100 characters. Because Cloudflare Workflows deduplicates instance IDs within the retention window, any redelivered alarm is safely ignored by the engine.
- **HTTP URLs (`target_url`)**: Outbound webhook calls transmit the deterministic ID in the `Idempotency-Key` header:
  ```http
  Idempotency-Key: cron:<scheduleId>:<slotIso>
  ```
  The target endpoint can use this header to deduplicate duplicate webhook dispatches.

### A schedule that calls the app itself
`targetUrl` can be an address of the same app. The call is a `POST` from outside: it has no session and no API key, so it reaches only a
route that is open to anybody. It needs the compatibility flag `global_fetch_strictly_public` in the app's `wrangler.jsonc`. A deploy from
Studio and a new app have it; without it Cloudflare answers 404 (error 1042) on a `workers.dev` address.

What keeps this from going round in circles: a schedule starts at most once a minute (10 times when it catches up), it follows at most
5 redirects, and no route of this brick runs a schedule. A route of your own that calls a schedule's address again is a chain of calls, which
Cloudflare ends after 16 Workers (error 1019). A route that starts something for later, such as a workflow that
calls the route again, has no such end: do not build one.

### Missed-Run Catch-Up Policies (`catch_up`)
When a Worker is offline, redeploying, or delayed such that one or more schedule intervals were missed, `cron-alarms` applies the declared `catch_up` policy:

| Policy | Behavior |
| --- | --- |
| `once` *(default)* | Fires a single execution for the current run, advancing `next_run_at` to the next upcoming interval in the future. |
| `all` | Sequentially catches up each missed interval slot up to `max_catch_up` (default and maximum 10; a request above 10 gets 400, and an older row above 10 is clamped to 10 when it fires), recording individual execution history records for each slot. |
| `skip` | Bypasses all overdue slots (0 target invocations), advances `next_run_at` to the upcoming future slot, and records a single history record with `status: "missed"`. |

These policies are for an outage of up to a day. After a longer sleep (the app was switched off, or was deployed by a Studio whose apps did not
run their jobs yet) every overdue schedule moves to its next slot, and nothing is called.

### Execution History & Outcome Status
Execution status is dynamically computed from actual target outcomes and never hardcoded:
- `success`: Target workflow created or HTTP endpoint returned 2xx.
- `failure`: Target workflow `.create()` threw, network error occurred, or HTTP endpoint returned 4xx/5xx; the error message is recorded in `response_summary`.
- `failure` with `NO_OUTCOME` in `response_summary`: the run started and has not reported how it went. The row is written before the target is called, so while a call runs it says this too. If it stays, the run was cut off: the target may or may not have been called, and it is not called again for that slot.
- `missed`: Schedule was skipped due to the `skip` catch-up policy.
