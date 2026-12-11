import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOYS_COPY } from "../src/copy/deploys.ts";
import { PHONE_COPY, PHONE_INBOX_COPY } from "../src/copy/phone.ts";
import { PHONE_DEPLOYS_COPY } from "../src/copy/phone-deploys.ts";
import { phoneMeta } from "../src/phone/deploys/phone-meta.ts";
import { PhoneInboxItem } from "../src/phone/inbox/item.tsx";
import { PhoneProjectPage } from "../src/phone/load-error.tsx";
import { PhoneOverview } from "../src/phone/overview/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState } from "../src/types.ts";
import { useProjectLoad } from "../src/useProjectLoad.ts";

// Story 13.5 (audit P1-13 to P1-17, P2-8, P2-9): the phone's robustness. A project that fails to load shows an error with
// Retry; a project switch never shows the last project's state or its load failure; the decision bar warns when a
// suggestion is out of date and shows why its buttons are disabled as text; the Deploys cards don't send the person to
// a Try your app the phone doesn't have, nor say "not deployed" three times. Touch target sizes and spacing need layout
// and are measured in e2e/phone-robustness.spec.ts.

// The project's live sync is the socket and its HTTP catch-up; here its load answer is driven by the test.
let onLoad: ((result: { ok: boolean }) => void) | undefined;
vi.mock("../src/useLiveProjectSync.ts", () => ({
  useLiveProjectSync: (_enabled: boolean, options: { onLoad?: (result: { ok: boolean }) => void }) => {
    onLoad = options.onLoad;
  },
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const blueprint = (project: string, brick: string) =>
  ({
    schemaVersion: 2,
    project,
    identity: "stub",
    bricks: [{ id: brick, config: {} }],
    entities: [],
    workflows: [],
    secretRefs: [],
  }) as unknown as BlueprintState;

const suggestion = {
  proposalId: "prop_1",
  project: "acme",
  baseRev: 3,
  actor: { type: "agent", id: "agent:claude-code", client: "Claude Code" },
  ops: [{ opId: "o1", type: "enable_brick", brickId: "audit-trail", config: {} }],
  summary: "Turn on the audit trail",
  status: "pending",
  risk: { level: "normal", reasons: [] },
  createdAt: new Date(Date.now() - 60_000).toISOString(),
};

let held: Promise<void> | null = null;

function mockApi() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") {
      if (held) await held;
      return json({ proposal: { ...suggestion, status: "accepted", acceptedRev: 6 }, revision: 6 });
    }
    if (url.includes("/proposals")) return json({ proposals: [suggestion] });
    if (url.includes("/approvals")) return json({ approvals: [] });
    if (url.includes("/environments")) return json({ environments: [], sandbox: null });
    if (url.includes("/revisions")) return json({ revisions: [], hasMore: false });
    if (url.includes("/activity")) return json({ events: [] });
    return json({});
  });
}

function renderRoute(path: string, pattern: string, page: () => React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <div data-testid="phone-page">
          <Outlet />
        </div>
      </QueryClientProvider>
    ),
  });
  const route = createRoute({ getParentRoute: () => root, path: pattern, component: page });
  const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: [path] }) });
  render(<RouterProvider router={router as never} />);
  return router;
}

beforeEach(() => {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
    projectState: null,
    currentRevision: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  held = null;
  onLoad = undefined;
});

describe("a project that fails to load (audit P1-13)", () => {
  const retry = vi.fn();
  const page = (status: "loading" | "ok" | "error") => (
    <PhoneProjectPage project="acme" name="Acme app" load={{ status, retry }}>
      <p data-testid="the-page">page</p>
    </PhoneProjectPage>
  );

  it("shows the error with a Retry the route guard allows, in place of the page; Retry loads it again", () => {
    render(page("error"));
    expect(screen.queryByTestId("the-page")).toBeNull();
    expect(screen.getByTestId("phone-load-error").textContent).toContain(PHONE_COPY.loadFailed("Acme app"));
    const button = screen.getByTestId("phone-load-retry");
    expect(button.getAttribute("data-phone-action")).toBe("retry");
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("shows the page while loading, once loaded, and when only a later catch-up failed", () => {
    render(page("loading"));
    expect(screen.getByTestId("the-page")).toBeTruthy();
    cleanup();
    useStudioStore.setState({ projectState: blueprint("acme", "credit-wallet") });
    render(page("error"));
    expect(screen.getByTestId("the-page")).toBeTruthy();
    expect(screen.queryByTestId("phone-load-error")).toBeNull();
  });

  it("another project's state in the store doesn't count as loaded", () => {
    useStudioStore.setState({ projectState: blueprint("other", "credit-wallet") });
    render(page("error"));
    expect(screen.getByTestId("phone-load-error")).toBeTruthy();
  });
});

describe("a project switch (audit P1-17)", () => {
  it("the load status starts again at loading, so the last project's failure never shows on the next", () => {
    const { result, rerender } = renderHook(({ project }) => useProjectLoad(project), { initialProps: { project: "first" } });
    expect(result.current.status).toBe("loading");
    act(() => onLoad?.({ ok: false }));
    expect(result.current.status).toBe("error");
    rerender({ project: "second" });
    expect(result.current.status).toBe("loading");
    act(() => onLoad?.({ ok: true }));
    expect(result.current.status).toBe("ok");
  });

  it("the phone Overview shows its loading state, never the last project's bricks", async () => {
    mockApi();
    useStudioStore.setState({ projectState: blueprint("other", "credit-wallet"), currentRevision: 9, catalog: {} });
    renderRoute("/p/acme/overview", "/p/$project/overview", () => <PhoneOverview project="acme" />);
    await waitFor(() => expect(screen.getByTestId("phone-overview").getAttribute("data-state")).toBe("loading"));
    expect(screen.queryByTestId("phone-overview-bricks")).toBeNull();
    expect(screen.getByTestId("phone-page").textContent).not.toContain("credit-wallet");
  });
});

describe("the decision bar (audit P1-14 to P1-16)", () => {
  const openItem = () => renderRoute("/p/acme/inbox/prop_1", "/p/$project/inbox/$itemId", () => <PhoneInboxItem project="acme" />);

  it("warns above Accept when the app changed since the suggestion's revision", async () => {
    mockApi();
    useStudioStore.setState({ projectState: blueprint("acme", "credit-wallet"), currentRevision: 5 });
    openItem();
    await waitFor(() => expect(screen.getByTestId("phone-inbox-accept")).toBeTruthy());
    const stale = screen.getByTestId("phone-inbox-stale");
    expect(stale.textContent).toContain("based on revision 3, now revision 5");
    expect(stale.textContent).toContain("Check the changes before accepting.");
    // The warning comes before the buttons.
    expect(stale.compareDocumentPosition(screen.getByTestId("phone-inbox-accept")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says nothing when the suggestion is based on the current revision, or before the project has loaded", async () => {
    mockApi();
    useStudioStore.setState({ projectState: blueprint("acme", "credit-wallet"), currentRevision: 3 });
    openItem();
    await waitFor(() => expect(screen.getByTestId("phone-inbox-accept")).toBeTruthy());
    expect(screen.queryByTestId("phone-inbox-stale")).toBeNull();
    cleanup();
    // Another project's revision is not this project's.
    useStudioStore.setState({ projectState: blueprint("other", "credit-wallet"), currentRevision: 9 });
    openItem();
    await waitFor(() => expect(screen.getByTestId("phone-inbox-accept")).toBeTruthy());
    expect(screen.queryByTestId("phone-inbox-stale")).toBeNull();
  });

  it("while a decision saves, why the buttons are disabled is visible text that describes both", async () => {
    let release: () => void = () => undefined;
    held = new Promise<void>((resolve) => (release = resolve));
    mockApi();
    useStudioStore.setState({ projectState: blueprint("acme", "credit-wallet"), currentRevision: 3 });
    openItem();
    await waitFor(() => expect(screen.getByTestId("phone-inbox-accept")).toBeTruthy());
    expect(screen.queryByTestId("phone-inbox-decide-reason")).toBeNull();
    fireEvent.click(screen.getByTestId("phone-inbox-accept"));
    const reason = await screen.findByTestId("phone-inbox-decide-reason");
    expect(reason.textContent).toBe(PHONE_INBOX_COPY.saving);
    expect(reason.hidden).toBe(false);
    for (const id of ["phone-inbox-accept", "phone-inbox-reject"]) {
      const button = screen.getByTestId(id);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("aria-describedby")?.split(" ")).toContain(reason.id);
    }
    await act(async () => release());
  });
});

describe("Deploys copy that leads nowhere (audit P2-8, P2-9)", () => {
  it("a card that runs nothing has no meta line repeating it", () => {
    expect(phoneMeta([DEPLOYS_COPY.notDeployedMeta])).toEqual([]);
  });

  it("the sandbox lines say Try your app is on a computer, not on the phone's Overview", () => {
    expect(phoneMeta([DEPLOYS_COPY.sandboxTry])).toEqual([PHONE_DEPLOYS_COPY.sandboxNone]);
    expect(phoneMeta([DEPLOYS_COPY.sandboxExpired])).toEqual([PHONE_DEPLOYS_COPY.sandboxExpired]);
    expect(phoneMeta([DEPLOYS_COPY.sandboxDeleted])).toEqual([PHONE_DEPLOYS_COPY.sandboxDeleted]);
    for (const line of [PHONE_DEPLOYS_COPY.sandboxNone, PHONE_DEPLOYS_COPY.sandboxExpired, PHONE_DEPLOYS_COPY.sandboxDeleted]) {
      expect(line).toContain("on a computer");
      expect(line).not.toContain("from Overview");
    }
  });

  it("keeps every other line", () => {
    expect(phoneMeta(["Deployed 5 min ago", "Up to date"])).toEqual(["Deployed 5 min ago", "Up to date"]);
  });
});
