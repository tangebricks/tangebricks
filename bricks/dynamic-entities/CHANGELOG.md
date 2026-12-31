# Changelog

## 1.2.0 — the create_record step writes the record (story 14.50); hono 4.13.28

### Changed

- The summary of the Entity Record Created step says what the step is. It no longer says that a new record starts a
  workflow, which it does not do in a deployed app yet.

### Fixed

- **`dynamic-entities.create_record` writes a record.** The step answered `created: true` and stored nothing; in a deployed
  app it failed with `NOT_CONFIGURED`. It now stores the record on its input as `POST /api/<entity>` does, with the same
  checks, in the workspace of the run, and answers the stored record with its `id`. A step that runs again after an
  interruption finds the record it already made. An entity that is not declared, or a record that does not pass, fails the
  step, names the field and writes nothing.
  - **Before you deploy**, look at the workflows that have this step: their runs start to write rows.
  - A run has no signed-in user, so `entities.create` is not asked. See the README.

### Added

- `createEntityRecordExecutor({ entities })` makes the step for an app that runs workflows itself; pass the app's
  `src/entities.json`. `executeEntityCreateRecord`, which knows no entities, now fails with `NOT_CONFIGURED`.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.1.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- Entity writes check `dynamic-entities/entities.create`, `entities.update` and `entities.delete` (every member by
  default, as before) with the sdk's `requirePermission`, for every declared entity. Manifest `permissions` and
  `permissionHelpers` (`mayWrite`). No behaviour change.

## 1.0.0 — initial versioned release
