import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requirePermission } from "@tangebricks/sdk";
import { NotificationService } from "./notifications.ts";
import { CreateNotificationSchema, sendToMember } from "./send.ts";
import { notificationMiddleware, type NotificationEnv } from "./middleware.ts";
import { NOTIFICATION_PERMISSIONS } from "./permissions.ts";

const IdempotencyKeySchema = z.string().min(1).max(200);

export { CreateNotificationSchema };

type Ctx = Context<NotificationEnv>;

/** Every error answer has the shared shape `{ error: { code, message } }`. */
const fail = (c: Ctx, status: ContentfulStatusCode, code: string, message: string) => c.json({ error: { code, message } }, status);
const unauthorized = (c: Ctx) => fail(c, 401, "UNAUTHORIZED", "Unauthorized");
const noWorkspace = (c: Ctx) => fail(c, 400, "MISSING_WORKSPACE_CONTEXT", "Missing workspace context");
const notFound = (c: Ctx) => fail(c, 404, "NOT_FOUND", "Notification not found");

export function createNotificationRoutes(): Hono<NotificationEnv> {
  const app = new Hono<NotificationEnv>();

  app.use("*", notificationMiddleware);

  // GET /notifications - list notifications for authenticated caller
  app.get("/notifications", async (c) => {
    const user = c.get("user");
    if (!user?.uid) return unauthorized(c);
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const unreadOnly = c.req.query("unreadOnly") === "true";
    const limit = c.req.query("limit") ? parseInt(c.req.query("limit")!, 10) : 20;
    const offset = c.req.query("offset") ? parseInt(c.req.query("offset")!, 10) : 0;

    const service = c.get("notificationService") || new NotificationService(c.env.DB);
    const notifications = await service.list(user.uid, {
      workspaceId: ctx.workspaceId,
      unreadOnly,
      limit,
      offset,
    });

    return c.json({ notifications }, 200);
  });

  // GET /notifications/unread-count - badge counter
  app.get("/notifications/unread-count", async (c) => {
    const user = c.get("user");
    if (!user?.uid) return unauthorized(c);
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const service = c.get("notificationService") || new NotificationService(c.env.DB);
    const count = await service.getUnreadCount(user.uid, ctx.workspaceId);

    return c.json({ unread_count: count }, 200);
  });

  // POST /notifications - dispatch notification. Owner/admin by default, checked before the body is read, and the target user
  // must be a member of the caller's workspace (audit risk 21). With an `Idempotency-Key` header the notification is
  // stored once per key in the caller's workspace: a retry answers 200 with the stored notification (story 3.2).
  app.post("/notifications", async (c) => {
    // Owner/admin by default (story 3.4: `notifications.send`).
    const denied = await requirePermission(c, NOTIFICATION_PERMISSIONS, "notifications.send");
    if (denied) return denied;
    const callerUser = c.get("user");
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const rawKey = c.req.header("Idempotency-Key");
    const key = rawKey === undefined ? undefined : IdempotencyKeySchema.safeParse(rawKey);
    if (key && !key.success) return fail(c, 400, "VALIDATION_ERROR", "Idempotency-Key must be 1 to 200 characters");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "INVALID_JSON", "Invalid JSON body");
    }

    const parsed = CreateNotificationSchema.safeParse(body);
    if (!parsed.success) {
      return fail(c, 400, "VALIDATION_ERROR", parsed.error.issues.map((i) => i.message).join(", "));
    }

    const targetUserId = parsed.data.userId || ctx.userId || callerUser?.uid;
    if (!targetUserId) {
      return fail(c, 400, "VALIDATION_ERROR", "userId must be provided in body or auth context");
    }

    const sent = await sendToMember(c.env.DB, ctx.workspaceId, { ...parsed.data, userId: targetUserId }, key?.data);
    if (sent.status === "not_a_member") return fail(c, 404, "NOT_A_MEMBER", "Target user is not a member of this workspace");
    if (sent.status === "key_reused") {
      return fail(c, 409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different notification");
    }
    if (!key) return c.json({ notification: sent.notification }, 201);
    return c.json({ notification: sent.notification, replayed: sent.status === "replayed" }, sent.status === "created" ? 201 : 200);
  });

  // PATCH /notifications/:id/read - mark single as read
  app.patch("/notifications/:id/read", async (c) => {
    const user = c.get("user");
    if (!user?.uid) return unauthorized(c);

    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const notifId = c.req.param("id");
    const workspaceId = ctx.workspaceId;
    const service = c.get("notificationService") || new NotificationService(c.env.DB);
    const changed = await service.markAsRead(notifId, user.uid, workspaceId);
    // Not changed: either already read, or not the caller's notification. The latter is a 404, never a fake success.
    if (!changed && !(await service.existsForUser(notifId, user.uid, workspaceId))) return notFound(c);

    return c.json({ ok: true, changed }, 200);
  });

  // POST /notifications/mark-all-read - mark all as read
  app.post("/notifications/mark-all-read", async (c) => {
    const user = c.get("user");
    if (!user?.uid) return unauthorized(c);
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const service = c.get("notificationService") || new NotificationService(c.env.DB);
    const updatedCount = await service.markAllAsRead(user.uid, ctx.workspaceId);

    return c.json({ ok: true, count: updatedCount }, 200);
  });

  // DELETE /notifications/:id - delete notification
  app.delete("/notifications/:id", async (c) => {
    const user = c.get("user");
    if (!user?.uid) return unauthorized(c);

    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    const notifId = c.req.param("id");
    const service = c.get("notificationService") || new NotificationService(c.env.DB);
    const deleted = await service.deleteForUser(notifId, user.uid, ctx.workspaceId);
    if (!deleted) return notFound(c);

    return c.json({ ok: true, deleted }, 200);
  });

  return app;
}
