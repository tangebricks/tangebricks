// Story 12.11: "Notify me on this phone" in the phone Inbox header opens 12.6's push control inline (no sheet), with its
// devices; Done closes it. Nothing is asked of the browser on render. Every button the panel adds in the phone page area
// carries the route-tree guard's `data-phone-action="push"` allowance. Without the project's org, there is no entry.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_PUSH_COPY } from "../src/copy/phone.ts";
import { PhoneInboxList } from "../src/phone/inbox/list.tsx";
import { useStudioStore } from "../src/store.ts";

let deviceCalls: string[] = [];

function mockApi() {
  deviceCalls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/push/public-key")) return Response.json({ publicKey: "BPublicKey", keyId: "k1" });
    if (url.includes("/push/subscriptions")) {
      deviceCalls.push(url);
      return Response.json({
        devices: [
          {
            id: "dev_1",
            deviceLabel: "Chrome on Android",
            pushService: "fcm.googleapis.com",
            keyId: "k1",
            createdAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            lastSuccessAt: null,
            expiresAt: null,
          },
        ],
      });
    }
    if (url.includes("/proposals")) return Response.json({ proposals: [] });
    if (url.includes("/approvals")) return Response.json({ approvals: [] });
    return Response.json({});
  });
}

function renderInbox() {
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
  const list = createRoute({ getParentRoute: () => root, path: "/p/$project/inbox", component: () => <PhoneInboxList project="acme" /> });
  const router = createRouter({ routeTree: root.addChildren([list]), history: createMemoryHistory({ initialEntries: ["/p/acme/inbox"] }) });
  render(<RouterProvider router={router as never} />);
}

function setStore(projects: Array<{ project: string; orgId: string }>) {
  useStudioStore.setState({
    user: { id: "usr_1", name: "Alice", email: "alice@example.com" },
    orgs: [{ id: "org_1", name: "Acme", slug: "acme", role: "owner" }],
    activeOrgId: "org_1",
    projects,
  } as never);
}

beforeEach(() => {
  mockApi();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStudioStore.setState({ user: null, orgs: [], activeOrgId: null, projects: [] } as never);
});

describe("Story 12.11: push from the phone Inbox header", () => {
  it("the entry opens the control inline (no sheet), and Done closes it", async () => {
    setStore([{ project: "acme", orgId: "org_1" }]);
    renderInbox();
    const entry = await screen.findByTestId("phone-push-entry");
    expect(entry.textContent).toBe(PHONE_PUSH_COPY.entry);
    expect(entry.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("push-control")).toBeNull();

    fireEvent.click(entry);
    const panel = await screen.findByTestId("phone-inbox-push");
    expect(entry.getAttribute("aria-expanded")).toBe("true");
    expect(entry.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("role") ?? "").not.toBe("dialog");
    expect(within(panel).getByTestId("push-control")).toBeTruthy();
    // Story 12.15: the Android help line, under the control: which phones, and what to change.
    const help = within(panel).getByTestId("phone-push-android-help");
    expect(help.textContent).toBe(PHONE_PUSH_COPY.androidHelp);
    expect(help.textContent).toMatch(/Xiaomi.*Poco.*HyperOS/);
    expect(help.textContent).toContain("No restrictions");
    expect(help.textContent).toContain("Autostart");

    // Every button in the page area is Inbox's own (none here) or the push panel's, marked for the guard.
    await waitFor(() => expect(screen.getByTestId("push-control").getAttribute("data-state")).not.toBe("checking"));
    const buttons = Array.from(screen.getByTestId("phone-page").querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.map((b) => b.getAttribute("data-phone-action"))).toEqual(buttons.map(() => "push"));

    fireEvent.click(within(panel).getByTestId("phone-push-close"));
    await waitFor(() => expect(screen.queryByTestId("phone-inbox-push")).toBeNull());
    expect(entry.getAttribute("aria-expanded")).toBe("false");
  });

  it("without the project's org there is no entry", async () => {
    setStore([]);
    renderInbox();
    await screen.findByTestId("phone-inbox");
    expect(screen.queryByTestId("phone-push-entry")).toBeNull();
    expect(deviceCalls).toEqual([]);
  });
});
