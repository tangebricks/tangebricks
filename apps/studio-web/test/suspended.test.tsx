// Story 16.7: what a suspended person sees in place of Studio, and how Studio gets there.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Suspended } from "../src/components/suspended.tsx";
import { SUSPENDED_COPY } from "../src/copy/auth.ts";
import { checkSession, nothingLeft } from "../src/session.ts";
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
