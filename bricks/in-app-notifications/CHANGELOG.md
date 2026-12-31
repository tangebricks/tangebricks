# Changelog

## 3.2.0 — the send step stores the notification (story 14.50); hono 4.13.28

### Fixed

- **`in-app-notifications.send` stores the notification.** The step answered `delivered: true` and stored nothing; in a
  deployed app it failed with `NOT_CONFIGURED`. It now stores the notification on its input as `POST /notifications` does,
  for a member of the run's workspace, once per step of a run. `userId`, `title` and `body` are required. Somebody who is
  not a member is refused (`NOT_A_MEMBER`).
  - **Before you deploy**, look at the workflows that have this step: their runs start to notify people.
  - A run has no signed-in user, so `notifications.send` is not asked. See the README.

### Added

- `createSendInAppNotificationExecutor()`, which makes the step for an app that runs workflows itself.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 3.1.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 3.1.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_notifications`,
  `get_unread_notification_count` and `send_notification` (with an `idempotencyKey` argument) are tools, each the HTTP
  request with the same `notifications.send` check; the routes that act on the caller's own notifications (exempt
  `self`) are not, since a key acts for a workspace, not a person. `CreateNotificationSchema` is now exported from the
  package. No behaviour change over HTTP.

### Also in this version (story 3.8)

- Manifest only: each `permissionExempt` entry names its `kind` (`"self"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change.

## 3.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- A caller refused on `POST /notifications` now gets 403 `FORBIDDEN_PERMISSION` (with
  `permission: "in-app-notifications/notifications.send"`) instead of `FORBIDDEN`. A signed-in caller without a verified
  workspace context gets 403 `FORBIDDEN_PERMISSION` too. Clients: match the new code; the status is unchanged.
- `NotificationService.delete` is renamed `deleteForUser` (same arguments and result).

### Added

- `POST /notifications` checks `in-app-notifications/notifications.send` (owner or admin by default, as before) with the
  sdk's `requirePermission`.
  With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
- Manifest `permissions`, and `permissionExempt` (with their guards) for marking read, marking all read and deleting:
  they act on the caller's own notifications only.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
  `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `NOT_A_MEMBER`, `NOT_FOUND`,
  `IDEMPOTENCY_KEY_REUSED`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
- `PATCH /notifications/:id/read` and `DELETE /notifications/:id` need the verified workspace: without it they answer
  400 `MISSING_WORKSPACE_CONTEXT` (they are behind the workspace guard in an assembled app, so a guarded app sees no
  change). `NotificationService.markAsRead`, `existsForUser` and `delete` take a required `workspaceId`.

### Added

- `POST /notifications` honours an `Idempotency-Key` header (1 to 200 characters): the notification is stored once per
  key in the caller's workspace. A retry with the same content (user, title, body, type, action URL and metadata)
  answers 200 with the stored notification (`replayed: true`); the same key with different content answers 409
  `IDEMPOTENCY_KEY_REUSED`. Racing retries store one row. Without the header nothing changes. New
  `NotificationService.createOnce`.
- Migration 0002: `idempotency_key` and a unique index on `(workspace_id, idempotency_key)`. Additive.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).

### Fixed

- `PATCH /notifications/:id/read` and `DELETE /notifications/:id` match only a notification of the caller's verified
  workspace (or a platform-wide one). Before, a user who belongs to two workspaces could mark read or delete their
  workspace A notification while acting in workspace B.

## 1.0.0 — initial versioned release
