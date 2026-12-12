// Story 13.2: a new user's first run. The name rules and slug of New project's name step; the dialog's inline
// validation, its friendly create error (never the server's raw message) and the display name saved after the create;
// the shell with no project (no placeholder slug, no environment chip, Deploy saying why, one next step); and the
// no-Cloudflare-account Deploy, which opens the redesigned sandbox sheet with Connect Cloudflare instead of the old modal.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioShell } from "../src/components/StudioShell.tsx";
import { NEW_PROJECT_COPY, NO_PROJECT_COPY } from "../src/copy/projects.ts";
import { DEPLOYS_COPY, NO_ACCOUNT_COPY } from "../src/copy/deploys.ts";
import { clearConnectCloudflareRequest, connectCloudflareRequested, openConnectCloudflare } from "../src/data/cloudflare-account.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { DeployEntrySheet, useDeployEntry } from "../src/shell/deploy-entry.tsx";
import { NewProjectDialog } from "../src/shell/new-project-dialog.tsx";
import { nameProblem, slugFromName } from "../src/shell/project-name.ts";
import { useStudioStore } from "../src/store.ts";
import { registerOpenLayer } from "../src/ui/lib/layers.ts";
import { Toaster, toast } from "../src/ui/toast.tsx";
import { openMenu } from "./top-bar-helpers.ts";

type Handler = (body: unknown) => { status: number; body: unknown };
let routes: Record<string, Handler> = {};
let calls: Array<{ method: string; path: string; body: unknown }> = [];
const fetchBefore = globalThis.fetch;

function route(method: string, path: string, status: number, body: unknown) {
  routes[`${method} ${path}`] = () => ({ status, body });
}

function signIn(role: "owner" | "viewer", projects: Array<{ project: string }> = []) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "nina@example.com", name: "Nina" },
    orgs: [{ id: "org_1", slug: "nina", name: "Nina's org", role }],
    activeOrgId: "org_1",
    projects: projects.map((p) => ({ project: p.project, orgId: "org_1", revision: 0, semanticHash: "h", updatedAt: "" })),
    activeProjectId: projects[0]?.project ?? null,
    view: { ...DEFAULT_VIEW },
  });
}

beforeEach(() => {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
  routes = {};
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return new Promise<Response>(() => {});
    const answer = handler(body);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
  vi.useRealTimers();
});

describe("the project name and its slug", () => {
  it("makes the slug from the name: lowercase, accents dropped, one dash per run, 40 characters at most", () => {
    expect(slugFromName("Invoice tool")).toBe("invoice-tool");
    expect(slugFromName("  Café  Orders!! v2 ")).toBe("cafe-orders-v2");
    expect(slugFromName("2024 report")).toBe("report");
    expect(slugFromName("a".repeat(50))).toHaveLength(40);
    expect(slugFromName(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
  });

  it("says why a name can't be used, in words that say what to do", () => {
    const copy = NEW_PROJECT_COPY.problems;
    expect(nameProblem("   ", [])).toBe(copy.empty);
    expect(nameProblem("x".repeat(65), [])).toBe(copy.tooLong(64));
    expect(nameProblem("line\nbreak", [])).toBe(copy.hidden);
    expect(nameProblem("123", [])).toBe(copy.noLetter);
    expect(nameProblem("Default", [])).toBe(copy.reserved("default"));
    expect(nameProblem("Invoice tool", ["invoice-tool"])).toBe(copy.taken("invoice-tool"));
    expect(nameProblem("Invoice tool", ["other"])).toBeNull();
  });
});

describe("New project's name step", () => {
  function renderDialog(props: Partial<Parameters<typeof NewProjectDialog>[0]> = {}) {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<NewProjectDialog open orgId="org_1" taken={["taken-one"]} onClose={onClose} onCreated={onCreated} {...props} />);
    return { onCreated, onClose };
  }
  const input = () => screen.getByTestId("new-project-name-input") as HTMLInputElement;

  beforeEach(() => signIn("owner"));

  it("previews the address as the name is typed, and checks the name before anything is sent", async () => {
    renderDialog();
    expect(screen.getByRole("dialog", { name: NEW_PROJECT_COPY.title })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(input()));
    expect(screen.getByTestId("new-project-slug").textContent).toBe(NEW_PROJECT_COPY.slugEmpty);

    fireEvent.click(screen.getByTestId("new-project-create"));
    expect(await screen.findByText(NEW_PROJECT_COPY.problems.empty)).toBeTruthy();

    fireEvent.change(input(), { target: { value: "Taken One" } });
    expect(screen.getByTestId("new-project-slug").textContent).toBe("/p/taken-one");
    expect(screen.getByText(NEW_PROJECT_COPY.problems.taken("taken-one"))).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-project-create"));
    expect(calls).toEqual([]);
  });

  it("creates the project at the slug, saves the name, and adds it to the switcher's list", async () => {
    route("POST", "/api/orgs/org_1/projects", 201, { project: "invoice-tool", orgId: "org_1", revision: 0 });
    route("PATCH", "/api/projects/invoice-tool", 200, { project: "invoice-tool", orgId: "org_1", displayName: "Invoice tool" });
    const { onCreated } = renderDialog();
    fireEvent.change(input(), { target: { value: "Invoice tool" } });
    fireEvent.click(screen.getByTestId("new-project-create"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("invoice-tool", true));
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/orgs/org_1/projects", "PATCH /api/projects/invoice-tool"]);
    expect(calls[0]!.body).toEqual({ project: "invoice-tool" });
    expect(calls[1]!.body).toEqual({ displayName: "Invoice tool" });
    expect(useStudioStore.getState().projects.find((p) => p.project === "invoice-tool")?.displayName).toBe("Invoice tool");
  });

  it("a name that is already its slug is not saved a second time; Enter submits", async () => {
    route("POST", "/api/orgs/org_1/projects", 201, { project: "orders", orgId: "org_1", revision: 0 });
    const { onCreated } = renderDialog({ initialName: "orders" });
    expect(input().value).toBe("orders");
    fireEvent.submit(screen.getByTestId("new-project-dialog"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("orders", true));
    expect(calls.map((c) => c.method)).toEqual(["POST"]);
  });

  it("a refused create reads as the shared error copy, with the server's words only under Details", async () => {
    route("POST", "/api/orgs/org_1/projects", 409, {
      error: { code: "PROJECT_ALREADY_EXISTS", message: 'Project "acme" belongs to another organization' },
    });
    const { onCreated } = renderDialog();
    fireEvent.change(input(), { target: { value: "Acme" } });
    fireEvent.click(screen.getByTestId("new-project-create"));
    const error = await screen.findByTestId("new-project-error");
    expect(error.textContent).toContain("A project with that name already exists.");
    expect(error.textContent).not.toContain("belongs to another organization");
    expect(screen.getByText(NEW_PROJECT_COPY.failed)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    // Typing again clears the failure.
    fireEvent.change(input(), { target: { value: "Acme two" } });
    expect(screen.queryByTestId("new-project-error")).toBeNull();
  });

  it("keeps the created project when its name can't be saved, and says so", async () => {
    route("POST", "/api/orgs/org_1/projects", 201, { project: "invoice-tool", orgId: "org_1", revision: 0 });
    route("PATCH", "/api/projects/invoice-tool", 500, { error: { code: "INTERNAL", message: "boom" } });
    const { onCreated } = renderDialog();
    fireEvent.change(input(), { target: { value: "Invoice tool" } });
    fireEvent.click(screen.getByTestId("new-project-create"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("invoice-tool", false));
  });

  it("a viewer can't create, and the dialog says why", () => {
    renderDialog({ disabledReason: "Viewers can't create projects. Ask an owner, admin or builder." });
    const create = screen.getByTestId("new-project-create");
    expect(create.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Viewers can't create projects. Ask an owner, admin or builder.").length).toBeGreaterThan(0);
  });
});

describe("the first screen with no project", () => {
  it("says so: no placeholder slug, no environment chip, Deploy says why, and one next step that names the project", async () => {
    signIn("owner");
    render(<StudioShell />);
    expect(screen.getByTestId("project-switcher-name").textContent).toBe(NO_PROJECT_COPY.switcher);
    expect(document.body.textContent).not.toContain("unselected-project");
    expect(screen.queryByTestId("env-chip")).toBeNull();
    expect(screen.queryByTestId("legacy-page-toolbar")).toBeNull();
    const deploy = screen.getByTestId("deploy-button");
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(NO_PROJECT_COPY.deployReason)).toBeTruthy();
    expect(document.body.textContent).not.toContain("still loading");

    const view = screen.getByTestId("view-overview");
    expect(view.textContent).toContain(NO_PROJECT_COPY.title);
    fireEvent.click(within(view).getByRole("button", { name: NO_PROJECT_COPY.action }));
    expect(await screen.findByRole("dialog", { name: NEW_PROJECT_COPY.title })).toBeTruthy();
  });

  it("the switcher's menu lists no project, only New project, which opens the name step", async () => {
    signIn("owner");
    render(<StudioShell />);
    const menu = await openMenu("project-switcher");
    expect(within(menu).queryAllByRole("menuitemradio")).toHaveLength(0);
    fireEvent.click(within(menu).getByTestId("new-project-button"));
    expect(await screen.findByRole("dialog", { name: NEW_PROJECT_COPY.title })).toBeTruthy();
  });

  it("a `?newProject=` hint fills in the name", async () => {
    signIn("owner");
    useStudioStore.setState({ view: { ...DEFAULT_VIEW, newProject: "invoice-ui" } });
    render(<StudioShell />);
    fireEvent.click(within(screen.getByTestId("view-overview")).getByRole("button", { name: NO_PROJECT_COPY.action }));
    await screen.findByRole("dialog", { name: NEW_PROJECT_COPY.title });
    expect((screen.getByTestId("new-project-name-input") as HTMLInputElement).value).toBe("invoice-ui");
  });
});

describe("Story 13.7: Deploy on an empty project", () => {
  const emptyState = (project: string) => ({ project, bricks: [], entities: [], workflows: [] }) as never;

  it("is disabled with a plain reason while the project has nothing built, and enabled once a brick is on", async () => {
    signIn("owner", [{ project: "acme" }]);
    useStudioStore.setState({ projectState: emptyState("acme") });
    render(<StudioShell />);
    const deploy = screen.getByTestId("deploy-button");
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(DEPLOYS_COPY.emptyProjectReason)).toBeTruthy();
    expect(DEPLOYS_COPY.emptyProjectReason).toBe("Start from a template or turn on a brick to deploy.");

    act(() => useStudioStore.setState({ projectState: { ...(emptyState("acme") as object), bricks: [{ id: "core-auth", config: {} }] } as never }));
    await waitFor(() => expect(screen.getByTestId("deploy-button").getAttribute("aria-disabled")).not.toBe("true"));
    expect(screen.queryByText(DEPLOYS_COPY.emptyProjectReason)).toBeNull();
  });

  it("for a viewer, the role's reason comes first", () => {
    signIn("viewer", [{ project: "acme" }]);
    useStudioStore.setState({ projectState: emptyState("acme") });
    render(<StudioShell />);
    expect(screen.getByTestId("deploy-button").getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText(DEPLOYS_COPY.emptyProjectReason)).toBeNull();
  });
});

describe("the first Deploy with no Cloudflare account", () => {
  function Harness() {
    const entry = useDeployEntry("acme", "org_1", client);
    return (
      <>
        <button type="button" data-testid="open" data-reading={String(entry.reading)} onClick={() => entry.openDeploy()}>
          Deploy
        </button>
        <DeployEntrySheet entry={entry} project="acme" orgId="org_1" />
      </>
    );
  }
  let client: QueryClient;
  function renderHarness() {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    signIn("owner", [{ project: "acme" }]);
    clearConnectCloudflareRequest();
  });

  it("opens the redesigned sandbox sheet, saying why, with Connect Cloudflare; the old modal is gone", async () => {
    route("GET", "/api/projects/acme/environments", 200, { project: "acme", orgId: "org_1", activeToken: null, environments: [] });
    renderHarness();
    fireEvent.click(screen.getByTestId("open"));
    const sheet = await screen.findByTestId("deploy-plan-sheet");
    expect(sheet.getAttribute("data-env")).toBe("sandbox");
    expect(screen.getByTestId("deploy-plan-no-account").textContent).toContain(NO_ACCOUNT_COPY.body);
    expect(screen.queryByTestId("zero-credential-deploy-modal")).toBeNull();
    for (const claim of ["in seconds", "lock-in", "BYOC", "projectx.dev", "free for 7 days"]) expect(document.body.textContent).not.toContain(claim);

    fireEvent.click(screen.getByTestId("deploy-plan-connect-cloudflare"));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-sheet")).toBeNull());
    expect(useStudioStore.getState().activeNav).toBe("connections");
    // The Connections page opens the sheet for this project when it mounts, until that sheet is closed.
    expect(connectCloudflareRequested("acme")).toBe(true);
    expect(connectCloudflareRequested("another")).toBe(false);
    expect(connectCloudflareRequested("acme")).toBe(true);
    clearConnectCloudflareRequest();
    expect(connectCloudflareRequested("acme")).toBe(false);
  });

  it("with an account connected, Deploy opens the preview plan, with no account note", async () => {
    route("GET", "/api/projects/acme/environments", 200, {
      project: "acme",
      orgId: "org_1",
      activeToken: { tokenRef: "tok_1", orgId: "org_1", accountId: "a", accountName: "Acme", tokenLast4: "1111", scopes: [], status: "active", createdAt: "" },
      environments: [],
    });
    renderHarness();
    fireEvent.click(screen.getByTestId("open"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-sheet").getAttribute("data-env")).toBe("preview"));
    expect(screen.queryByTestId("deploy-plan-no-account")).toBeNull();
  });

  it("Deploy shows it is working while it reads the environments", async () => {
    renderHarness();
    fireEvent.click(screen.getByTestId("open"));
    await waitFor(() => expect(screen.getByTestId("open").getAttribute("data-reading")).toBe("true"));
    expect(screen.queryByTestId("deploy-plan-sheet")).toBeNull();
  });

  it("a connect request no page takes within 10 seconds is dropped", () => {
    vi.useFakeTimers();
    openConnectCloudflare("acme");
    vi.advanceTimersByTime(9_000);
    expect(connectCloudflareRequested("acme")).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(connectCloudflareRequested("acme")).toBe(false);
  });
});

describe("toasts while a sheet is open", () => {
  it("sit under the sheet's scrim, so a toast that stays never covers the deploy sheet's buttons, and come back after", async () => {
    render(<Toaster />);
    act(() => {
      toast("Added AI Credits SaaS", { action: () => null });
    });
    await waitFor(() => expect(document.querySelector("[data-sonner-toaster]")).not.toBeNull());
    const toaster = () => document.querySelector<HTMLElement>("[data-sonner-toaster]")!;
    expect(toaster().style.zIndex).toBe("");
    let release = () => {};
    act(() => {
      release = registerOpenLayer("sheet");
    });
    expect(toaster().style.zIndex).toBe("40");
    act(() => release());
    expect(toaster().style.zIndex).toBe("");
  });
});
