# Changelog

## 1.1.2 — hono 4.13.26

### Security

- hono 4.13.26 (from 4.13.20), which fixes GHSA-fchq-xxfc-3c5m. The flaw is in Hono's AWS Lambda adapters, which this
  brick does not use; no code change. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.1.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- Entity writes check `dynamic-entities/entities.create`, `entities.update` and `entities.delete` (every member by
  default, as before) with the sdk's `requirePermission`, for every declared entity. Manifest `permissions` and
  `permissionHelpers` (`mayWrite`). No behaviour change.

## 1.0.0 — initial versioned release
