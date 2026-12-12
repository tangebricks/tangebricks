// Story 11.16: the Settings page's Members section. An owner sees the members and open invites; Add member sends an
// invite by email (the sheet says Studio sends no email); Change role and Remove ask in a dialog; the last owner's
// actions are off with the reason. A builder sees the table read-only, with the reason and no emails.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OrgMembersPayload } from "../src/api.ts";
import { SETTINGS_COPY } from "../src/copy/settings.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { SettingsPage } from "../src/pages/settings/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

const at = "2026-12-01T10:00:00.000Z";
let data: OrgMembersPayload;
let calls: Array<{ method: string; path: string; body: unknown }> = [];
const fetchBefore = globalThis.fetch;

function signIn(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "u_me", email: "me@example.com", name: "Me" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme", orgId: "org_1", revision: 3, semanticHash: "h", updatedAt: at }],
    activeProjectId: "acme",
    currentRevision: 3,
    activeNav: "settings",
    view: { ...DEFAULT_VIEW },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  data = {
    members: [
      { userId: "u_me", name: "Me", email: "me@example.com", role: "owner", joinedAt: at },
      { userId: "u_bo", name: "Bo", email: "bo@example.com", role: "builder", joinedAt: at },
    ],
    invites: [{ id: "inv_1", email: "new@example.com", role: "viewer", invitedBy: { userId: "u_me", name: "Me" }, createdAt: at, expiresAt: at }],
  };
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const role = useStudioStore.getState().orgs[0]?.role;
    if (method === "GET" && url.pathname === "/api/orgs/org_1/members") {
      return role === "owner" || role === "admin" ? json(data) : json({ members: data.members.map(({ email: _e, ...m }) => m) });
    }
    if (method === "POST" && url.pathname === "/api/orgs/org_1/members") {
      const { email, role: invited } = body as { email: string; role: StudioOrgRole };
      data.invites = [...(data.invites ?? []), { id: "inv_2", email, role: invited, invitedBy: { userId: "u_me", name: "Me" }, createdAt: at, expiresAt: at }];
      return json({ invite: { id: "inv_2", email, role: invited, status: "pending" } }, 202);
    }
    const member = /^\/api\/orgs\/org_1\/members\/(\w+)$/.exec(url.pathname);
    if (member && method === "PATCH") {
      data.members = data.members.map((m) => (m.userId === member[1] ? { ...m, role: (body as { role: StudioOrgRole }).role } : m));
      return json({ member: {} });
    }
    if (member && method === "DELETE") {
      data.members = data.members.filter((m) => m.userId !== member[1]);
      return json({ ok: true });
    }
    const invite = /^\/api\/orgs\/org_1\/invites\/(\w+)$/.exec(url.pathname);
    if (invite && method === "DELETE") {
      data.invites = (data.invites ?? []).filter((i) => i.id !== invite[1]);
      return json({ ok: true });
    }
    return new Promise<Response>(() => {});
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

const section = () => screen.getByTestId("settings-members");
const menuFor = (label: string) => screen.getByRole("button", { name: `More actions for ${label}` });
const disabled = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled");

describe("Settings page, Members (story 11.16)", () => {
  it("shows members with emails, roles and joined dates, then open invites marked Invited", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(section().getAttribute("data-state")).toBe("ready"));
    expect(screen.getByRole("tab", { name: "Members" }).getAttribute("aria-selected")).toBe("true");
    expect(section().textContent).toContain("bo@example.com");
    expect(screen.getByTestId("member-role-u_bo").textContent).toBe("Builder");
    expect(screen.getByTestId("member-name-inv_1").textContent).toContain("Invited");
    expect(section().textContent).toContain(SETTINGS_COPY.members.notJoined);
  });

  it("invites by email from the sheet, which says Studio sends no email", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(section().getAttribute("data-state")).toBe("ready"));
    fireEvent.click(screen.getByRole("button", { name: SETTINGS_COPY.members.add }));
    const sheet = await screen.findByTestId("add-member-sheet");
    expect(sheet.textContent).toContain(SETTINGS_COPY.addSheet.noEmailSent);
    fireEvent.click(screen.getByTestId("add-member-send"));
    expect(document.body.textContent).toContain(SETTINGS_COPY.reasons.noEmail);
    fireEvent.change(within(sheet).getByTestId("add-member-email"), { target: { value: "zoe@example.com" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("add-member-send"));
    });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ email: "zoe@example.com", role: "builder" });
    await waitFor(() => expect(screen.getByTestId("member-name-inv_2").textContent).toContain("zoe@example.com"));
  });

  it("changes a role in a dialog and removes in a confirm naming the member", async () => {
    const user = userEvent.setup();
    signIn("owner");
    renderPage();
    await waitFor(() => expect(section().getAttribute("data-state")).toBe("ready"));
    fireEvent.click(menuFor(SETTINGS_COPY.members.rowLabel("Bo")));
    fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(SETTINGS_COPY.members.changeRole) }));
    const dialog = await screen.findByRole("dialog", { name: SETTINGS_COPY.roleDialog.title("Bo") });
    const select = within(dialog).getByRole("combobox");
    act(() => select.focus());
    await user.keyboard("{ArrowDown}");
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /^Viewer/ }));
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("role-dialog-save"));
    });
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ path: "/api/orgs/org_1/members/u_bo", body: { role: "viewer" } });
    await waitFor(() => expect(screen.getByTestId("member-role-u_bo").textContent).toBe("Viewer"));

    fireEvent.click(menuFor(SETTINGS_COPY.members.rowLabel("Bo")));
    fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`^${SETTINGS_COPY.members.remove}`) }));
    const confirm = await screen.findByRole("dialog", { name: SETTINGS_COPY.confirmRemove("Bo", "Acme").title });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove member" }));
    });
    expect(calls.find((c) => c.method === "DELETE")?.path).toBe("/api/orgs/org_1/members/u_bo");
    await waitFor(() => expect(screen.queryByTestId("member-role-u_bo")).toBeNull());
  });

  it("keeps the last owner's Change role and Remove off, with the reason", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(section().getAttribute("data-state")).toBe("ready"));
    fireEvent.click(menuFor(SETTINGS_COPY.members.rowLabel("Me")));
    for (const name of [SETTINGS_COPY.members.changeRole, SETTINGS_COPY.members.remove]) {
      const item = await screen.findByRole("menuitem", { name: new RegExp(`^${name}`) });
      expect(disabled(item)).toBe(true);
      expect(item.textContent).toContain(SETTINGS_COPY.reasons.lastOwner);
    }
  });

  it("a builder sees the table read-only with the reason, and no emails or invites", async () => {
    signIn("builder");
    renderPage();
    await waitFor(() => expect(section().getAttribute("data-state")).toBe("read-only"));
    const reason = "Builders can't manage members. Ask an owner or admin.";
    expect(screen.getByTestId("settings-members-read-only").textContent).toContain(reason);
    expect(section().textContent).not.toContain("bo@example.com");
    expect(screen.queryByTestId("member-name-inv_1")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: /Email/ })).toBeNull();
    const add = screen.getByRole("button", { name: SETTINGS_COPY.members.add });
    expect(add.hasAttribute("disabled") || add.getAttribute("aria-disabled") === "true").toBe(true);
  });
});
