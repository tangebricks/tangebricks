// Story 11.19 (carried over from story 2.14's and 3.10's Connected screen test, assertion for assertion): the Connected
// apps page. A made-up app (`https://shop.example`) whose stubbed status says auth: brick and wallet: shadow: the
// timeline shows auth "on bricks since" its first brick hour with brick and app error rates, wallet as shadow, and the
// bricks it uses linked to the catalog. Error states, the add, analytics token and replace sheets, remove, the viewer's
// read-only page and keyboard reach are covered; so are the secret rules (write-only, cleared on close, never in the
// query client or local storage) and the selection and window in the view (the URL).
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createStudioQueryClient } from "../src/api.ts";
import type { ConnectedProjectOverview, ConnectedProjectSummary } from "../src/api.ts";
import { CONNECTED_COPY } from "../src/copy/connected.ts";
import { DEFAULT_VIEW, hrefForState } from "../src/navigation.ts";
import { ConnectedAppsPage } from "../src/pages/connected/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

const WAIT = { timeout: 5_000 };

const project: ConnectedProjectSummary = {
  id: "cpj_shop",
  orgId: "org_acme",
  name: "Shop",
  baseUrl: "https://shop.example",
  statusKeyHint: "••••9c21",
  tokenRef: "tok_ref_1",
  dataset: "shop_route_handlers",
  createdBy: "usr_owner",
  createdAt: "2026-11-28T09:00:00.000Z",
};

function overview(overrides: Partial<ConnectedProjectOverview> = {}): ConnectedProjectOverview {
  return {
    project,
    window: "7d",
    status: {
      version: 1,
      project: "shop",
      generatedAt: "2026-11-28T10:00:00.000Z",
      bricks: [
        { id: "core-auth", version: "1.0.0" },
        { id: "made-up-brick", version: "0.1.0" },
      ],
      switch: { variable: "ROUTE_SWITCH", groups: { auth: "brick", wallet: "shadow" } },
      shadow: [{ group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z" }],
    },
    traffic: {
      window: "7d",
      groups: [
        { group: "auth", handlers: { app: { total: 100, errors: 10 }, brick: { total: 900, errors: 9 }, shadow: { total: 0, errors: 0 } } },
        { group: "wallet", handlers: { app: { total: 0, errors: 0 }, brick: { total: 0, errors: 0 }, shadow: { total: 400, errors: 0 } } },
      ],
    },
    timeline: [
      { group: "auth", state: "brick", since: "2026-11-20T09:00:00.000Z" },
      {
        group: "wallet",
        state: "shadow",
        since: "2026-11-26T13:00:00.000Z",
        shadow: { group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z" },
      },
    ],
    ...overrides,
  };
}

let projects: ConnectedProjectSummary[] = [];
let overviewBody: ConnectedProjectOverview = overview();
const requests: Array<{ method: string; url: string; body?: any }> = [];
const tokenRow = (tokenRef: string, accountName: string, status: "active" | "revoked", last4: string) => ({
  tokenRef,
  orgId: "org_acme",
  accountId: "a".repeat(32),
  accountName,
  tokenLast4: last4,
  scopes: [] as string[],
  status,
  createdAt: "x",
  lastVerifiedAt: null,
});
let orgTokens: Array<ReturnType<typeof tokenRow>> = [];
let tokensFail = false;
let client: QueryClient;

function setRole(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_owner", email: "owner@example.com", name: "Owner" },
    orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role }],
    activeOrgId: "org_acme",
    activeProjectId: "acme-billing",
    activeNav: "connected",
    view: { ...DEFAULT_VIEW },
  });
}

function renderPage() {
  client = createStudioQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ConnectedAppsPage />
    </QueryClientProvider>,
  );
}

/** Selects an app in the list, as a click on its row does. */
async function openApp(name = "Shop") {
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(`^${name}`) }, WAIT));
}

/** Opens a ui Select (inside the element with `testId`) and picks the option named `name`. */
async function pick(testId: string, name: string | RegExp) {
  const user = userEvent.setup();
  const trigger = within(screen.getByTestId(testId)).getByRole("combobox");
  act(() => trigger.focus());
  await user.keyboard("{ArrowDown}");
  await user.click(await screen.findByRole("option", { name }, WAIT));
}

/** The option labels of a ui Select (opened, read, closed). */
async function optionsOf(testId: string): Promise<string[]> {
  const user = userEvent.setup();
  const trigger = within(screen.getByTestId(testId)).getByRole("combobox");
  act(() => trigger.focus());
  await user.keyboard("{ArrowDown}");
  const popup = await screen.findByRole("listbox", {}, WAIT).catch(() => null);
  const names = (popup ? within(popup).getAllByRole("option") : []).map((o) => o.textContent ?? "");
  await user.keyboard("{Escape}");
  return names;
}

beforeEach(() => {
  projects = [project];
  orgTokens = [tokenRow("tok_ref_1", "Main", "active", "abcd"), tokenRow("tok_ref_old", "Old", "revoked", "zzzz")];
  overviewBody = overview();
  requests.length = 0;
  tokensFail = false;
  localStorage.clear();
  setRole("owner");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/cloudflare-tokens") && method === "POST") {
      const saved = { ...tokenRow("tok_ref_analytics", body.accountName ?? "Analytics", "active", String(body.token).slice(-4)), scopes: ["analytics:read"] };
      orgTokens = [saved, ...orgTokens];
      return json(saved, 201);
    }
    if (url.endsWith("/cloudflare-tokens")) {
      if (tokensFail) return json({ error: { code: "TOKENS_DOWN", message: "Cloudflare tokens could not be listed" } }, 500);
      return json({ tokens: orgTokens });
    }
    if (url.includes("/overview")) return json(overviewBody);
    if (url.endsWith("/connected-projects") && method === "POST") {
      if (body.dataset === "taken") return json({ error: { code: "INVALID_DATASET", message: "dataset must be lower-case letters" } }, 400);
      const created = { ...project, id: "cpj_new", name: body.name, baseUrl: body.baseUrl, dataset: body.dataset, tokenRef: body.tokenRef };
      projects = [created, ...projects];
      return json(created, 201);
    }
    if (url.endsWith("/connected-projects")) return json({ orgId: "org_acme", projects });
    if (method === "PATCH") {
      if (body.statusKey === "refused key")
        return json({ error: { code: "INVALID_STATUS_KEY", message: "statusKey must be 1 to 512 visible ASCII characters" } }, 400);
      const id = url.split("/").pop();
      const current = projects.find((p) => p.id === id)!;
      const updated = {
        ...current,
        ...(body.statusKey ? { statusKeyHint: `••••${String(body.statusKey).slice(-4)}` } : {}),
        ...(body.tokenRef ? { tokenRef: body.tokenRef } : {}),
      };
      projects = projects.map((p) => (p.id === id ? updated : p));
      return json(updated);
    }
    if (method === "DELETE") {
      projects = projects.filter((p) => !url.endsWith(p.id));
      return json({ ok: true });
    }
    return json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Nothing the query client holds (queries and mutations) contains `secret`. */
function expectNotInClient(secret: string) {
  const held = JSON.stringify([
    client
      .getQueryCache()
      .getAll()
      .map((q) => [q.queryKey, q.state.data, q.state.error ? String(q.state.error) : null]),
    client
      .getMutationCache()
      .getAll()
      .map((m) => [m.state.variables, m.state.data, m.state.error ? String(m.state.error) : null]),
  ]);
  expect(held).not.toContain(secret);
}

describe("Connected apps page", () => {
  test("the timeline: auth on bricks since its first brick hour with brick and app error rates, wallet shadow, bricks linked to the catalog", async () => {
    useStudioStore.setState({ catalog: { "core-auth": {} as never } });
    renderPage();
    await openApp();

    expect((await screen.findByTestId("connected-state-auth", {}, WAIT)).textContent).toBe("On bricks");
    expect(screen.getByTestId("connected-since-auth").textContent).toBe("On bricks since 09:00 UTC on 20 Nov 2026");
    expect(screen.getByTestId("connected-errors-brick-auth").textContent).toBe("brick 1.0%");
    expect(screen.getByTestId("connected-errors-app-auth").textContent).toBe("app 10%");
    expect(screen.getByTestId("connected-share-auth").textContent).toContain("brick 90%");

    expect(screen.getByTestId("connected-state-wallet").textContent).toBe("Shadow");
    expect(screen.getByTestId("connected-shadow-wallet").textContent).toContain("exact over 40 compared");

    // A brick the catalog knows is a link into it; one it does not is plain text.
    const link = screen.getByTestId("connected-brick-link-core-auth");
    expect(link.textContent).toBe("core-auth@1.0.0");
    expect(screen.getByTestId("connected-brick-made-up-brick").textContent).toBe("made-up-brick@0.1.0");
    fireEvent.click(link);
    expect(useStudioStore.getState().activeNav).toBe("bricks");
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "core-auth" });

    // Only Studio's own API was called; the app's URL never.
    expect(requests.every((r) => r.url.startsWith("/api/"))).toBe(true);
    expect(requests.some((r) => r.url.includes("shop.example"))).toBe(false);
  });

  test("the selection and the window are the view (the URL): ?app= picks the app, window= is kept only with one", async () => {
    renderPage();
    await openApp();
    expect(useStudioStore.getState().view.connectedApp).toBe("cpj_shop");
    expect(screen.getByRole("option", { name: /^Shop/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(await screen.findByTestId("connected-window-30d", {}, WAIT));
    expect(useStudioStore.getState().view.connectedWindow).toBe("30d");
    expect(hrefForState(useStudioStore.getState())).toBe("/o/org_acme/connected?app=cpj_shop&window=30d");
    expect(hrefForState({ ...useStudioStore.getState(), view: { ...useStudioStore.getState().view, connectedApp: "" } })).toBe("/o/org_acme/connected");

    // Opened from a link: the app the view names is selected, and one that is gone says so.
    cleanup();
    setRole("owner");
    useStudioStore.getState().setView({ connectedApp: "cpj_shop", connectedWindow: "24h" });
    renderPage();
    expect((await screen.findByTestId("connected-detail", {}, WAIT)).getAttribute("data-app")).toBe("cpj_shop");
    await waitFor(() => expect(requests.some((r) => r.url.includes("/connected-projects/cpj_shop/overview?window=24h"))).toBe(true));
    cleanup();
    setRole("owner");
    useStudioStore.getState().setView({ connectedApp: "cpj_gone" });
    renderPage();
    expect(await screen.findByTestId("connected-gone", {}, WAIT)).toBeTruthy();
  });

  test("window switch and manual refresh refetch the overview", async () => {
    renderPage();
    await openApp();
    await screen.findByTestId("connected-timeline", {}, WAIT);
    fireEvent.click(screen.getByTestId("connected-window-30d"));
    expect(screen.getByTestId("connected-window-30d").getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(requests.some((r) => r.url.includes("window=30d"))).toBe(true));
    await waitFor(() => expect(screen.getByTestId("connected-refresh").getAttribute("aria-busy")).not.toBe("true"));
    const before = requests.filter((r) => r.url.includes("/overview")).length;
    fireEvent.click(screen.getByTestId("connected-refresh"));
    await waitFor(() => expect(requests.filter((r) => r.url.includes("/overview")).length).toBe(before + 1));
  });

  test("status unavailable and analytics forbidden show their messages, with the rest still rendered", async () => {
    overviewBody = overview({
      status: { error: "STATUS_UNAVAILABLE" },
      traffic: { error: "ANALYTICS_FORBIDDEN" },
      timeline: [{ group: "auth", state: "unknown", since: null }],
    });
    renderPage();
    await openApp();
    expect((await screen.findByTestId("connected-status-error", {}, WAIT)).textContent).toContain("status endpoint did not answer");
    expect(screen.getByTestId("connected-traffic-error").textContent).toContain("Account Analytics: Read");
    expect(screen.getByTestId("connected-state-auth").textContent).toBe("Unknown");
  });

  test("add: the token picker lists active vault tokens only; the key is sent once to Studio and the new project opens", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connected-add", {}, WAIT));
    await waitFor(() => expect(screen.getByTestId("connected-input-token").getAttribute("data-value")).toBe("tok_ref_1"), WAIT);
    expect(await optionsOf("connected-input-token")).toEqual(["Main (…abcd)"]);

    fireEvent.change(screen.getByTestId("connected-input-name"), { target: { value: "Shop 2" } });
    fireEvent.change(screen.getByTestId("connected-input-base-url"), { target: { value: "https://shop2.example" } });
    fireEvent.change(screen.getByTestId("connected-input-status-key"), { target: { value: "a-made-up-status-key-123" } });
    fireEvent.change(screen.getByTestId("connected-input-dataset"), { target: { value: "shop2_handlers" } });
    fireEvent.submit(screen.getByTestId("connected-add-form"));

    await screen.findByRole("option", { name: /^Shop 2/ }, WAIT);
    const post = requests.find((r) => r.method === "POST");
    expect(post?.url).toBe("/api/orgs/org_acme/connected-projects");
    expect(post?.body).toEqual({
      name: "Shop 2",
      baseUrl: "https://shop2.example",
      statusKey: "a-made-up-status-key-123",
      tokenRef: "tok_ref_1",
      dataset: "shop2_handlers",
    });
    // The sheet closed with the key in it, and the new app opened.
    await waitFor(() => expect(screen.queryByTestId("connected-input-status-key")).toBeNull());
    await waitFor(() => expect(useStudioStore.getState().view.connectedApp).toBe("cpj_new"));
    expect(screen.getByRole("option", { name: /^Shop 2/ }).getAttribute("aria-selected")).toBe("true");
    expectNotInClient("a-made-up-status-key-123");
    expect(JSON.stringify({ ...localStorage })).not.toContain("a-made-up-status-key-123");
  });

  test("add: a refusal from Studio is shown as an alert", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connected-add", {}, WAIT));
    await waitFor(() => expect(screen.getByTestId("connected-input-token").getAttribute("data-value")).toBe("tok_ref_1"), WAIT);
    fireEvent.change(screen.getByTestId("connected-input-name"), { target: { value: "X" } });
    fireEvent.change(screen.getByTestId("connected-input-base-url"), { target: { value: "https://x.example" } });
    fireEvent.change(screen.getByTestId("connected-input-status-key"), { target: { value: "k" } });
    fireEvent.change(screen.getByTestId("connected-input-dataset"), { target: { value: "taken" } });
    fireEvent.submit(screen.getByTestId("connected-add-form"));
    const alert = await screen.findByTestId("connected-add-error", {}, WAIT);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("dataset must be lower-case letters");
    // A refusal keeps the sheet open, with the key cleared (it was sent once).
    expect((screen.getByTestId("connected-input-status-key") as HTMLInputElement).value).toBe("");
  });

  test("add: missing or malformed fields are named and nothing is sent", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connected-add", {}, WAIT));
    await waitFor(() => expect(screen.getByTestId("connected-input-token").getAttribute("data-value")).toBe("tok_ref_1"), WAIT);
    fireEvent.change(screen.getByTestId("connected-input-dataset"), { target: { value: "Bad-Name" } });
    fireEvent.submit(screen.getByTestId("connected-add-form"));
    expect(await screen.findByText(CONNECTED_COPY.required(CONNECTED_COPY.name), {}, WAIT)).toBeTruthy();
    expect(screen.getByText(CONNECTED_COPY.datasetInvalid)).toBeTruthy();
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  test("with no token, the screen saves a least-privilege analytics token with the plain route: never verify-and-save, no deploy environment", async () => {
    orgTokens = [];
    renderPage();
    fireEvent.click(await screen.findByTestId("connected-add", {}, WAIT));
    expect((await screen.findByTestId("connected-no-tokens", {}, WAIT)).textContent).toContain("Account Analytics: Read");
    expect(screen.queryByTestId("connected-open-cf-modal")).toBeNull();
    fireEvent.change(screen.getByTestId("connected-input-name"), { target: { value: "Shop 3" } });
    fireEvent.click(within(screen.getByTestId("connected-no-tokens")).getByRole("button", { name: CONNECTED_COPY.addToken }));

    fireEvent.change(await screen.findByTestId("connected-token-account-id", {}, WAIT), { target: { value: "c".repeat(32) } });
    fireEvent.change(screen.getByTestId("connected-token-account-name"), { target: { value: "Analytics" } });
    fireEvent.change(screen.getByTestId("connected-token-value"), { target: { value: "made-up-analytics-token-9911" } });
    fireEvent.submit(screen.getByTestId("connected-token-form"));

    // Back on the add sheet with the new token chosen, and what was typed before still there.
    await waitFor(() => expect(screen.getByTestId("connected-input-token").getAttribute("data-value")).toBe("tok_ref_analytics"), WAIT);
    expect((screen.getByTestId("connected-input-name") as HTMLInputElement).value).toBe("Shop 3");
    const tokenPost = requests.find((r) => r.method === "POST" && r.url.endsWith("/cloudflare-tokens"));
    expect(tokenPost?.url).toBe("/api/orgs/org_acme/cloudflare-tokens");
    expect(tokenPost?.body).toMatchObject({ accountId: "c".repeat(32), accountName: "Analytics", token: "made-up-analytics-token-9911" });

    fireEvent.change(screen.getByTestId("connected-input-base-url"), { target: { value: "https://shop3.example" } });
    fireEvent.change(screen.getByTestId("connected-input-status-key"), { target: { value: "a-made-up-status-key-456" } });
    fireEvent.change(screen.getByTestId("connected-input-dataset"), { target: { value: "shop3_handlers" } });
    fireEvent.submit(screen.getByTestId("connected-add-form"));
    await screen.findByRole("option", { name: /^Shop 3/ }, WAIT);
    expect(requests.find((r) => r.method === "POST" && r.url.endsWith("/connected-projects"))?.body.tokenRef).toBe("tok_ref_analytics");

    expect(requests.some((r) => r.url.includes("verify-and-save"))).toBe(false);
    expect(requests.some((r) => r.url.includes("/environments"))).toBe(false);
    expectNotInClient("made-up-analytics-token-9911");
  });

  test("an analytics token typed into its sheet is gone when the sheet closes", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connected-add-token", {}, WAIT));
    fireEvent.change(await screen.findByTestId("connected-token-value", {}, WAIT), { target: { value: "made-up-analytics-token-abandoned" } });
    fireEvent.click(screen.getByRole("button", { name: CONNECTED_COPY.cancel }));
    await waitFor(() => expect(screen.queryByTestId("connected-token-value")).toBeNull());
    fireEvent.click(screen.getByTestId("connected-add-token"));
    expect(((await screen.findByTestId("connected-token-value", {}, WAIT)) as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain("made-up-analytics-token-abandoned");
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  test("replace key: write-only, sends only the new key, shows the new hint, and the project stays", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));

    const keyInput = (await screen.findByTestId("connected-replace-status-key-cpj_shop", {}, WAIT)) as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(keyInput.value).toBe("");
    // It says plainly that the key on file stops being used.
    expect(screen.getByTestId("connected-replace-warning-cpj_shop").textContent).toContain("stops using the key on file at once");
    fireEvent.change(keyInput, { target: { value: "a-made-up-rotated-key-w999" } });
    fireEvent.submit(screen.getByTestId("connected-replace-form-cpj_shop"));

    await waitFor(() => expect(screen.getByTestId("connected-replace-saved-cpj_shop").textContent).toBe("Replaced. Key on file: ••••w999."), WAIT);
    const patch = requests.find((r) => r.method === "PATCH");
    expect(patch?.url).toBe("/api/orgs/org_acme/connected-projects/cpj_shop");
    expect(patch?.body).toEqual({ statusKey: "a-made-up-rotated-key-w999" });
    expect((screen.getByTestId("connected-replace-status-key-cpj_shop") as HTMLInputElement).value).toBe("");
    // The list behind the sheet (hidden from assistive tech while the sheet is open) shows the new hint.
    await waitFor(() => expect(screen.getByRole("option", { name: /^Shop/, hidden: true }).textContent).toContain("key ••••w999"), WAIT);
    expect(requests.some((r) => r.method === "DELETE" || (r.method === "POST" && r.url.endsWith("/connected-projects")))).toBe(false);
    expectNotInClient("a-made-up-rotated-key-w999");
  });

  test("a key typed into the replace sheet is gone when the sheet closes", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    fireEvent.change(await screen.findByTestId("connected-replace-status-key-cpj_shop", {}, WAIT), { target: { value: "a-made-up-abandoned-key" } });
    fireEvent.click(screen.getAllByRole("button", { name: CONNECTED_COPY.close })[0]!);
    await waitFor(() => expect(screen.queryByTestId("connected-replace-status-key-cpj_shop")).toBeNull());
    fireEvent.click(screen.getByTestId("connected-replace-cpj_shop"));
    expect(((await screen.findByTestId("connected-replace-status-key-cpj_shop", {}, WAIT)) as HTMLInputElement).value).toBe("");
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
  });

  test("replace token: lists active vault tokens, analytics-only first and labelled, marks the current one, and sends only the chosen reference", async () => {
    orgTokens = [...orgTokens, { ...tokenRow("tok_ref_2", "Rotated", "active", "ef01"), scopes: ["analytics:read"] }];
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    await screen.findByTestId("connected-replace-token-cpj_shop", {}, WAIT);
    await waitFor(async () => expect(await optionsOf("connected-replace-token-cpj_shop")).toHaveLength(3), WAIT);
    expect(await optionsOf("connected-replace-token-cpj_shop")).toEqual([
      "Keep the current token",
      "Rotated (…ef01) · analytics only",
      "Main (…abcd) (current)",
    ]);
    expect(screen.getByTestId("connected-replace-token-cpj_shop").getAttribute("data-value")).toBe("");
    await pick("connected-replace-token-cpj_shop", "Rotated (…ef01) · analytics only");
    fireEvent.submit(screen.getByTestId("connected-replace-form-cpj_shop"));
    await waitFor(() => expect(requests.some((r) => r.method === "PATCH")).toBe(true), WAIT);
    expect(requests.find((r) => r.method === "PATCH")?.body).toEqual({ tokenRef: "tok_ref_2" });
    await waitFor(() => expect(screen.getByTestId("connected-replace-saved-cpj_shop").textContent).toBe("Replaced. Key on file: ••••9c21."), WAIT);
  });

  test("replace with nothing entered asks for a value and sends nothing; a refusal from Studio is an alert", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    fireEvent.submit(await screen.findByTestId("connected-replace-form-cpj_shop", {}, WAIT));
    expect((await screen.findByTestId("connected-replace-empty-cpj_shop", {}, WAIT)).getAttribute("role")).toBe("alert");
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);

    fireEvent.change(screen.getByTestId("connected-replace-status-key-cpj_shop"), { target: { value: "refused key" } });
    fireEvent.submit(screen.getByTestId("connected-replace-form-cpj_shop"));
    const alert = await screen.findByTestId("connected-replace-error-cpj_shop", {}, WAIT);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("1 to 512 visible ASCII characters");
    expect(screen.queryByTestId("connected-replace-empty-cpj_shop")).toBeNull();
  });

  test("the empty-form alert clears once a key is typed or a token chosen", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    fireEvent.submit(await screen.findByTestId("connected-replace-form-cpj_shop", {}, WAIT));
    await screen.findByTestId("connected-replace-empty-cpj_shop", {}, WAIT);
    fireEvent.change(screen.getByTestId("connected-replace-status-key-cpj_shop"), { target: { value: "x" } });
    expect(screen.queryByTestId("connected-replace-empty-cpj_shop")).toBeNull();

    fireEvent.change(screen.getByTestId("connected-replace-status-key-cpj_shop"), { target: { value: "" } });
    fireEvent.submit(screen.getByTestId("connected-replace-form-cpj_shop"));
    await screen.findByTestId("connected-replace-empty-cpj_shop", {}, WAIT);
    await waitFor(async () => expect(await optionsOf("connected-replace-token-cpj_shop")).toHaveLength(2), WAIT);
    await pick("connected-replace-token-cpj_shop", "Main (…abcd) (current)");
    expect(screen.queryByTestId("connected-replace-empty-cpj_shop")).toBeNull();
  });

  test("a token list that fails to load shows its error in the replace form", async () => {
    tokensFail = true;
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    const alert = await screen.findByTestId("connected-replace-tokens-error-cpj_shop", {}, WAIT);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Cloudflare tokens could not be listed");
  });

  test("both status-key fields ask password managers not to fill or save them", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-replace-cpj_shop", {}, WAIT));
    const replaceKey = await screen.findByTestId("connected-replace-status-key-cpj_shop", {}, WAIT);
    fireEvent.click(screen.getAllByRole("button", { name: CONNECTED_COPY.close })[0]!);
    await waitFor(() => expect(screen.queryByTestId("connected-replace-status-key-cpj_shop")).toBeNull());
    fireEvent.click(screen.getByTestId("connected-add"));
    for (const el of [replaceKey, await screen.findByTestId("connected-input-status-key", {}, WAIT)]) {
      expect(el.getAttribute("autocomplete")).toBe("new-password");
      expect(el.getAttribute("data-1p-ignore")).toBe("true");
      expect(el.getAttribute("data-lpignore")).toBe("true");
    }
  });

  test("a revoked token or an unreadable key points to Replace key or token, not to removing the project", async () => {
    overviewBody = overview({ status: { error: "STATUS_KEY_UNREADABLE" }, traffic: { error: "TOKEN_UNAVAILABLE" } });
    renderPage();
    await openApp();
    expect((await screen.findByTestId("connected-status-error", {}, WAIT)).textContent).toContain("Replace key or token");
    expect(screen.getByTestId("connected-traffic-error").textContent).toContain("Replace key or token");
    expect(screen.getByTestId("connected-traffic-error").textContent).not.toMatch(/remove the project/i);
  });

  test("remove asks for confirmation, then removes", async () => {
    renderPage();
    await openApp();
    fireEvent.click(await screen.findByTestId("connected-remove-cpj_shop", {}, WAIT));
    expect(requests.some((r) => r.method === "DELETE")).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: CONNECTED_COPY.removeConfirm("Shop") }, WAIT));
    await waitFor(() => expect(screen.getByTestId("view-connected").getAttribute("data-state")).toBe("empty"), WAIT);
    expect(requests.some((r) => r.method === "DELETE" && r.url === "/api/orgs/org_acme/connected-projects/cpj_shop")).toBe(true);
    expect(useStudioStore.getState().view.connectedApp).toBe("");
  });

  test("a viewer sees the list but no add form, no remove and no overview", async () => {
    setRole("viewer");
    renderPage();
    await openApp();
    expect(await screen.findByTestId("connected-overview-forbidden", {}, WAIT)).toBeTruthy();
    expect(screen.getByTestId("connected-readonly-reason").textContent).toMatch(/\w/);
    expect(screen.queryByTestId("connected-add")).toBeNull();
    expect(screen.queryByTestId("connected-add-token")).toBeNull();
    expect(screen.queryByTestId("connected-remove-cpj_shop")).toBeNull();
    expect(screen.queryByTestId("connected-replace-cpj_shop")).toBeNull();
    expect(requests.some((r) => r.url.includes("/overview"))).toBe(false);
    expect(requests.some((r) => r.url.includes("/cloudflare-tokens"))).toBe(false);
  });

  test("every control is a native, labelled, keyboard-reachable element", async () => {
    renderPage();
    await openApp();
    for (const testId of ["connected-add", "connected-add-token", "connected-replace-cpj_shop", "connected-remove-cpj_shop", "connected-refresh"]) {
      expect((await screen.findByTestId(testId, {}, WAIT)).tagName).toBe("BUTTON");
    }
    fireEvent.click(screen.getByTestId("connected-add"));
    for (const testId of ["connected-input-name", "connected-input-base-url", "connected-input-status-key", "connected-input-dataset"]) {
      const el = await screen.findByTestId(testId, {}, WAIT);
      expect(el.getAttribute("tabindex")).not.toBe("-1");
      expect(el.id).toBeTruthy();
      expect(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)).toBeTruthy();
    }
    await waitFor(() => expect(within(screen.getByTestId("connected-input-token")).getByRole("combobox").getAttribute("aria-labelledby")).toBeTruthy(), WAIT);
    expect(screen.getByTestId("connected-add-submit").tagName).toBe("BUTTON");
    fireEvent.click(screen.getByRole("button", { name: CONNECTED_COPY.cancel }));
    await waitFor(() => expect(screen.queryByTestId("connected-input-name")).toBeNull());
    fireEvent.click(screen.getByTestId("connected-replace-cpj_shop"));
    const key = await screen.findByTestId("connected-replace-status-key-cpj_shop", {}, WAIT);
    expect(key.getAttribute("tabindex")).not.toBe("-1");
    expect(document.querySelector(`label[for="${CSS.escape(key.id)}"]`)).toBeTruthy();
    expect(within(screen.getByTestId("connected-replace-token-cpj_shop")).getByRole("combobox").getAttribute("aria-labelledby")).toBeTruthy();
    expect(screen.getByTestId("connected-replace-submit-cpj_shop").tagName).toBe("BUTTON");
  });
});
