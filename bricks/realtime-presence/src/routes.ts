import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { findWorkspaceMembership, requirePermission, type RequestContext } from "@tangebricks/sdk";
import { RealtimePresenceService, type PresenceStatus } from "./presence.ts";
import { presenceMiddleware, type PresenceEnv } from "./middleware.ts";
import { PRESENCE_PERMISSIONS } from "./permissions.ts";

const UserIdSchema = z.string().trim().min(1).max(128);

const HeartbeatSchema = z.object({
  roomName: z.string().min(1).max(100),
  userId: UserIdSchema.optional(),
  userName: z.string().min(1).max(100).optional(),
  status: z.enum(["online", "idle", "away", "offline"]).optional(),
  cursor: z
    .object({
      x: z.number(),
      y: z.number(),
      page: z.number().optional(),
      target: z.string().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const LeaveSchema = z.object({ userId: UserIdSchema.optional() });

type Ctx = Context<PresenceEnv>;

/** Every error answer has the shared shape `{ error: { code, message } }`. */
const fail = (c: Ctx, status: ContentfulStatusCode, code: string, message: string) => c.json({ error: { code, message } }, status);
const noWorkspace = (c: Ctx) => fail(c, 400, "MISSING_WORKSPACE_CONTEXT", "Missing workspace context");
const invalidJson = (c: Ctx) => fail(c, 400, "INVALID_JSON", "Invalid JSON body");
const invalidBody = (c: Ctx, error: z.ZodError) => fail(c, 400, "VALIDATION_ERROR", error.issues.map((i) => i.message).join(", "));
const roomNotFound = (c: Ctx) => fail(c, 404, "ROOM_NOT_FOUND", "No such room in this workspace");

/** The refusal to send unless `userId` is a member of the caller's workspace. */
async function refuseNonMember(c: Ctx, ctx: RequestContext, userId: string): Promise<Response | undefined> {
  try {
    if (await findWorkspaceMembership(c.env.DB, ctx.workspaceId, userId)) return undefined;
  } catch (error) {
    // Fail closed: without the membership tables nobody can say who belongs to the workspace.
    console.error("realtime-presence: workspace membership lookup failed", error);
    return fail(c, 500, "MEMBERSHIP_UNAVAILABLE", "Workspace membership unavailable");
  }
  return fail(c, 404, "USER_NOT_IN_WORKSPACE", "User is not a member of this workspace");
}

/** Callers act as themselves: the refusal to send when they name another user without `rooms.manage`. */
async function refuseActingAs(c: Ctx, ctx: RequestContext, userId: string): Promise<Response | undefined> {
  return userId === ctx.userId ? undefined : requirePermission(c, PRESENCE_PERMISSIONS, "rooms.manage");
}

export function createPresenceRoutes(): Hono<PresenceEnv> {
  const app = new Hono<PresenceEnv>();

  app.use("*", presenceMiddleware);

  // POST /presence/heartbeat
  app.post("/presence/heartbeat", async (c) => {
    const user = c.get("user");
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return invalidJson(c);
    }

    const parsed = HeartbeatSchema.safeParse(body);
    if (!parsed.success) return invalidBody(c, parsed.error);

    const workspaceId = ctx.workspaceId;

    const userId = parsed.data.userId ?? ctx.userId;
    const other = userId !== ctx.userId;
    const refused = (await refuseActingAs(c, ctx, userId)) ?? (other ? await refuseNonMember(c, ctx, userId) : undefined);
    if (refused) return refused;
    // The caller's own name is only a default for the caller's own presence.
    const userName = parsed.data.userName ?? (other ? undefined : user?.name);

    const service = c.get("presenceService") || new RealtimePresenceService(c.env.DB);
    const participant = await service.heartbeat(
      workspaceId,
      parsed.data.roomName,
      { userId, userName },
      {
        cursor: parsed.data.cursor,
        status: parsed.data.status as PresenceStatus | undefined,
        metadata: parsed.data.metadata,
      },
    );

    return c.json({ participant }, 200);
  });

  // px-stub: quarantined: HTTP polling, no WebSocket push
  // GET /presence/rooms/:name
  app.get("/presence/rooms/:name", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);
    const workspaceId = ctx.workspaceId;
    const roomName = c.req.param("name");
    const ttl = c.req.query("ttl") ? parseInt(c.req.query("ttl")!, 10) : undefined;

    const service = c.get("presenceService") || new RealtimePresenceService(c.env.DB);
    const presence = await service.getRoomPresence(workspaceId, roomName, ttl);
    if (!presence) return roomNotFound(c);

    return c.json({ presence }, 200);
  });

  // POST /presence/rooms/:name/leave
  app.post("/presence/rooms/:name/leave", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);

    // The body is optional: without one the caller leaves.
    let body: unknown = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text);
    } catch {
      return invalidJson(c);
    }
    const parsed = LeaveSchema.safeParse(body);
    if (!parsed.success) return invalidBody(c, parsed.error);

    const userId = parsed.data.userId ?? ctx.userId;
    const refused = await refuseActingAs(c, ctx, userId);
    if (refused) return refused;

    const service = c.get("presenceService") || new RealtimePresenceService(c.env.DB);
    const ok = await service.leaveRoom(ctx.workspaceId, c.req.param("name"), userId);
    if (ok === null) return roomNotFound(c);
    // Checked only when nothing was there to remove, so a manager can still clear a former member or an API key.
    if (!ok && userId !== ctx.userId) {
      const unknown = await refuseNonMember(c, ctx, userId);
      if (unknown) return unknown;
    }

    return c.json({ ok }, 200);
  });

  // GET /presence/users/:userId
  app.get("/presence/users/:userId", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);
    const workspaceId = ctx.workspaceId;
    const userId = c.req.param("userId").trim();
    const refused = await refuseNonMember(c, ctx, userId);
    if (refused) return refused;

    const service = c.get("presenceService") || new RealtimePresenceService(c.env.DB);
    const status = await service.getUserStatus(workspaceId, userId);

    return c.json(status, 200);
  });

  return app;
}
