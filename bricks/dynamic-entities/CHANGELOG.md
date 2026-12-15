# Changelog

## 1.1.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- Entity writes check `dynamic-entities/entities.create`, `entities.update` and `entities.delete` (every member by
  default, as before) with the sdk's `requirePermission`, for every declared entity. Manifest `permissions` and
  `permissionHelpers` (`mayWrite`). No behaviour change.

## 1.0.0 — initial versioned release
