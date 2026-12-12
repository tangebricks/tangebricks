// Story 11.18: Settings' Danger zone. What Studio deletes, the deployed environments that keep running on the user's
// Cloudflare account, and Delete project, which stays off until the slug is typed exactly; then DELETE
// /api/projects/:project is sent with the typed slug, the project leaves the store's list and Studio opens the org's
// project list. A builder sees why it's off and can't delete; a refusal keeps the project. The org's project list has
// its own URL.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_COPY } from "../src/copy/settings.ts";
import { DEFAULT_VIEW, hrefForState } from "../src/navigation.ts";
import { DangerSection, deleteConfirmProblem, keptEnvironments } from "../src/pages/settings/danger.tsx";
import { useStudioStore } from "../src/store.ts";
import { Toaster } from "../src/ui/toast.tsx";
import type { StudioOrgRole } from "../src/types.ts";

const navigateSpy = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigateSpy,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  navigateSpy.mockReset();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={newClient()}>{children}</QueryClientProvider>;

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [
      { project: "acme", orgId: "org_1", revision: 3, semanticHash: "h", updatedAt: "x", displayName: "Acme billing" },
      { project: "other", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "x", displayName: null },
    ],
    activeProjectId: "acme",
    activeNav: "settings",
    view: { ...DEFAULT_VIEW, settingsSection: "danger" },
  });
}

const environment = (envName: "preview" | "production", deployedRev: number | null) => ({
  projectId: "acme",
  orgId: "org_1",
  envName,
  target: { type: "byoc", accountId: "acct", tokenRef: "tok", envName },
  accountName: "My account",
  deployedRev,
  buildHash: null,
  codeHash: null,
  graphHash: null,
  status: "connected",
  updatedAt: "x",
});

/** Answers the environments read and the delete; returns the delete requests seen. */
function mockApi(deleteAnswer: Response = json({ ok: true, deletedProject: "acme", orgId: "org_1", pendingPurge: false })) {
  const deletes: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "DELETE") {
      deletes.push({ url, body: JSON.parse(String(init.body)) });
      return deleteAnswer.clone();
    }
    if (url.includes("/environments")) {
      return json({ project: "acme", orgId: "org_1", activeToken: null, environments: [environment("production", 7), environment("preview", null)] });
    }
    return json({});
  });
  return deletes;
}

describe("Story 11.18: the Danger zone", () => {
  it("checks the typed slug exactly, as the server does", () => {
    expect(deleteConfirmProblem("", "acme")).toBe(SETTINGS_COPY.danger.typeFirst);
    expect(deleteConfirmProblem("Acme", "acme")).toBe(SETTINGS_COPY.danger.mismatch);
    expect(deleteConfirmProblem(" acme", "acme")).toBe(SETTINGS_COPY.danger.mismatch);
    expect(deleteConfirmProblem("acme", "acme")).toBeNull();
  });

  it("lists only the environments deployed on Cloudflare as kept", () => {
    expect(keptEnvironments([environment("production", 7), environment("preview", null)] as never)).toEqual([
      { envName: "production", text: "Production on My account, revision 7" },
    ]);
  });

  it("says what is deleted and what keeps running, and deletes only after the slug is typed, then opens the project list", async () => {
    signInAs("owner");
    const deletes = mockApi();
    render(<DangerSection />, { wrapper });
    expect(screen.getByTestId("settings-danger-deleted").textContent).toContain("Secrets and connections");
    expect((await screen.findByTestId("settings-danger-env-production")).textContent).toBe("Production on My account, revision 7");
    expect(screen.queryByTestId("settings-danger-env-preview")).toBeNull();
    expect(screen.getByTestId("settings-danger-kept-secrets").textContent).toContain("keeps its own secrets and data");

    const button = screen.getByTestId("settings-danger-delete") as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled") === "true" || button.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("settings-danger-confirm"), { target: { value: "Acme billing" } });
    fireEvent.click(button);
    expect(deletes).toHaveLength(0);

    fireEvent.change(screen.getByTestId("settings-danger-confirm"), { target: { value: "acme" } });
    fireEvent.click(screen.getByTestId("settings-danger-delete"));
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith({ to: "/o/$org/projects", params: { org: "org_1" } }));
    expect(deletes).toEqual([{ url: expect.stringContaining("/api/projects/acme"), body: { confirmProject: "acme" } }]);
    expect(useStudioStore.getState().projects.map((p) => p.project)).toEqual(["other"]);
  });

  it("a refusal (a deploy is running) keeps the project and says why", async () => {
    signInAs("admin");
    mockApi(json({ error: { code: "DEPLOY_RUNNING", message: "running" } }, 409));
    render(
      <>
        <DangerSection />
        <Toaster />
      </>,
      { wrapper },
    );
    fireEvent.change(screen.getByTestId("settings-danger-confirm"), { target: { value: "acme" } });
    fireEvent.click(screen.getByTestId("settings-danger-delete"));
    expect(await screen.findByText(/A deploy of this project is running/)).toBeTruthy();
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(useStudioStore.getState().projects.map((p) => p.project)).toEqual(["acme", "other"]);
  });

  it("a builder sees why it's off and can't delete", async () => {
    signInAs("builder");
    const deletes = mockApi();
    render(<DangerSection />, { wrapper });
    expect(screen.getByTestId("settings-danger").getAttribute("data-state")).toBe("read-only");
    expect(screen.getByTestId("settings-danger-read-only").textContent).toMatch(/Builders can't delete this project/);
    fireEvent.change(screen.getByTestId("settings-danger-confirm"), { target: { value: "acme" } });
    fireEvent.click(screen.getByTestId("settings-danger-delete"));
    await new Promise((r) => setTimeout(r, 20));
    expect(deletes).toHaveLength(0);
  });

  it("the org's project list has its own URL", () => {
    signInAs("owner");
    const state = useStudioStore.getState();
    expect(hrefForState({ ...state, activeNav: "projects" })).toBe("/o/org_1/projects");
    expect(hrefForState({ ...state, view: { ...state.view, settingsSection: "danger" } })).toBe("/p/acme/settings?section=danger");
  });
});
