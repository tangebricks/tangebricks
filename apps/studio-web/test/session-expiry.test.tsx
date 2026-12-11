// Story 13.6 (audit P1-18): a session that ends mid-use. A 401 from a route sends the person to sign-in, with the page
// they were on as the redirect, and signing in brings them back. A 401 the session check does not confirm changes
// nothing (no loop through sign-in), the auth routes' own 401s never count, and concurrent 401s make one check.
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { studioFetch } from "../src/api.ts";
import { routeTree } from "../src/routeTree.gen.ts";
import { sessionExpired, useSessionExpiry } from "../src/shell/session-expiry.ts";
import { useStudioStore } from "../src/store.ts";

const USER = { id: "usr_1", email: "asha@example.com", name: "Asha" };
const ORGS = [{ id: "org_a", slug: "a", name: "Acme", role: "owner" as const }];
const PROJECTS = [{ project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" }];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The server: `/api/auth/me` and every project route answer for `server.signedIn`; `server.refuse` 401s a route anyway. */
const server = { signedIn: true, refuse: false };
let meCalls = 0;

beforeEach(() => {
  server.signedIn = true;
  server.refuse = false;
  meCalls = 0;
  delete window.__STUDIO_BOOTSTRAP__;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/auth/me")) {
      meCalls += 1;
      return server.signedIn ? json({ user: USER, orgs: ORGS }) : json({ error: { code: "UNAUTHORIZED" } }, 401);
    }
    if (url.includes("/api/auth/")) return json({ error: { code: "INVALID_CREDENTIALS" } }, 401);
    if (!server.signedIn || server.refuse) return json({ error: { code: "UNAUTHORIZED", message: "no session" } }, 401);
    if (url.endsWith("/api/projects")) return json({ projects: PROJECTS });
    return json({}, 404);
  });
  useStudioStore.getState().resetStore({ user: USER, orgs: ORGS, activeOrgId: "org_a", projects: PROJECTS, authChecked: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Listener({ client }: { client: QueryClient }) {
  useSessionExpiry(client);
  return null;
}

describe("a 401 from a route", () => {
  it("signs the person out when the session check confirms it, and clears the cache", async () => {
    const client = new QueryClient();
    client.setQueryData(["secret"], "old session's answer");
    render(<Listener client={client} />);
    server.signedIn = false;
    await act(async () => {
      await studioFetch("/api/projects/acme-saas/proposals");
    });
    await waitFor(() => expect(useStudioStore.getState().user).toBeNull());
    expect(sessionExpired()).toBe(true);
    expect(client.getQueryData(["secret"])).toBeUndefined();
  });

  it("changes nothing when the session check says the person is still signed in (no loop)", async () => {
    render(<Listener client={new QueryClient()} />);
    server.refuse = true;
    await act(async () => {
      await studioFetch("/api/projects/acme-saas/proposals");
    });
    await waitFor(() => expect(meCalls).toBe(1));
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
  });

  it("never counts an auth route's own 401 (a wrong password)", async () => {
    render(<Listener client={new QueryClient()} />);
    server.signedIn = false;
    await act(async () => {
      await studioFetch("/api/auth/sign-in/email", { method: "POST" });
    });
    expect(meCalls).toBe(0);
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
  });

  it("makes one session check for several 401s at once", async () => {
    render(<Listener client={new QueryClient()} />);
    server.signedIn = false;
    await act(async () => {
      await Promise.all([studioFetch("/api/projects/acme-saas/a"), studioFetch("/api/projects/acme-saas/b"), studioFetch("/api/projects/acme-saas/c")]);
    });
    await waitFor(() => expect(useStudioStore.getState().user).toBeNull());
    expect(meCalls).toBe(1);
  });
});

describe("in the app", () => {
  it("goes to sign-in with the page as the redirect, says why, and returns there after signing in", async () => {
    const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/p/acme-saas/history"] }) });
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/acme-saas/history"));

    server.signedIn = false;
    await act(async () => {
      await studioFetch("/api/projects/acme-saas/proposals");
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(router.state.location.search).toEqual({ redirect: "/p/acme-saas/history" });
    expect((await screen.findByTestId("session-ended")).textContent).toContain("Your session ended.");

    // Signing in (what the sign-in form does once the server says yes) goes back to the page.
    server.signedIn = true;
    act(() => {
      useStudioStore.getState().setAuth(USER, ORGS, "org_a");
      useStudioStore.getState().setProjects(PROJECTS);
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/acme-saas/history"));
    expect(sessionExpired()).toBe(false);
  });
});
