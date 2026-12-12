// Story 7.14: the account menu (who is signed in, Switch org, Members not yet, Sign out) and the sign-out. Sign out ends
// the server session first; only then is every client trace wiped (the store, the react-query cache, the sidebar's
// remembered places, Studio's browser storage, the palette's recent items, and through the store the live project
// WebSocket). A sign-out the server did not confirm changes nothing and says so, with Retry.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioShell } from "../src/components/StudioShell.tsx";
import { registerStudioNavigator } from "../src/navigation.ts";
import { AccountMenu, accountHeaderLines } from "../src/shell/account-menu.tsx";
import { forgetPlaces, rememberPlace, rememberedPlace } from "../src/shell/sidebar-memory.ts";
import { finishSignOut, isSigningOut, signOutEverywhere, wipeClientState } from "../src/shell/sign-out.ts";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";
import { Toaster, toast } from "../src/ui/toast.tsx";
import { useLiveProjectSync } from "../src/useLiveProjectSync.ts";
import { openMenu } from "./top-bar-helpers.ts";

const ORGS = [
  { id: "org_a", name: "Acme", role: "Owner" },
  { id: "org_v", name: "Viewers", role: "Viewer" },
];

function signedIn() {
  useStudioStore.getState().resetStore({
    authChecked: true,
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [
      { id: "org_a", slug: "a", name: "Acme", role: "owner" },
      { id: "org_v", slug: "v", name: "Viewers", role: "viewer" },
    ],
    activeOrgId: "org_a",
    projects: [{ project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" }],
    activeProjectId: "acme-saas",
    currentRevision: 2,
    projectState: { ...PRESET_BLUEPRINTS["b2b-workspace-app"]!, project: "acme-saas" },
  });
}

/** Leaves a trace in every place the wipe clears. */
function leaveTraces(queryClient: QueryClient) {
  queryClient.setQueryData(["p", "acme-saas", "revisions"], [{ revision: 2 }]);
  rememberPlace("/p/$project/workflows/$workflowId", { project: "acme-saas", workflowId: "wf-billing" }, { step: "node-pick" });
  sessionStorage.setItem("studio:proposalOps:acme-saas:prop_1", "[]");
  localStorage.setItem("px_studio_data_browser_ws_acme-saas", "ws_alpha");
  localStorage.setItem("studio:inspector-width", "400");
}

// Sonner captures the pointer on its toasts; jsdom has no pointer capture.
beforeEach(() => {
  Element.prototype.setPointerCapture ??= function setPointerCapture() {};
  Element.prototype.releasePointerCapture ??= function releasePointerCapture() {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  finishSignOut();
  forgetPlaces();
  sessionStorage.clear();
  localStorage.clear();
});

describe("the account menu", () => {
  it("names who is signed in on its trigger, and opens on the header, Switch org, Members and Sign out", async () => {
    const onSignOut = vi.fn();
    const onOpenMembers = vi.fn();
    render(
      <AccountMenu
        userName="Asha"
        email="asha@example.com"
        orgs={ORGS}
        activeOrgId="org_a"
        onSwitchOrg={vi.fn()}
        onSignOut={onSignOut}
        onOpenMembers={onOpenMembers}
      />,
    );
    expect(screen.getByRole("button", { name: "Account: Asha" })).toBeTruthy();
    const menu = await openMenu("account-menu-trigger");

    const header = within(menu).getByTestId("account-menu-header");
    expect([...header.children].map((el) => el.textContent)).toEqual(["Asha", "asha@example.com", "Owner in Acme"]);
    // Not a link and not an item: the arrows skip it, and the menu reads it as its description.
    expect(header.closest("a")).toBeNull();
    expect(header.getAttribute("role")).toBeNull();
    expect(menu.getAttribute("aria-describedby")).toBe(header.id);

    const items = [...menu.querySelectorAll('[role^="menuitem"]')].map((el) => el.getAttribute("data-testid"));
    expect(items).toEqual(["account-org-org_a", "account-org-org_v", "account-members", "account-sign-out"]);
    expect(within(menu).getByRole("group", { name: "Switch org" })).toBeTruthy();

    // Story 11.16: Members opens Settings on its Members section.
    const members = within(menu).getByTestId("account-members");
    expect(members.getAttribute("aria-disabled")).toBeNull();
    await userEvent.setup().click(members);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);

    const again = await openMenu("account-menu-trigger");
    await userEvent.setup().click(within(again).getByTestId("account-sign-out"));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("lists open invites first, names them on the trigger, and opens the one chosen", async () => {
    const onOpenInvite = vi.fn();
    render(
      <AccountMenu
        userName="Asha"
        email="asha@example.com"
        orgs={ORGS}
        activeOrgId="org_a"
        onSwitchOrg={vi.fn()}
        onSignOut={vi.fn()}
        onOpenMembers={vi.fn()}
        invites={[{ id: "inv_1", orgName: "Northwind", role: "builder", invitedByName: "Dana" }]}
        onOpenInvite={onOpenInvite}
      />,
    );
    expect(screen.getByRole("button", { name: "Account: Asha, 1 invite" })).toBeTruthy();
    const menu = await openMenu("account-menu-trigger");
    const items = [...menu.querySelectorAll('[role^="menuitem"]')].map((el) => el.getAttribute("data-testid"));
    expect(items[0]).toBe("account-invite-inv_1");
    const invite = within(menu).getByTestId("account-invite-inv_1");
    expect(invite.textContent).toContain("Join Northwind");
    expect(invite.textContent).toContain("As a builder, from Dana");
    await userEvent.setup().click(invite);
    expect(onOpenInvite).toHaveBeenCalledWith("inv_1");
  });

  it("says the role in the current org, and leaves out what it does not know", () => {
    expect(accountHeaderLines("v@example.com", ORGS[1])).toEqual(["v@example.com", "Viewer in Viewers"]);
    expect(accountHeaderLines("", undefined)).toEqual([]);
  });

  it("Esc closes it and returns focus to the avatar", async () => {
    render(
      <AccountMenu
        userName="Asha"
        email="asha@example.com"
        orgs={ORGS}
        activeOrgId="org_a"
        onSwitchOrg={vi.fn()}
        onSignOut={vi.fn()}
        onOpenMembers={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    screen.getByTestId("account-menu-trigger").focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("account-menu-trigger"));
  });
});

describe("signing out", () => {
  beforeEach(signedIn);

  it("ends the server session first, then wipes the store, the query cache, remembered places and Studio's storage", async () => {
    const queryClient = new QueryClient();
    leaveTraces(queryClient);
    const order: string[] = [];
    const request = vi.fn(async () => {
      order.push(`request (user ${useStudioStore.getState().user?.id ?? "none"})`);
    });
    const toSignIn = vi.fn(() => {
      order.push(`sign-in (user ${useStudioStore.getState().user?.id ?? "none"}, signing out ${isSigningOut()})`);
      return true;
    });

    // Story 12.6: push turned on here for this user.
    localStorage.setItem(
      "studio.push.v1",
      JSON.stringify({ userId: "usr_1", keyId: "k1", endpoint: "https://fcm.googleapis.com/fcm/send/x", orgs: { org_a: { deviceId: "psub_1", sentAt: 1 } } }),
    );

    const result = await signOutEverywhere({ queryClient, toSignIn, request });

    expect(result).toEqual({ ok: true });
    // Push is turned off on this device: the next person here gets none of this user's notifications.
    expect(localStorage.getItem("studio.push.v1")).toBeNull();
    expect(order).toEqual(["request (user usr_1)", "sign-in (user none, signing out true)"]);
    const state = useStudioStore.getState();
    expect(state.user).toBeNull();
    expect(state.orgs).toEqual([]);
    expect(state.projects).toEqual([]);
    expect(state.activeProjectId).toBeNull();
    expect(state.projectState).toBeNull();
    expect(state.authChecked).toBe(true);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(rememberedPlace("acme-saas", "org_a", "workflows")).toBeUndefined();
    expect(sessionStorage.getItem("studio:proposalOps:acme-saas:prop_1")).toBeNull();
    expect(localStorage.getItem("px_studio_data_browser_ws_acme-saas")).toBeNull();
    // A layout preference is not the user's data: it stays.
    expect(localStorage.getItem("studio:inspector-width")).toBe("400");
    // The sign-in page ends the sign-out; a signed-out visitor is again sent there with their URL.
    finishSignOut();
    expect(isSigningOut()).toBe(false);
  });

  it("a failed sign-out (offline or 5xx) changes nothing: the user, the cache, the places and the storage stay", async () => {
    const queryClient = new QueryClient();
    leaveTraces(queryClient);
    const toSignIn = vi.fn(() => true);
    const onFailed = vi.fn();
    const result = await signOutEverywhere({ queryClient, toSignIn, onFailed, request: () => Promise.reject(new TypeError("Failed to fetch")) });

    expect(result).toEqual({ ok: false, error: "Failed to fetch" });
    expect(toSignIn).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledWith("Failed to fetch");
    expect(isSigningOut()).toBe(false);
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
    expect(useStudioStore.getState().projects).toHaveLength(1);
    expect(queryClient.getQueryData(["p", "acme-saas", "revisions"])).toEqual([{ revision: 2 }]);
    expect(rememberedPlace("acme-saas", "org_a", "workflows")).toBeDefined();
    expect(sessionStorage.getItem("studio:proposalOps:acme-saas:prop_1")).toBe("[]");
    expect(localStorage.getItem("px_studio_data_browser_ws_acme-saas")).toBe("ws_alpha");
  });

  it("calls Better Auth's sign-out and treats a 5xx as not signed out", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message: "boom" }), { status: 500 }));
    const result = await signOutEverywhere({ queryClient: null, toSignIn: () => true });
    expect(result).toEqual({ ok: false, error: "boom" });
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/sign-out", expect.objectContaining({ method: "POST", credentials: "include" }));
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
  });

  it("a second click while one runs shares it: one request", async () => {
    let release: () => void = () => undefined;
    const request = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const first = signOutEverywhere({ queryClient: null, toSignIn: () => true, request });
    const second = signOutEverywhere({ queryClient: null, toSignIn: () => true, request });
    release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a failed request reports once, however many clicks shared it", async () => {
    let fail: (error: Error) => void = () => undefined;
    const request = () => new Promise<void>((_, reject) => (fail = reject));
    const onFailedFirst = vi.fn();
    const onFailedSecond = vi.fn();
    const first = signOutEverywhere({ queryClient: null, toSignIn: () => true, request, onFailed: onFailedFirst });
    const second = signOutEverywhere({ queryClient: null, toSignIn: () => true, request, onFailed: onFailedSecond });
    fail(new Error("offline"));
    expect(await first).toEqual({ ok: false, error: "offline" });
    expect(await second).toEqual({ ok: false, error: "offline" });
    expect(onFailedFirst).toHaveBeenCalledTimes(1);
    expect(onFailedSecond).not.toHaveBeenCalled();
  });

  it("with no router to show the sign-in page, the sign-out ends itself: the flag does not outlive it", async () => {
    const result = await signOutEverywhere({ queryClient: null, toSignIn: () => false, request: async () => undefined });
    expect(result).toEqual({ ok: true });
    expect(isSigningOut()).toBe(false);
  });

  it("the next sign-in clears the flag, whichever page it happens on", () => {
    wipeClientState(null);
    expect(isSigningOut()).toBe(true);
    useStudioStore.getState().setAuth({ id: "usr_2", email: "b@example.com", name: "B" }, []);
    expect(isSigningOut()).toBe(false);
  });

  it("dismisses the old session's toasts", async () => {
    render(<Toaster />);
    act(() => {
      toast("Saved revision r12");
    });
    expect(await screen.findByText("Saved revision r12")).toBeTruthy();
    act(() => wipeClientState(null));
    await waitFor(() => expect(screen.queryByText("Saved revision r12")).toBeNull());
  });

  it("drops the answer of a request the old session started (session epoch)", async () => {
    const epochBefore = useStudioStore.getState().sessionEpoch;
    let answer: (value: Response) => void = () => undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (input) =>
        new Promise<Response>((resolve) => {
          if (String(input).includes("/activity")) answer = resolve;
          else resolve(new Response("{}", { status: 404 }));
        }),
    );
    const loading = useStudioStore.getState().loadProjectActivity();
    await waitFor(() => expect(answer).not.toBe(undefined));
    wipeClientState(null);
    expect(useStudioStore.getState().sessionEpoch).toBe(epochBefore + 1);
    answer(new Response(JSON.stringify({ events: [{ id: "evt_old", summary: "the old account's change" }] }), { status: 200 }));
    expect(await loading).toEqual([]);
    expect(useStudioStore.getState().activityFeed).toEqual([]);
    expect(useStudioStore.getState().user).toBeNull();
  });

  it("drops a commit's answer that lands after the sign-out: no project state, revisions or error come back", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    const committing = useStudioStore.getState().commitOps([{ type: "enable_brick", brickId: "audit-trail", config: {} }], "Turn on audit trail");
    wipeClientState(null);
    answer(new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), { status: 500 }));
    const result = await committing;
    expect(result.ok).toBe(false);
    const state = useStudioStore.getState();
    expect(state.projectState).toBeNull();
    expect(state.revisions).toEqual([]);
    expect(state.mutationError).toBeNull();
    expect(state.isMutating).toBe(false);
  });

  it("closes the live project WebSocket", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    const sockets: FakeSocket[] = [];
    // A socket that, like a real one, tells its close listeners when it closes: a close that set off a reconnect
    // would show up as a second socket.
    class FakeSocket {
      url: string;
      readyState = 1;
      listeners: Record<string, Array<() => void>> = {};
      close = vi.fn(() => {
        this.readyState = 3;
        for (const listener of this.listeners.close ?? []) listener();
      });
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      addEventListener(type: string, listener: () => void) {
        (this.listeners[type] ??= []).push(listener);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    function Live() {
      useLiveProjectSync(true, { proposals: false });
      return null;
    }
    render(<Live />);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("/api/projects/acme-saas/ws");
    act(() => wipeClientState(null));
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
    expect(sockets[0]!.readyState).toBe(3);
    // the reconnect delay is at most 2s; nothing reconnects
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    expect(sockets).toHaveLength(1);
    vi.unstubAllGlobals();
  });
});

describe("Sign out in the shell", () => {
  let unregister: () => void = () => undefined;
  beforeEach(() => {
    signedIn();
    unregister = registerStudioNavigator(() => undefined);
  });
  afterEach(() => unregister());

  function renderShell(queryClient: QueryClient) {
    render(
      <QueryClientProvider client={queryClient}>
        <StudioShell />
      </QueryClientProvider>,
    );
  }

  it("when the server does not sign out, keeps the user signed in and says so in a toast with Retry", async () => {
    let fail = true;
    const signOutCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/auth/sign-out") {
        signOutCalls.push(url);
        if (fail) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    const queryClient = new QueryClient();
    queryClient.setQueryData(["p", "acme-saas", "revisions"], [{ revision: 2 }]);
    renderShell(queryClient);
    const user = userEvent.setup();

    const menu = await openMenu("account-menu-trigger");
    await user.click(within(menu).getByTestId("account-sign-out"));
    expect(await screen.findByText("Couldn't sign out")).toBeTruthy();
    expect(screen.getByText("You're still signed in. Check your connection and try again.")).toBeTruthy();
    expect(useStudioStore.getState().user?.id).toBe("usr_1");
    expect(screen.getByTestId("studio-topbar")).toBeTruthy();
    expect(queryClient.getQueryData(["p", "acme-saas", "revisions"])).toBeDefined();

    // one toast for the failed request
    expect(screen.getAllByText("Couldn't sign out")).toHaveLength(1);

    // Retry, now that the server answers: signed out, everything wiped.
    fail = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(useStudioStore.getState().user).toBeNull());
    expect(signOutCalls).toHaveLength(2);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });
});

describe("the sign-in route ends the sign-out", () => {
  it("clears the no-redirect flag once it shows signed out", async () => {
    const { createMemoryHistory, createRouter, RouterProvider } = await import("@tanstack/react-router");
    const { routeTree } = await import("../src/routeTree.gen.ts");
    window.__STUDIO_BOOTSTRAP__ = { user: null };
    wipeClientState(null);
    expect(isSigningOut()).toBe(true);
    const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/sign-in"] }) });
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId("auth-screen")).toBeTruthy();
    expect(isSigningOut()).toBe(false);
    delete window.__STUDIO_BOOTSTRAP__;
  });
});
