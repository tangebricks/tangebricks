# Changelog

## 1.1.2 — hono 4.13.28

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
