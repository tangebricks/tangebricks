import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration from "../migrations/0001_realtime_presence.sql?raw";
import mwMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { RealtimePresenceService, createPresenceRoutes } from "../src/index.ts";
import type { PresenceEnv } from "../src/middleware.ts";
import { stubWorkspaceContext } from "../../multi-workspace/test/support/stub-workspace-context.ts";

const db = env.DB as D1Like;
const WS_ALPHA = "ws_pres_alpha";
const WS_BETA = "ws_pres_beta";

async function resetDb(): Promise<void> {
  await db.prepare("DROP TABLE IF EXISTS pres_sessions").run();
  await db.prepare("DROP TABLE IF EXISTS pres_rooms").run();
  await applyMigration(db, migration);
}

beforeEach(async () => {
  expect.hasAssertions();
  await resetDb();
});

describe("Realtime Presence & State Sync Core Logic", () => {
  it("tracks room presence with live cursor coordinates and viewing pills", async () => {
    const service = new RealtimePresenceService(db);

    // Alice joins document room
    const p1 = await service.heartbeat(
      WS_ALPHA,
      "doc_financial_model",
      { userId: "usr_alice", userName: "Alice Smith" },
      { cursor: { x: 350, y: 120, page: 2 }, status: "online" },
    );

    expect(p1.user_name).toBe("Alice Smith");
    expect(p1.cursor).toEqual({ x: 350, y: 120, page: 2 });

    // Bob joins same document room
    await service.heartbeat(
      WS_ALPHA,
      "doc_financial_model",
      { userId: "usr_bob", userName: "Bob Jones" },
      { cursor: { x: 100, y: 50, page: 1 }, status: "online" },
    );

    const roomPresence = await service.getRoomPresence(WS_ALPHA, "doc_financial_model");
    expect(roomPresence?.active_count).toBe(2);
    expect(roomPresence?.participants.map((p) => p.user_id)).toContain("usr_alice");
    expect(roomPresence?.participants.map((p) => p.user_id)).toContain("usr_bob");
  });

  it("filters out expired sessions based on TTL window", async () => {
    const service = new RealtimePresenceService(db);

    await service.heartbeat(WS_ALPHA, "canvas_board", { userId: "usr_active", userName: "Active User" });

    await service.heartbeat(WS_ALPHA, "canvas_board", { userId: "usr_stale", userName: "Stale User" });

    // Manually age usr_stale's heartbeat to 60 seconds ago
    const staleTime = Date.now() - 60000;
    await db.prepare("UPDATE pres_sessions SET last_heartbeat_at = ? WHERE user_id = 'usr_stale'").bind(staleTime).run();

    // Query with 30s TTL
    const presence = await service.getRoomPresence(WS_ALPHA, "canvas_board", 30);
    expect(presence?.active_count).toBe(1);
    expect(presence?.participants[0]?.user_id).toBe("usr_active");
  });

  it("handles explicit room departure", async () => {
    const service = new RealtimePresenceService(db);

    await service.heartbeat(WS_ALPHA, "chat_lounge", { userId: "usr_charlie", userName: "Charlie" });

    expect((await service.getRoomPresence(WS_ALPHA, "chat_lounge"))?.active_count).toBe(1);

    const left = await service.leaveRoom(WS_ALPHA, "chat_lounge", "usr_charlie");
    expect(left).toBe(true);

    expect((await service.getRoomPresence(WS_ALPHA, "chat_lounge"))?.active_count).toBe(0);
  });

  it("strictly isolates presence rooms between workspaces", async () => {
    const service = new RealtimePresenceService(db);
    await service.heartbeat(WS_ALPHA, "general", { userId: "usr_a", userName: "Alpha User" });
    await service.heartbeat(WS_BETA, "general", { userId: "usr_b", userName: "Beta User" });

    const presA = await service.getRoomPresence(WS_ALPHA, "general");
    const presB = await service.getRoomPresence(WS_BETA, "general");

    expect(presA?.active_count).toBe(1);
    expect(presA?.participants[0]?.user_id).toBe("usr_a");
    expect(presB?.active_count).toBe(1);
    expect(presB?.participants[0]?.user_id).toBe("usr_b");
  });
});

describe("Realtime Presence HTTP API", () => {
  const app = new Hono<PresenceEnv>();
  app.use("/api/*", stubWorkspaceContext);
  app.route("/api", createPresenceRoutes());

  const send = async (method: "GET" | "POST", path: string, as: { user: string; role?: string }, body?: unknown) => {
    const res = await app.request(
      `/api/presence/${path}`,
      {
        method,
        headers: { "Content-Type": "application/json", "x-workspace-id": WS_ALPHA, "x-test-user": as.user, "x-test-role": as.role ?? "member" },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      },
      { DB: db },
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const sarah = { user: "usr_sarah" };
  const bob = { user: "usr_bob" };
  const admin = { user: "usr_admin", role: "admin" };
  const activeIds = async (room: string) =>
    ((await new RealtimePresenceService(db).getRoomPresence(WS_ALPHA, room))?.participants ?? []).map((p) => p.user_id).sort();

  beforeEach(async () => {
    await db.prepare("DROP TABLE IF EXISTS mw_members").run();
    await db.prepare("DROP TABLE IF EXISTS mw_workspaces").run();
    await applyMigration(db, mwMigration);
    for (const [ws, users] of [
      [WS_ALPHA, ["usr_sarah", "usr_bob", "usr_admin"]],
      [WS_BETA, ["usr_beta"]],
    ] as const) {
      await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'WS', ?)").bind(ws, users[0]).run();
      for (const user of users) await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'member')").bind(ws, user).run();
    }
  });

  it("a member joins, is seen, and leaves, with or without naming themselves", async () => {
    for (const body of [{}, { userId: "usr_sarah" }]) {
      expect((await send("POST", "heartbeat", sarah, { roomName: "q4", userName: "Sarah", cursor: { x: 5, y: 3 }, ...body })).status).toBe(200);
      expect((await send("GET", "rooms/q4", bob)).json).toMatchObject({ presence: { active_count: 1, participants: [{ user_id: "usr_sarah" }] } });
      expect((await send("GET", "users/usr_sarah", bob)).json).toMatchObject({ online: true });
      expect(await send("POST", "rooms/q4/leave", sarah, body)).toEqual({ status: 200, json: { ok: true } });
      // An empty room still exists.
      expect(await send("GET", "rooms/q4", bob)).toMatchObject({ status: 200, json: { presence: { active_count: 0 } } });
    }
    // No body at all: the caller leaves.
    await send("POST", "heartbeat", sarah, { roomName: "q4" });
    expect(await send("POST", "rooms/q4/leave", sarah)).toEqual({ status: 200, json: { ok: true } });
  });

  it("a member cannot join or leave as someone else", async () => {
    await send("POST", "heartbeat", sarah, { roomName: "q4", userName: "Sarah" });
    const denied = { status: 403, json: { error: { code: "FORBIDDEN_PERMISSION" }, permission: "realtime-presence/rooms.manage" } };

    expect(await send("POST", "rooms/q4/leave", bob, { userId: "usr_sarah" })).toMatchObject(denied);
    expect(await send("POST", "heartbeat", bob, { roomName: "q4", userId: "usr_sarah", userName: "Hacked", status: "offline" })).toMatchObject(denied);
    expect(await send("POST", "heartbeat", bob, { roomName: "new", userId: "usr_admin" })).toMatchObject(denied);
    // The same answer for a user who is not a member: it does not tell who is.
    expect(await send("POST", "rooms/q4/leave", bob, { userId: "nobody" })).toMatchObject(denied);

    const rows = await db.prepare("SELECT user_id, user_name, status FROM pres_sessions").all();
    expect(rows.results).toEqual([{ user_id: "usr_sarah", user_name: "Sarah", status: "online" }]);
    expect((await send("GET", "rooms/new", bob)).status).toBe(404);
  });

  it("rooms.manage acts for another member, but not for someone outside the workspace", async () => {
    await send("POST", "heartbeat", sarah, { roomName: "q4", userName: "Sarah" });
    // Without a userName the stored name stays, and never becomes the manager's.
    expect(await send("POST", "heartbeat", admin, { roomName: "q4", userId: "usr_sarah", status: "away" })).toMatchObject({
      status: 200,
      json: { participant: { user_id: "usr_sarah", user_name: "Sarah", status: "away" } },
    });
    expect(await activeIds("q4")).toEqual(["usr_sarah"]);
    expect(await send("POST", "rooms/q4/leave", admin, { userId: "usr_sarah" })).toEqual({ status: 200, json: { ok: true } });
    expect(await activeIds("q4")).toEqual([]);

    const unknown = { status: 404, json: { error: { code: "USER_NOT_IN_WORKSPACE" } } };
    for (const userId of ["nobody", "usr_beta"]) {
      expect(await send("POST", "heartbeat", admin, { roomName: "q4", userId })).toMatchObject(unknown);
      expect(await send("POST", "rooms/q4/leave", admin, { userId })).toMatchObject(unknown);
    }
    expect(await activeIds("q4")).toEqual([]);
  });

  it("rooms.manage removes a former member or an API key still in the room; a member-role key cannot act for others", async () => {
    const key = { user: "apikey:k1" };
    await send("POST", "heartbeat", key, { roomName: "q4" });
    await send("POST", "heartbeat", bob, { roomName: "q4" });
    await db.prepare("DELETE FROM mw_members WHERE user_id = 'usr_bob'").run();
    expect(await activeIds("q4")).toEqual(["apikey:k1", "usr_bob"]);

    expect((await send("POST", "rooms/q4/leave", key, { userId: "usr_bob" })).status).toBe(403);
    for (const userId of ["apikey:k1", "usr_bob"]) {
      expect(await send("POST", "rooms/q4/leave", admin, { userId })).toEqual({ status: 200, json: { ok: true } });
    }
    expect(await activeIds("q4")).toEqual([]);
  });

  it("an unknown user is 404; a member who never joined a room is offline", async () => {
    for (const id of ["nobody", "usr_beta"]) {
      expect(await send("GET", `users/${id}`, sarah)).toMatchObject({ status: 404, json: { error: { code: "USER_NOT_IN_WORKSPACE" } } });
    }
    expect(await send("GET", "users/usr_bob", sarah)).toEqual({ status: 200, json: { online: false, status: "offline", lastSeenAt: null } });
  });

  it("an unknown room is 404, and reading or leaving it does not create it", async () => {
    await new RealtimePresenceService(db).heartbeat(WS_BETA, "beta-room", { userId: "usr_beta", userName: "Beta" });
    for (const room of ["nowhere", "beta-room"]) {
      for (const reply of [await send("GET", `rooms/${room}`, sarah), await send("POST", `rooms/${room}/leave`, sarah)]) {
        expect(reply).toMatchObject({ status: 404, json: { error: { code: "ROOM_NOT_FOUND" } } });
      }
    }
    expect((await db.prepare("SELECT name FROM pres_rooms WHERE workspace_id = ?").bind(WS_ALPHA).all()).results).toEqual([]);
  });

  it("a bad leave body is 400 and nobody leaves", async () => {
    await send("POST", "heartbeat", sarah, { roomName: "q4" });
    for (const body of ["{not json", "null", { userId: 7 }, { userId: "  " }]) expect((await send("POST", "rooms/q4/leave", sarah, body)).status).toBe(400);
    expect(await activeIds("q4")).toEqual(["usr_sarah"]);
  });

  it("fails closed when membership cannot be read", async () => {
    await db.prepare("DROP TABLE mw_members").run();
    expect(await send("GET", "users/usr_sarah", sarah)).toMatchObject({ status: 500, json: { error: { code: "MEMBERSHIP_UNAVAILABLE" } } });
    expect((await send("POST", "heartbeat", admin, { roomName: "q4", userId: "usr_sarah" })).status).toBe(500);
    expect(await activeIds("q4")).toEqual([]);
  });
});
