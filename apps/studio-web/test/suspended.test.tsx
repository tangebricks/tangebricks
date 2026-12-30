// Story 16.7: what a suspended person sees in place of Studio, and how Studio gets there.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthScreen } from "../src/components/AuthScreen.tsx";
import { Suspended } from "../src/components/suspended.tsx";
import { SIGN_UP_COPY, SUSPENDED_COPY } from "../src/copy/auth.ts";
import { checkSession, nothingLeft } from "../src/session.ts";
import { useSessionExpiry } from "../src/shell/session-expiry.ts";
import { fetchStudioProjects } from "../src/api.ts";
import { useStudioStore } from "../src/store.ts";

vi.mock("../src/pages/_shared/use-sign-out.ts", () => ({ useSignOut: () => vi.fn() }));

const ME = { id: "usr_1", email: "asha@example.com", name: "Asha" };
const ORG = { id: "org_1", slug: "one", name: "One", role: "owner" as const };
const asked: string[] = [];
const serve = (me: object) =>
  vi.stubGlobal("fetch", async (input: string) => {
    asked.push(input);
    return Response.json(input.includes("/auth/me") ? me : { orgs: [], projects: [] });
  });

beforeEach(() => {
  asked.length = 0;
  useStudioStore.setState({ user: null, orgs: [], activeOrgId: null, authChecked: false } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("says that the account is suspended and how to ask about it, and asks the server for nothing else", async () => {
  serve({ user: { ...ME, suspended: { contact: "help@example.com" } }, orgs: [] });
  await checkSession();
  expect(asked).toEqual(["/api/auth/me"]);
  expect(useStudioStore.getState().authChecked).toBe(true);
  render(<Suspended />);
  expect(screen.getByRole("heading").textContent).toBe(SUSPENDED_COPY.heading);
  expect(screen.getByText(SUSPENDED_COPY.contact("help@example.com"))).toBeTruthy();
  expect(screen.getByRole("button", { name: SUSPENDED_COPY.signOut })).toBeTruthy();
});

it("names no contact when the Studio has none", async () => {
  serve({ user: { ...ME, suspended: { contact: null } }, orgs: [] });
  await checkSession();
  render(<Suspended />);
  expect(screen.getByTestId("suspended").textContent).not.toContain("To ask about it");
});

it("takes over for a suspended organization only when no other is left", () => {
  const user = { ...ME, suspendedOrgs: [{ id: "org_2", name: "Two" }] };
  expect(nothingLeft(user, [ORG])).toBe(false);
  expect(nothingLeft(user, [])).toBe(true);
  expect(nothingLeft(ME, [])).toBe(false);
  expect(nothingLeft(null, [])).toBe(false);
});

it("shows a person whose only organization is suspended how to ask, and their invitations to others", async () => {
  vi.stubGlobal("fetch", async (input: string) =>
    Response.json(
      input.includes("/invites")
        ? { invites: [{ id: "inv_1", orgId: "org_3", orgName: "Three", role: "builder", invitedByName: null }] }
        : { user: ME, orgs: [], suspendedOrgs: [{ id: "org_2", name: "Two" }], contact: "help@example.com" },
    ),
  );
  await checkSession();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Suspended />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("heading").textContent).toBe(SUSPENDED_COPY.orgsHeading);
  expect(screen.getByText(SUSPENDED_COPY.contact("help@example.com"))).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Join Three" })).toBeTruthy();
});

it.each([
  { what: "a suspended person", me: { user: { ...ME, suspended: { contact: null } }, orgs: [] } },
  { what: "somebody whose organizations are all suspended", me: { user: ME, orgs: [], suspendedOrgs: [{ id: "org_2", name: "Two" }] } },
])("leads $what from the sign-in form to the page", async ({ me }) => {
  vi.stubGlobal("fetch", async (input: string) => {
    if (input.includes("/auth/methods")) return Response.json({ emailPassword: true, github: false });
    if (input.includes("/auth/sign-in")) return Response.json({ user: ME, token: "t" });
    return Response.json(input.includes("/auth/me") ? me : { orgs: [], projects: [] });
  });
  render(<AuthScreen />);
  fireEvent.change(screen.getByTestId("auth-email-input"), { target: { value: ME.email } });
  fireEvent.change(screen.getByTestId("auth-password-input"), { target: { value: "correct-horse-battery" } });
  fireEvent.click(screen.getByTestId("auth-submit-button"));
  await waitFor(() => expect(nothingLeft(useStudioStore.getState().user, useStudioStore.getState().orgs)).toBe(true));
});

it("says after a sign-in with GitHub why it was refused", () => {
  render(<AuthScreen providerError="ACCOUNT_SUSPENDED" />);
  expect(screen.getByText(SIGN_UP_COPY.suspended)).toBeTruthy();
});

it("takes over when the suspension comes while Studio is open", async () => {
  useStudioStore.setState({ user: ME, orgs: [ORG], activeOrgId: ORG.id } as never);
  vi.stubGlobal("fetch", async (input: string) =>
    input.includes("/auth/me")
      ? Response.json({ user: { ...ME, suspended: { contact: null } }, orgs: [] })
      : Response.json({ error: { code: "ACCOUNT_SUSPENDED", message: "no" } }, { status: 401 }),
  );
  const Open = () => {
    useSessionExpiry(new QueryClient());
    return null;
  };
  render(<Open />);
  await fetchStudioProjects().catch(() => undefined);
  await waitFor(() => expect(useStudioStore.getState().user?.suspended).toEqual({ contact: null }));
});
