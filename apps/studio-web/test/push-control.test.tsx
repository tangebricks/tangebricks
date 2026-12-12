// Story 12.6: the "Push notifications on this device" control says each state honestly (an unsupported browser, push
// not set up on this Studio, notifications blocked: no button that would do nothing), never asks the browser on
// render, and hides itself where it is only an offer and push can't be used.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUSH_COPY } from "../src/copy/push.ts";
import { PushControl } from "../src/notifications/push-control.tsx";
import type { PushEnvironment } from "../src/notifications/push-subscribe.ts";

let configured = true;
let asks = 0;

function environment(overrides: Partial<PushEnvironment> = {}, permission: NotificationPermission = "default"): PushEnvironment {
  return {
    serviceWorker: { register: vi.fn(), getRegistration: async () => undefined } as unknown as PushEnvironment["serviceWorker"],
    notifications: {
      permission,
      requestPermission: async () => {
        asks += 1;
        return "granted";
      },
    },
    pushSupported: true,
    storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    userAgent: "test",
    userId: "user_a",
    now: () => 0,
    ...overrides,
  };
}

function show(env: PushEnvironment, props: { hideWhenUnavailable?: boolean; phoneAction?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PushControl orgId="org_a" environment={env} {...props} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  configured = true;
  asks = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/push/public-key") {
      return configured
        ? new Response(JSON.stringify({ publicKey: "BPublicKey", keyId: "k1" }), { status: 200 })
        : new Response(JSON.stringify({ error: { code: "PUSH_NOT_CONFIGURED", message: "off" } }), { status: 503 });
    }
    return new Response(JSON.stringify({ devices: [] }), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Story 12.6: PushControl", () => {
  it("off: offers Turn on push, lists no devices, and has not asked the browser", async () => {
    show(environment());
    await waitFor(() => expect(screen.getByTestId("push-control").getAttribute("data-state")).toBe("off"));
    expect(screen.getByTestId("push-control-state").textContent).toBe(PUSH_COPY.off);
    expect(screen.getByTestId("push-control-toggle").textContent).toBe(PUSH_COPY.turnOn);
    await waitFor(() => expect(screen.getByTestId("push-devices-empty").textContent).toBe(PUSH_COPY.noDevices));
    expect(asks).toBe(0);
  });

  it.each([
    ["unsupported", environment({ pushSupported: false }), PUSH_COPY.unsupported],
    ["blocked", environment({}, "denied"), PUSH_COPY.blocked],
  ] as const)("%s: says so, with no button", async (state, env, words) => {
    show(env);
    await waitFor(() => expect(screen.getByTestId("push-control").getAttribute("data-state")).toBe(state));
    expect(screen.getByTestId("push-control-state").textContent).toBe(words);
    expect(screen.queryByTestId("push-control-toggle")).toBeNull();
    expect(asks).toBe(0);
  });

  it("not set up on this Studio: says so, with no button", async () => {
    configured = false;
    show(environment());
    await waitFor(() => expect(screen.getByTestId("push-control").getAttribute("data-state")).toBe("not-configured"));
    expect(screen.getByTestId("push-control-state").textContent).toBe(PUSH_COPY.notConfigured);
    expect(screen.queryByTestId("push-control-toggle")).toBeNull();
  });

  it("as an offer, renders nothing where push can't be used", async () => {
    configured = false;
    const { container } = show(environment(), { hideWhenUnavailable: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.innerHTML).toBe("");
    cleanup();
    const unsupported = show(environment({ pushSupported: false }), { hideWhenUnavailable: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unsupported.container.innerHTML).toBe("");
  });

  it("Story 12.11: an iPhone in a Safari tab is told to add Studio to the Home Screen, with no button", async () => {
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
    show(environment({ userAgent: iphone, standalone: false }));
    await waitFor(() => expect(screen.getByTestId("push-control").getAttribute("data-state")).toBe("add-to-home-screen"));
    expect(screen.getByTestId("push-control-state").textContent).toBe(PUSH_COPY.addToHomeScreen);
    expect(screen.queryByTestId("push-control-toggle")).toBeNull();
    expect(asks).toBe(0);
    cleanup();
    const offer = show(environment({ userAgent: iphone, standalone: false }), { hideWhenUnavailable: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(offer.container.innerHTML).toBe("");
  });

  it("Story 12.11: on the phone its buttons carry the guard's push allowance, and only there", async () => {
    show(environment(), { phoneAction: true });
    await waitFor(() => expect(screen.getByTestId("push-control-toggle").getAttribute("data-phone-action")).toBe("push"));
    cleanup();
    show(environment());
    await waitFor(() => expect(screen.getByTestId("push-control-toggle").getAttribute("data-phone-action")).toBeNull());
  });
});
