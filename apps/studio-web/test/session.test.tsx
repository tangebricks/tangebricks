// Story 7.14 review: only a 401 or 403 from /api/auth/me means signed out. Offline, a 5xx, or the orgs or projects
// not loading leaves Studio "unreachable": it says "Studio couldn't reach the server" with Retry, keeps the URL, and
// never sends the visitor to sign in for it.
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAuthMe } from "../src/api.ts";
import { routeTree } from "../src/routeTree.gen.ts";
import { checkSession } from "../src/session.ts";
import { useStudioStore } from "../src/store.ts";

const ME = { user: { id: "usr_1", email: "asha@example.com", name: "Asha" }, orgs: [{ id: "org_a", slug: "a", name: "Acme", role: "owner" }] };
const PROJECTS = { projects: [{ project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" }] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Answers /api/auth/me with `me()`, the projects list with PROJECTS, and anything else with 404. */
function stubServer(me: () => Response | Promise<Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/auth/me")) return me();
    if (url.includes("/api/projects")) return json(PROJECTS);
    return json({}, 404);
  });
}

beforeEach(() => {
  useStudioStore.getState().resetStore({});
  delete window.__STUDIO_BOOTSTRAP__;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("fetchAuthMe", () => {
  it("only 401 and 403 mean signed out", async () => {
    for (const status of [401, 403]) {
      stubServer(() => json({ error: "no session" }, status));
      expect(await fetchAuthMe()).toEqual({ status: "signed-out" });
      vi.restoreAllMocks();
    }
  });

  it("a 5xx, a network error or a garbled answer is unreachable, not signed out", async () => {
    for (const status of [500, 502, 503, 429]) {
      stubServer(() => json({}, status));
      expect((await fetchAuthMe()).status).toBe("unreachable");
      vi.restoreAllMocks();
    }
    stubServer(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await fetchAuthMe()).toEqual({ status: "unreachable", detail: "Failed to fetch" });
    vi.restoreAllMocks();
    stubServer(() => new Response("<html>", { status: 200 }));
    expect((await fetchAuthMe()).status).toBe("unreachable");
  });

  it("a signed-in answer carries the user and orgs", async () => {
    stubServer(() => json(ME));
    const result = await fetchAuthMe();
    expect(result.status).toBe("signed-in");
    if (result.status === "signed-in") expect(result.user.email).toBe("asha@example.com");
  });
});

describe("checkSession", () => {
  it("a 500 marks the session unreachable and keeps nobody signed in", async () => {
    stubServer(() => json({}, 500));
    await checkSession();
    const state = useStudioStore.getState();
    expect(state.authChecked).toBe(true);
    expect(state.authUnreachable).toBe(true);
    expect(state.user).toBeNull();
  });

  it("a 401 is signed out, not unreachable", async () => {
    stubServer(() => json({}, 401));
    await checkSession();
    expect(useStudioStore.getState().authUnreachable).toBe(false);
    expect(useStudioStore.getState().authChecked).toBe(true);
  });

  it("a later answer clears the unreachable state and signs in", async () => {
    stubServer(() => json({}, 500));
    await checkSession();
    vi.restoreAllMocks();
    stubServer(() => json(ME));
    await checkSession();
    const state = useStudioStore.getState();
    expect(state.authUnreachable).toBe(false);
    expect(state.user?.id).toBe("usr_1");
    expect(state.projects.map((p) => p.project)).toEqual(["acme-saas"]);
  });
});

describe("a deep link while the server is unreachable", () => {
  it("shows the calm error with Retry, stays on the link, and Retry opens the page", async () => {
    let down = true;
    stubServer(() => (down ? json({}, 500) : json(ME)));
    const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/p/acme-saas/history"] }) });
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId("session-unreachable")).toBeTruthy();
    expect(screen.getByText("Studio couldn't reach the server.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/p/acme-saas/history");
    expect(screen.queryByTestId("auth-screen")).toBeNull();

    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("session-unreachable")).toBeNull());
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
    expect(router.state.location.pathname).toBe("/p/acme-saas/history");
  });

  it("the sign-in page shows the same error instead of the form", async () => {
    stubServer(() => json({}, 503));
    const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/sign-in"] }) });
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId("session-unreachable")).toBeTruthy();
    expect(screen.queryByTestId("auth-screen")).toBeNull();
  });
});
