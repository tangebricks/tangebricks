// Story 11.17: Settings' Project and Data retention sections. Project: the display name is saved trimmed through PATCH
// /api/projects/:project and the switcher's list shows it at once; a name the server would refuse is named before
// anything is sent; the slug is read-only with Copy and why it can't change; a viewer sees the reason and can't save.
// Data retention: the form moved here from History with its tests unchanged (the describe below is story 8.7's, moved
// as it was). The URL: `section=project|retention` is the view, and an old History `?tab=retention` link is sent here.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_COPY } from "../src/copy/settings.ts";
import { DEFAULT_VIEW, correctHistorySearch, hrefForState, historySearchSchema, settingsSearchSchema, viewFromSearch } from "../src/navigation.ts";
import { SettingsPage } from "../src/pages/settings/index.tsx";
import { PROJECT_NAME_MAX, normalizeProjectName, projectNameProblem } from "../src/pages/settings/project.tsx";
import { RetentionSection, clampDays, deletionSentence, parseRedactKeys } from "../src/pages/settings/retention.tsx";
import { ProjectSwitcher } from "../src/shell/project-switcher.tsx";
import { useStudioStore } from "../src/store.ts";
import { projectLabel } from "../src/types.ts";
import type { StudioOrgRole } from "../src/types.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function signInAs(role: StudioOrgRole, displayName: string | null = null) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme", orgId: "org_1", revision: 3, semanticHash: "h", updatedAt: "x", displayName }],
    activeProjectId: "acme",
    activeNav: "settings",
    view: { ...DEFAULT_VIEW },
  });
}

describe("whether old data is deleted here (story 16.9)", () => {
  const now = Date.parse("2026-12-31T12:00:00.000Z");
  it("says so only when the clean-up did it, and says when it stopped", () => {
    expect(deletionSentence(null, now)).toContain("have not been deleted yet");
    expect(deletionSentence("2026-12-31T03:17:00.000Z", now)).toBe(
      "Older runs and logs were last deleted on 31 Dec 2026. Studio does this in its daily clean-up.",
    );
    expect(deletionSentence("2026-12-20T03:17:00.000Z", now)).toContain("on 20 Dec 2026, and not since");
    expect(deletionSentence(undefined, now)).toBeNull();
  });
});

describe("the retention settings, moved in unchanged", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json({
        settings: {
          projectId: "acme",
          orgId: "org_1",
          runRetentionDays: 21,
          telemetryRetentionDays: 5,
          captureStepIoInProd: false,
          additionalRedactKeys: ["ssn"],
          updatedAt: "",
          updatedBy: null,
          oldDataDeletedAt: null,
        },
      }),
    );
  });

  it("clamps the days as the legacy view did and splits the keys on commas", () => {
    expect(clampDays("120", 1, 90, 14)).toBe(90);
    expect(clampDays("0", 1, 90, 14)).toBe(14);
    expect(clampDays("abc", 1, 30, 7)).toBe(7);
    expect(clampDays("12.4", 1, 30, 7)).toBe(12);
    expect(parseRedactKeys(" ssn, ,pin ,")).toEqual(["ssn", "pin"]);
  });

  it("loads the saved settings into the form", async () => {
    signInAs("builder");
    render(<RetentionSection project="acme" />, { wrapper: withClient(newClient()) });
    await waitFor(() => expect((screen.getByTestId("retention-run-days-input") as HTMLInputElement).value).toBe("21"));
    expect((screen.getByTestId("retention-telemetry-days-input") as HTMLInputElement).value).toBe("5");
    expect(screen.getByTestId("retention-deletion-state").textContent).toContain("have not been deleted yet");
    expect((screen.getByTestId("retention-redact-keys-input") as HTMLInputElement).value).toBe("ssn");
  });

  it("a viewer sees the fields and Save disabled, with the reason (can('manage_retention'))", async () => {
    signInAs("viewer");
    render(<RetentionSection project="acme" />, { wrapper: withClient(newClient()) });
    await waitFor(() => expect((screen.getByTestId("retention-run-days-input") as HTMLInputElement).value).toBe("21"));
    expect((screen.getByTestId("retention-run-days-input") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId("retention-settings-save-button").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Viewers can't change data retention. Ask an owner, admin or builder.").length).toBeGreaterThan(0);
  });
});

describe("Settings, Project (story 11.17)", () => {
  let calls: Array<{ method: string; url: string; body: unknown }> = [];
  beforeEach(() => {
    calls = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (method === "PATCH" && url === "/api/projects/acme") {
        const name = String((body as { displayName: string }).displayName);
        if (name === "refused") return json({ error: { code: "INVALID_PROJECT_NAME", message: "no" } }, 400);
        return json({ project: "acme", orgId: "org_1", displayName: name === "" ? null : name });
      }
      return new Promise<Response>(() => {});
    });
  });

  const openProject = () => {
    useStudioStore.getState().setView({ settingsSection: "project" });
    render(<SettingsPage />, { wrapper: withClient(newClient()) });
  };

  it("renames the project: sends the name trimmed, and the store's project list (the switcher) shows it at once", async () => {
    signInAs("builder");
    openProject();
    const input = screen.getByTestId("settings-project-name") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("acme");
    expect(screen.getByTestId("settings-project-save").getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(input, { target: { value: "  Billing app  " } });
    fireEvent.submit(screen.getByTestId("settings-project-form"));
    await waitFor(() => expect(useStudioStore.getState().projects[0]?.displayName).toBe("Billing app"));
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([{ method: "PATCH", url: "/api/projects/acme", body: { displayName: "Billing app" } }]);
    expect((screen.getByTestId("settings-project-name") as HTMLInputElement).value).toBe("Billing app");
    expect(screen.getByTestId("settings-project-save").getAttribute("aria-disabled")).toBe("true");
    // The slug did not change.
    expect(useStudioStore.getState().activeProjectId).toBe("acme");
  });

  it("an emptied name clears it, and the project is shown by its slug again", async () => {
    signInAs("owner", "Billing app");
    openProject();
    const input = screen.getByTestId("settings-project-name") as HTMLInputElement;
    expect(input.value).toBe("Billing app");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.submit(screen.getByTestId("settings-project-form"));
    await waitFor(() => expect(useStudioStore.getState().projects[0]?.displayName).toBeNull());
    expect(projectLabel(useStudioStore.getState().projects[0]!)).toBe("acme");
  });

  it("a name the server would refuse is named before anything is sent", async () => {
    signInAs("owner");
    openProject();
    fireEvent.change(screen.getByTestId("settings-project-name"), { target: { value: "x".repeat(PROJECT_NAME_MAX + 1) } });
    fireEvent.submit(screen.getByTestId("settings-project-form"));
    expect(await screen.findByText(SETTINGS_COPY.project.tooLong(PROJECT_NAME_MAX))).toBeTruthy();
    fireEvent.change(screen.getByTestId("settings-project-name"), { target: { value: "evil\u202Egnp" } });
    expect(await screen.findByText(SETTINGS_COPY.project.badCharacters)).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("the slug is read-only, with why it can't change, and Copy puts it on the clipboard", async () => {
    signInAs("viewer");
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    openProject();
    const slug = screen.getByTestId("settings-project-slug") as HTMLInputElement;
    expect(slug.value).toBe("acme");
    expect(slug.readOnly).toBe(true);
    expect(screen.getByText(SETTINGS_COPY.project.slugHelper)).toBeTruthy();
    fireEvent.click(screen.getByTestId("settings-project-copy-slug"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("acme"));
  });

  it("a viewer sees the name, the field off with the reason, and can't save", async () => {
    signInAs("viewer", "Billing app");
    openProject();
    const input = screen.getByTestId("settings-project-name") as HTMLInputElement;
    expect(input.value).toBe("Billing app");
    expect(input.disabled).toBe(true);
    expect(screen.getAllByText("Viewers can't change this project. Ask an owner, admin or builder.").length).toBeGreaterThan(0);
    expect(screen.getByTestId("settings-project-save").getAttribute("aria-disabled")).toBe("true");
    fireEvent.submit(screen.getByTestId("settings-project-form"));
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("a refusal from Studio keeps the typed name and changes nothing", async () => {
    signInAs("owner");
    openProject();
    fireEvent.change(screen.getByTestId("settings-project-name"), { target: { value: "refused" } });
    fireEvent.submit(screen.getByTestId("settings-project-form"));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect((screen.getByTestId("settings-project-name") as HTMLInputElement).value).toBe("refused");
    expect(useStudioStore.getState().projects[0]?.displayName).toBeNull();
  });

  it("checks a name as the server does: NFC and trimmed, at most 64 characters (not UTF-16 units), no control or direction characters", () => {
    expect(normalizeProjectName("  Cafe\u0301  ")).toBe("Café");
    expect(projectNameProblem("🚀".repeat(64))).toBeNull();
    expect(projectNameProblem("x".repeat(65))).toBe(SETTINGS_COPY.project.tooLong(64));
    for (const bad of ["a\nb", "a\tb", "a\u0000b", "a\u0085b", "a\u202Eb", "a\u2066b", "a\u200Fb"]) {
      expect(projectNameProblem(bad), JSON.stringify(bad)).toBe(SETTINGS_COPY.project.badCharacters);
    }
    expect(projectNameProblem("Billing · 請求")).toBeNull();
  });
});

describe("the switcher shows the display name as plain text, and still picks by slug", () => {
  it("shows a name when there is one, the slug when not, and never renders markup from a name", () => {
    const onSelect = vi.fn();
    render(
      <ProjectSwitcher
        projects={["acme", "beta"]}
        current="acme"
        names={{ acme: "<b>Billing</b> app", beta: "beta" }}
        onSelect={onSelect}
        onNewProject={() => {}}
      />,
    );
    const trigger = screen.getByTestId("project-switcher");
    expect(trigger.getAttribute("data-project")).toBe("acme");
    expect(screen.getByTestId("project-switcher-name").textContent).toBe("<b>Billing</b> app");
    expect(trigger.querySelector("b")).toBeNull();
  });
});

describe("the Settings sections and the old History retention link (story 11.17)", () => {
  it("section=project|retention|danger is the view, Members when omitted (story 11.18 builds Danger zone)", () => {
    expect(viewFromSearch("settings", settingsSearchSchema.parse({ section: "project" }), DEFAULT_VIEW).settingsSection).toBe("project");
    expect(viewFromSearch("settings", settingsSearchSchema.parse({ section: "retention" }), DEFAULT_VIEW).settingsSection).toBe("retention");
    expect(viewFromSearch("settings", settingsSearchSchema.parse({ section: "danger" }), DEFAULT_VIEW).settingsSection).toBe("danger");
    expect(viewFromSearch("settings", settingsSearchSchema.parse({}), DEFAULT_VIEW).settingsSection).toBe("members");
    signInAs("owner");
    const state = useStudioStore.getState();
    expect(hrefForState({ ...state, view: { ...state.view, settingsSection: "retention" } })).toBe("/p/acme/settings?section=retention");
    expect(hrefForState({ ...state, view: { ...state.view, settingsSection: "members" } })).toBe("/p/acme/settings");
  });

  it("History has no retention tab any more, and an old ?tab=retention link opens Settings' Retention, keeping the environment", () => {
    // The old value is kept by the search schema only so the route can send it on; the view never shows it.
    expect(historySearchSchema.parse({ tab: "retention" }).tab).toBe("retention");
    expect(viewFromSearch("history", historySearchSchema.parse({ tab: "retention" }), DEFAULT_VIEW).historyTab).toBe("timeline");
    const redirectOf = (pathname: string, search: Record<string, unknown>) => {
      try {
        correctHistorySearch({ location: { pathname, search } });
      } catch (thrown) {
        return (thrown as { options?: { href?: string }; href?: string }).options?.href ?? (thrown as { href?: string }).href;
      }
      return null;
    };
    expect(redirectOf("/p/acme/history", { tab: "retention" })).toBe("/p/acme/settings?section=retention");
    expect(redirectOf("/p/acme/history/4", { tab: "retention", env: "production" })).toBe("/p/acme/settings?section=retention&env=production");
    expect(redirectOf("/p/acme/history", { tab: "audit" })).toBeNull();
  });

  it("the page's tabs are Project, Members, Data retention, Danger zone and Organization, and choosing one sets the section", async () => {
    signInAs("owner");
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    render(<SettingsPage />, { wrapper: withClient(newClient()) });
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Project", "Members", "Data retention", "Danger zone", "Organization"]);
    fireEvent.click(screen.getByRole("tab", { name: "Data retention" }));
    await waitFor(() => expect(useStudioStore.getState().view.settingsSection).toBe("retention"));
    expect(await screen.findByTestId("retention-settings-panel")).toBeTruthy();
  });
});
