// A project's live socket is held only by someone who can still read the project.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
};

async function call(path: string, token: string, options: { method?: string; body?: unknown } = {}, useEnv = TEST_ENV) {
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    useEnv,
  );
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

const upgrade = (token: string, project: string, useEnv = TEST_ENV) =>
  studioApp.fetch(
    new Request(`https://example.test/api/projects/${project}/ws`, { headers: { Upgrade: "websocket", authorization: `Bearer ${token}` } }),
    useEnv,
  );

async function open(token: string, project: string) {
  const res = await upgrade(token, project);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: string[] = [];
  let code: number | null = null;
  ws.addEventListener("message", (event) => void frames.push(String((JSON.parse(String(event.data)) as { type: string }).type)));
  ws.addEventListener("close", (event) => void (code = event.code));
  ws.accept();
  await vi.waitFor(() => expect(frames).toContain("connected"));
  return {
    revisions: () => frames.filter((type) => type === "revision").length,
    code: () => code,
    close: () => ws.close(1000, "done"),
  };
}

async function signUp(name: string) {
  const email = `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const res = await call("/api/auth/signup", "", {
    body: { email, password: "OwnerPassword123!", displayName: name },
  });
  return { token: res.body.token as string, id: res.body.user.id as string, email };
}

async function world() {
  const tag = crypto.randomUUID().slice(0, 8);
  const owner = await signUp("owner");
  const orgId = (await call("/api/orgs", owner.token, { body: { name: "Sockets", slug: `sock-${tag}` } })).body.id as string;
  const project = `sock-${tag}`;
  expect((await call(`/api/orgs/${orgId}/projects`, owner.token, { body: { project } })).status).toBe(201);
  const issue = async (by = owner.token, scopes = ["read", "edit"]) => {
    const res = await call(`/api/orgs/${orgId}/mcp-tokens`, by, { body: { clientName: "agent", projectId: project, scopes } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { token: res.body.token as string, id: res.body.id as string };
  };
  const revoke = (id: string, useEnv = TEST_ENV) => call(`/api/orgs/${orgId}/mcp-tokens/${id}`, owner.token, { method: "DELETE" }, useEnv);
  const add = async (person: { token: string; email: string }, role: string) => {
    const invited = await call(`/api/orgs/${orgId}/members`, owner.token, { body: { email: person.email, role } });
    if (invited.status === 201) return;
    const accepted = await call(`/api/me/invites/${invited.body.invite.id}/accept`, person.token, { body: { expectedRole: role } });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  };
  const commit = async () =>
    expect(
      (
        await call(`/api/projects/${project}/ops`, owner.token, {
          body: { ops: [{ opId: crypto.randomUUID(), type: "set_identity", identity: "stub" }] },
        })
      ).status,
    ).toBe(200);
  const stub = () => rawEnv.BLUEPRINT_DO.get(rawEnv.BLUEPRINT_DO.idFromName(project));
  return { owner, orgId, project, issue, revoke, add, commit, stub };
}

/** The Studio env whose blueprint object's `path` is preceded by `before`. */
function before(path: string, run: (attempt: number) => Promise<void>): StudioApiEnv {
  const real = TEST_ENV.BLUEPRINT_DO;
  let attempt = 0;
  return {
    ...TEST_ENV,
    BLUEPRINT_DO: {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => ({
        fetch: async (input: Request | string | URL, init?: RequestInit) => {
          if (new URL(input instanceof Request ? input.url : String(input)).pathname === path) await run((attempt += 1));
          return real.get(id).fetch(input as Request, init);
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

describe("a revoked token's live connection", () => {
  it("closes when the token is revoked by hand; the same person's session and their other token stay connected", async () => {
    const w = await world();
    const [first, second] = [await w.issue(), await w.issue()];
    const [revoked, other, session] = [await open(first.token, w.project), await open(second.token, w.project), await open(w.owner.token, w.project)];
    const res = await w.revoke(first.id);
    expect(res.body).toMatchObject({ ok: true, closedSocketCount: 1 });
    await vi.waitFor(() => expect(revoked.code()).toBe(4403));
    await w.commit();
    await vi.waitFor(() => expect([other.revisions(), session.revisions()]).toEqual([1, 1]));
    expect(revoked.revisions()).toBe(0);
    expect([other.code(), session.code()]).toEqual([null, null]);
    other.close();
    session.close();
  });

  it("closes when the member who issued it for someone else is removed", async () => {
    const w = await world();
    const admin = await signUp("admin");
    await w.add(admin, "admin");
    const issued = await call(`/api/orgs/${w.orgId}/mcp-tokens`, admin.token, {
      body: { clientName: "agent", projectId: w.project, scopes: ["read"], userId: admin.id },
    });
    // A token an admin issued that acts for another member carries that member's tag, not the admin's.
    const viewer = await signUp("viewer");
    await w.add(viewer, "viewer");
    const forViewer = await call(`/api/orgs/${w.orgId}/mcp-tokens`, admin.token, {
      body: { clientName: "agent", projectId: w.project, scopes: ["read"], userId: viewer.id },
    });
    expect([issued.status, forViewer.status]).toEqual([201, 201]);
    const [own, viewers, viewerSession] = [
      await open(issued.body.token, w.project),
      await open(forViewer.body.token, w.project),
      await open(viewer.token, w.project),
    ];
    const res = await call(`/api/orgs/${w.orgId}/members/${admin.id}`, w.owner.token, { method: "DELETE" });
    expect(res.body.closedSocketCount).toBe(2);
    await vi.waitFor(() => expect([own.code(), viewers.code()]).toEqual([4403, 4403]));
    expect(viewerSession.code()).toBeNull();
    viewerSession.close();
  });

  it("closes when its organization is deleted", async () => {
    const w = await world();
    const socket = await open((await w.issue()).token, w.project);
    expect((await call(`/api/orgs/${w.orgId}`, w.owner.token, { method: "DELETE" })).status).toBe(200);
    await vi.waitFor(() => expect(socket.code()).not.toBeNull());
  });

  it.each(["org", "project"])("closes when its %s is deleted, also when the purge of the project's state fails", async (what) => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const socket = await open((await w.issue()).token, w.project);
    const failingPurge = before("/purge", async () => {
      throw new Error("the purge fails in the test");
    });
    const path = what === "org" ? `/api/orgs/${w.orgId}` : `/api/projects/${w.project}`;
    const res = await call(path, w.owner.token, { method: "DELETE", body: { confirmProject: w.project } }, failingPurge);
    errors.mockRestore();
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    await vi.waitFor(() => expect(socket.code()).toBe(4403));
  });

  it.each(["read", "edit", "deploy", "connect"])("stays while the token keeps the scope %s, which still reads the project", async (scope) => {
    const w = await world();
    const token = await w.issue(w.owner.token, ["read", "edit", "deploy", "connect"]);
    const socket = await open(token.token, w.project);
    expect((await call(`/api/orgs/${w.orgId}/mcp-tokens/${token.id}`, w.owner.token, { method: "PATCH", body: { scopes: [scope] } })).status).toBe(200);
    expect((await call(`/api/projects/${w.project}`, token.token)).status).toBe(200);
    await w.commit();
    await vi.waitFor(() => expect(socket.revisions()).toBe(1));
    socket.close();
  });

  it("is refused when the revoke lands after the request was let in and before the project object got it", async () => {
    const w = await world();
    const token = await w.issue();
    const res = await upgrade(
      token.token,
      w.project,
      before("/ws", async () => void (await w.revoke(token.id))),
    );
    expect(res.status).toBe(403);
    expect(res.webSocket).toBeFalsy();
  });

  it("is refused when the revoke lands while the project object is checking the token", async () => {
    const w = await world();
    const token = await w.issue();
    const url = `http://blueprint-do/ws?project=${w.project}&userId=${w.owner.id}&tokenId=${token.id}`;
    const status = await runInDurableObject(w.stub(), async (instance: any) => {
      const realEnv = instance.env as StudioApiEnv;
      let revoked = false;
      const statement = (real: any): any => ({
        bind: (...args: unknown[]) => statement(real.bind(...args)),
        first: async () => {
          const row = await real.first();
          if (!revoked) {
            // The check has read a live token; the revoke and its close happen before the socket is accepted.
            revoked = true;
            await realEnv.STUDIO_DB.prepare("UPDATE studio_mcp_tokens SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(token.id).run();
            await instance.fetch(
              new Request(`http://blueprint-do/close-sockets?project=${w.project}`, { method: "POST", body: JSON.stringify({ tokenIds: [token.id] }) }),
            );
          }
          return row;
        },
      });
      instance.env = {
        ...realEnv,
        STUDIO_DB: {
          prepare: (sql: string) => {
            const real = (realEnv.STUDIO_DB as D1Like).prepare(sql);
            return sql.includes("studio_mcp_tokens t") ? statement(real) : real;
          },
        },
      };
      try {
        return ((await instance.fetch(new Request(url, { headers: { Upgrade: "websocket" } }))) as Response).status;
      } finally {
        instance.env = realEnv;
      }
    });
    expect(status).toBe(403);
  });

  it("is closed on a second try when the project object did not answer the first one, and a failure is said", async () => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = await w.issue();
    const socket = await open(token.token, w.project);
    const down = await w.revoke(
      token.id,
      before("/close-sockets", async () => {
        throw new Error("unreachable");
      }),
    );
    expect(down.body).toMatchObject({ ok: true, closedSocketCount: 0, socketsNotClosed: true });
    // Revoking it again closes what stayed open.
    const again = await w.revoke(
      token.id,
      before("/close-sockets", async (attempt) => {
        if (attempt === 1) throw new Error("unreachable once");
      }),
    );
    errors.mockRestore();
    expect(again.body).toMatchObject({ ok: true, revokedAt: down.body.revokedAt, closedSocketCount: 1 });
    await vi.waitFor(() => expect(socket.code()).toBe(4403));
  });
});

describe("a removed member's live connection", () => {
  it("is refused when the removal lands while their socket is being opened", async () => {
    const w = await world();
    const viewer = await signUp("viewer");
    await w.add(viewer, "viewer");
    (await open(viewer.token, w.project)).close();
    const res = await upgrade(
      viewer.token,
      w.project,
      before("/ws", async () => void (await call(`/api/orgs/${w.orgId}/members/${viewer.id}`, w.owner.token, { method: "DELETE" }))),
    );
    expect(res.status).toBe(403);
  });
});

describe("an ended sign-in's live connection", () => {
  const signIn = async (email: string) => (await call("/api/auth/login", "", { body: { email, password: "OwnerPassword123!" } })).body.token as string;
  const sessions = async (userId: string) =>
    (await rawEnv.STUDIO_DB.prepare('SELECT "id" FROM "session" WHERE "userId" = ? ORDER BY "createdAt"').bind(userId).all<{ id: string }>()).results!;

  it.each(["/api/auth/logout", "/api/auth/sign-out"])("closes at %s; the same person's other sign-in and their agent stay connected", async (path) => {
    const w = await world();
    const second = await signIn(w.owner.email);
    const [ended, other, agent] = [await open(w.owner.token, w.project), await open(second, w.project), await open((await w.issue()).token, w.project)];
    expect((await call(path, w.owner.token, { body: {} })).status).toBe(200);
    await vi.waitFor(() => expect(ended.code()).toBe(4403));
    expect((await upgrade(w.owner.token, w.project)).status).toBe(401);
    await w.stub().fetch(`http://blueprint-do/deploy-broadcast?project=${w.project}`, { method: "POST", body: JSON.stringify({ event: "x" }) });
    expect([other.code(), agent.code()]).toEqual([null, null]);
    other.close();
    agent.close();
  });

  it("closes when the person ends their other sign-ins", async () => {
    const w = await world();
    const second = await signIn(w.owner.email);
    const [first, kept] = [await open(w.owner.token, w.project), await open(second, w.project)];
    const res = await call("/api/auth/revoke-other-sessions", second, { body: {} });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(first.code()).toBe(4403));
    expect(kept.code()).toBeNull();
    kept.close();
  });

  it("closes the others when the password changes with them ended", async () => {
    const w = await world();
    const second = await signIn(w.owner.email);
    const first = await open(w.owner.token, w.project);
    const body = { currentPassword: "OwnerPassword123!", newPassword: "AnotherPassword123!", revokeOtherSessions: true };
    expect((await call("/api/auth/change-password", second, { body })).status).toBe(200);
    await vi.waitFor(() => expect(first.code()).toBe(4403));
  });

  it.each([1, 2])("signing out works and closes it, also when the list of sign-ins can't be read (time %i)", async (failing) => {
    const w = await world();
    const socket = await open(w.owner.token, w.project);
    let reads = 0;
    const db = new Proxy(rawEnv.STUDIO_DB as any, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const lost = sql.startsWith('SELECT "id" FROM "session" WHERE "userId"') && (reads += 1) === failing;
            return target.prepare(lost ? "SELECT nothing FROM no_such_table WHERE x = ?" : sql);
          };
        return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      },
    });
    expect((await call("/api/auth/logout", w.owner.token, { body: {} }, { ...TEST_ENV, STUDIO_DB: db })).status).toBe(200);
    expect(reads).toBe(2);
    await vi.waitFor(() => expect(socket.code()).toBe(4403));
    expect((await upgrade(w.owner.token, w.project)).status).toBe(401);
  });

  it("gets nothing more once the sign-in has expired", async () => {
    const w = await world();
    const socket = await open(w.owner.token, w.project);
    const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
    const sent = await runInDurableObject(w.stub(), async (instance: any) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      try {
        const url = `http://blueprint-do/inbox-broadcast?project=${w.project}`;
        const body = JSON.stringify({ kind: "proposal", id: "prop_1", event: "created" });
        return ((await (await instance.fetch(new Request(url, { method: "POST", body }))).json()) as { broadcastedCount: number }).broadcastedCount;
      } finally {
        clock.mockRestore();
      }
    });
    expect(sent).toBe(0);
    await vi.waitFor(() => expect(socket.code()).toBe(4403));
  });

  it("is refused when the sign-in ends after the request was let in", async () => {
    const w = await world();
    const res = await upgrade(
      w.owner.token,
      w.project,
      before("/ws", async () => void (await call("/api/auth/logout", w.owner.token, { body: {} }))),
    );
    expect(res.status).toBe(403);
  });

  it("closes after the project object was put to sleep: who a socket is for is kept with the socket", async () => {
    const w = await world();
    const token = await w.issue();
    const [session, agent] = [await open(w.owner.token, w.project), await open(token.token, w.project)];
    const [{ id } = { id: "" }] = await sessions(w.owner.id);
    // What is left after a sleep: the sockets with their tags and attachments, and an object made anew.
    const closed = await runInDurableObject(w.stub(), async (instance: any, state) => {
      const woken = new instance.constructor(state, instance.env);
      const close = async (body: object) =>
        (
          (await (
            await woken.fetch(new Request(`http://blueprint-do/close-sockets?project=${w.project}`, { method: "POST", body: JSON.stringify(body) }))
          ).json()) as {
            closedCount: number;
          }
        ).closedCount;
      return [await close({ sessionIds: [id] }), await close({ tokenIds: [token.id] })];
    });
    expect(closed).toEqual([1, 1]);
    await vi.waitFor(() => expect([session.code(), agent.code()]).toEqual([4403, 4403]));
  });
});
