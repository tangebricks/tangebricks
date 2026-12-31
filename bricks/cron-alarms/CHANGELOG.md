# Changelog

## 2.0.0 — a schedule runs at the time it says

### Breaking

- **All five fields of a cron expression count.** Until now only the minute did: `0 9 * * *` ran every hour, and `0 0 1 * *` too.
  It now runs once a day at 09:00 UTC, and the other on the first of the month. An expression with only a minute (`*/5 * * * *`)
  runs as before.
  - What to change: look at your schedules with an hour, day, month or weekday in them. If one was meant to run every hour,
    write `0 * * * *`.
  - A stored next run that the expression does not name is moved to the right one, without a run.
- **After a sleep nothing old is run.** When the app did not run its jobs for more than a day, a schedule that is overdue moves to its
  next slot, whatever its catch-up policy. A shorter gap follows the policy as before. The assembled app of this release tells
  the brick; code that calls `CronService` itself can pass `firesFrom`.
- A schedule that was paused and is switched on again waits for its next time. It used to run once at once for the time it was off.
- `POST /schedules` refuses a date that never comes (`0 0 31 2 *`) with 400. A stored one is switched off when it is due.

- The id of a Workflow instance that a schedule starts is `<schedule id>-<time without punctuation>`. It was `cron:<id>:<time>`, with
  characters that Cloudflare does not allow in an id. The same slot still gives the same id. The `Idempotency-Key` of a call to a web address
  stays as it was.

### Fixed

- **A run that is cut off leaves a trace.** The history row is written when a schedule moves on, before its target is called. If the
  run stops there, the row stays a `failure` that begins with `NO_OUTCOME`: the target may or may not have been called, and it is
  not called again for that time. Until now such a slot was missing from the history. While a call is running its row says the same.
- When the history row can't be written, the schedule stays due and nothing is called; the next run takes it.

### Added

- `POST /schedules` with a `timezone` other than UTC answers with a `notice`: the zone is stored and does not change when the schedule
  runs. That was so before, and nothing said it.
- `matchesCron` and `nextRunOrNull`.

## 1.0.2 — hono 4.13.28

### Changed

- The README says that a deployed app sets no `CRON_WORKFLOW_TARGETS`, so a schedule does not start its workflows yet.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
