// Issue #155: realtime-presence in a real assembled app (test/support/blueprints.ts PRIVACY_PRESENCE_BLUEPRINT), in
// workerd. The brick is quarantined, so the max-compatible app of cross-tenant.fuzz.test.ts leaves it out; this suite runs
// that suite's attack classes on each of its routes. Alice owns workspace A, Bob owns B, Carol is a plain member of A.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, joinAsMember, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/privacy-presence/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/privacy-presence/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
/** In B's data only, so a leak of it shows in the text of a reply. */
const B_ROOM = "bobs-room";
const B_NAME = "Bob Secret";

interface Row {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}
/** Every route of the brick, aimed at `room` and `userId`. */
const routes = (room: string, userId: string): Row[] => [
  { method: "POST", path: "/api/presence/heartbeat", body: { roomName: room, userId, userName: "attack" } },
  { method: "GET", path: `/api/presence/rooms/${room}` },
  { method: "POST", path: `/api/presence/rooms/${room}/leave`, body: { userId } },
  { method: "GET", path: `/api/presence/users/${userId}` },
];
const named = (rows: Row[]) => rows.map((r) => [`${r.method} ${r.path}`, r] as const);

let wsA = "";
let wsB = "";

const rowsOf = async (ws: string) =>
  JSON.stringify(
    await Promise.all(
      ["pres_rooms", "pres_sessions"].map(async (t) => (await db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY 1`).bind(ws).all()).results),
    ),
  );

async function workspaceOf(user: string): Promise<string> {
  const created = await call(app!, "POST", "/api/workspaces", { user, body: { name: `${user}'s` } });
  expect(created.status).toBe(201);
  return (JSON.parse(created.text) as { workspace: { id: string } }).workspace.id;
}

beforeEach(async () => {
  await resetAndMigrate(db, sql);
  wsA = await workspaceOf("alice");
  wsB = await workspaceOf("bob");
  await joinAsMember(app!, wsA, "alice", "carol");
  for (const [user, ws, roomName, userName] of [
    ["alice", wsA, "alices-room", "Alice"],
    ["bob", wsB, B_ROOM, B_NAME],
  ] as const) {
    expect((await call(app!, "POST", "/api/presence/heartbeat", { user, ws, body: { roomName, userName } })).status).toBe(200);
  }
});

describe("realtime-presence under attack in an assembled app (issue #155)", () => {
  test("the table below covers every route the app mounts for the brick", () => {
    const mounted = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes
      .filter((r) => r.path.startsWith("/api/presence/") && !r.path.endsWith("*") && r.method !== "ALL")
      .map((r) => `${r.method} ${r.path}`);
    expect([...new Set(mounted)].sort()).toEqual(
      routes(":name", ":userId")
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    );
  });

  test.each(named(routes(B_ROOM, "bob")))("UNAUTH: %s refuses a caller who is not signed in", async (_name, r) => {
    const before = await rowsOf(wsB);
    const reply = await call(app!, r.method, r.path, { ws: wsB, body: r.body });
    expect(reply.status).toBe(401);
    expect(await rowsOf(wsB)).toBe(before);
  });

  test.each(named(routes(B_ROOM, "bob")))("HEADER_B: %s refuses Alice naming workspace B", async (_name, r) => {
    const before = await rowsOf(wsB);
    for (const header of [wsB, `${wsA},${wsB}`, `${wsB},${wsA}`]) {
      const reply = await call(app!, r.method, r.path, { user: "alice", ws: header, body: r.body });
      expect(reply.status, header).toBeGreaterThanOrEqual(400);
      expect(reply.status, header).toBeLessThan(500);
      expect(reply.text).not.toContain(B_NAME);
    }
    expect(await rowsOf(wsB)).toBe(before);
  });

  test.each(named(routes("alices-room", "alice")))("QUERY_B and BODY_B: %s never reads or changes workspace B", async (_name, r) => {
    const before = await rowsOf(wsB);
    const path = `${r.path}?workspaceId=${wsB}&workspace_id=${wsB}`;
    const body = r.body && { ...r.body, workspaceId: wsB, workspace_id: wsB };
    const reply = await call(app!, r.method, path, { user: "alice", ws: wsA, body });
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain(wsB);
    expect(reply.text).not.toContain(B_NAME);
    expect(await rowsOf(wsB)).toBe(before);
  });

  // Alice owns A, so she holds rooms.manage there: B's room and user are still unknown to her.
  test.each([
    ...named(routes("alices-room", "bob").filter((r) => r.body || r.path.includes("/users/"))),
    ...named(routes(B_ROOM, "alice").filter((r) => r.path.includes("/rooms/"))),
  ])("ID_GUESS: %s is 404 in workspace A", async (_name, r) => {
    const before = [await rowsOf(wsA), await rowsOf(wsB)];
    const reply = await call(app!, r.method, r.path, { user: "alice", ws: wsA, body: r.body });
    expect(reply.status).toBe(404);
    expect(reply.text).not.toContain(B_NAME);
    expect([await rowsOf(wsA), await rowsOf(wsB)]).toEqual(before);
  });

  test.each(named(routes("alices-room", "alice").filter((r) => r.body)))("ROLE_ESCALATION: %s refuses a plain member acting as Alice", async (_name, r) => {
    const before = await rowsOf(wsA);
    const reply = await call(app!, r.method, r.path, { user: "carol", ws: wsA, body: r.body });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.text)).toMatchObject({ error: { code: "FORBIDDEN_PERMISSION" }, permission: "realtime-presence/rooms.manage" });
    expect(await rowsOf(wsA)).toBe(before);
  });
});
