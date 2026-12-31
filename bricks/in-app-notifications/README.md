# @tangebricks/in-app-notifications

A bell-icon notification feed for each user, with an unread badge count and read state. A notification belongs to one
user in one workspace (or, with no workspace, is platform-wide and shows in every workspace the user opens).

Exports: `createNotificationRoutes`, `notificationMiddleware`, `NotificationService` and the types. Table:
`notif_notifications`. Every error answer is `{ error: { code, message } }`.

## Using it

Mounted at `/api` behind the workspace guard (the manifest's `guardPaths`), with an identity brick and multi-workspace
in front. Every request acts in the workspace its `x-workspace-id` header names; the caller must be a member.

Every cookie-authenticated `POST`, `PUT`, `PATCH` or `DELETE` below sends `Origin: $APP`: the app's CSRF guard refuses
a cookie-authenticated write from any other origin (403 `CSRF_ORIGIN_MISMATCH`), and curl sends no `Origin` by itself.
Reads and API-key (bearer) calls need none.

```sh
# An owner or admin sends a notification to a member of the workspace (the caller, when userId is left out).
# With an Idempotency-Key, a retry stores nothing new and answers 200 with the stored notification.
curl -X POST "$APP/api/notifications" -b cookies.txt -H "Origin: $APP" \
  -H "x-workspace-id: $WS" -H "Content-Type: application/json" -H "Idempotency-Key: export-42-ready" \
  -d '{"userId":"usr_123","title":"Export ready","body":"Your CSV export finished","type":"success","actionUrl":"/exports/42"}'

curl "$APP/api/notifications?unreadOnly=true" -b cookies.txt -H "x-workspace-id: $WS"     # the caller's feed
curl "$APP/api/notifications/unread-count" -b cookies.txt -H "x-workspace-id: $WS"         # { "unread_count": 1 }
curl -X PATCH "$APP/api/notifications/$ID/read" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS"    # mark one read
curl -X POST "$APP/api/notifications/mark-all-read" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS"
curl -X DELETE "$APP/api/notifications/$ID" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS"
```

From another brick or a workflow, call the service directly:

```ts
import { NotificationService } from "@tangebricks/in-app-notifications";

const result = await new NotificationService(env.DB).createOnce(
  { userId, workspaceId, title: "Invoice paid", body: "Invoice 1001 was paid", type: "success" },
  `invoice-paid:1001`, // the same key never notifies twice
);
```

- Only `owner` and `admin` may send (`POST /notifications`), and only to a member of their own workspace (404
  `NOT_A_MEMBER` otherwise). Everyone reads and changes only their own notifications.
- `PATCH /:id/read` and `DELETE /:id` match only a notification of the caller's workspace or a platform-wide one: a user
  in two workspaces cannot reach workspace A's notification from workspace B (404 `NOT_FOUND`).
- The same `Idempotency-Key` with a different notification answers 409 `IDEMPOTENCY_KEY_REUSED`. Keys belong to the
  workspace.

The brick is not part of the Reference AI SaaS template; add it to a blueprint after `multi-workspace`.

## In a workflow

The step **Send In-App Notification** (`in-app-notifications.send`) stores the notification on its input:
`{ userId, title, body, type?, actionUrl?, metadata? }`, with the limits of `POST /notifications`.

- `userId` is required and must be a member of the run's workspace; otherwise the step fails (`NOT_A_MEMBER`) and nothing is
  stored. It also fails for a suspended workspace.
- It is sent once: a step that is repeated finds the notification it already stored. A new run
  sends a new one, and so does a rerun of the step from the run history.
- **No person's permission is asked.** A run has no signed-in user, so whoever may change the app's workflows decides who is
  notified, as with the wallet's debit step.

## Conformance

`test/conformance.workerd.test.ts` runs the shared brick conformance kit (migrations, tenant isolation, idempotent
writes, the error contract, secret scope) plus racing-write tests.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `in-app-notifications/notifications.send` | Send a notification to a member of the workspace | owner, admin | yes |

These writes check no permission, each for its reason (manifest `permissionExempt`):

| Route | Why | Guarded by |
| --- | --- | --- |
| `PATCH /notifications/:id/read` | self-scoped: marks one of the caller's own notifications read; ownership-guarded by user id | `service.markAsRead(notifId, user.uid` |
| `POST /notifications/mark-all-read` | self-scoped: marks the caller's own notifications read; ownership-guarded by user id | `service.markAllAsRead(user.uid` |
| `DELETE /notifications/:id` | self-scoped: deletes one of the caller's own notifications; ownership-guarded by user id | `service.deleteForUser(notifId, user.uid` |
