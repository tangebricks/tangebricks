# Changelog

## 1.0.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## Unreleased (story 2.6: declared override capability)

- `flagOverrides`, declared in `worker.capabilityExports` for `feature-flags`: `list`, `set` and `clear` one
  workspace's override for another brick (platform-admin), under the same rules as the workspace routes. A flag must be
  defined, and `allowOverrides` (the app's `allowWorkspaceOverrides` setting, which the assembler hands the taking brick
  through `$capabilitySetting`, to first-party consumers only) must be true for a set or a clear (story 1.12). Each write
  is guarded by the value read before it and by an optional sdk workspace guard (for example: not being deleted), and
  answers `NOT_APPLIED` when the guard fails; a set to the current value and a clear of no override are no-ops.
  `alongside` takes sdk `afterChange` audit statements for the same workspace only (checked at run time), or a function
  building them from the value read; they run right after the write in its batch. `get()` reads one override.

## 1.0.0 — initial versioned release
