import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast as toasts } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudflareReturnText } from "../src/copy/cloudflare-sign-in.ts";
import { errorCopy } from "../src/copy/errors.ts";
import { useCloudflareConnect } from "../src/data/cloudflare-sign-in.ts";
import { environmentsKey } from "../src/data/environments.ts";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { DriftCheck } from "../src/pages/deploys/drift-check.tsx";
import { addTokenOptions, replaceTokenOptions } from "../src/pages/connected/connected-face.ts";
import { Route as IndexRoute } from "../src/routes/index.tsx";
import { CloudflareConnectHost } from "../src/shell/cloudflare-connect.tsx";
import { useStudioStore } from "../src/store.ts";
import { Toaster } from "../src/ui/toast.tsx";
import { PRESET_BLUEPRINTS } from "../src/types.ts";

// Story 16.6: the page's side of connecting Cloudflare by signing in. Every id is fake; the whole path in a browser is
// e2e/connect-cloudflare-sign-in.spec.ts, and the server's side apps/studio-api/test/cloudflare-sign-in.test.ts.

const ID = (n: number) => n.toString(16).padStart(32, "0");
const REF = "tok_sign_in_1";
const CONNECTIONS = "/p/acme-billing/connections";
const RETURNED = `/?nav=connections&wizard=connect-cloudflare&signIn=${REF}`;
const LABELS = ["Account Settings: Read", "Workers Scripts: Edit", "D1: Edit", "Queues: Edit"];
const accounts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: ID(i + 1), name: `Account ${i + 1}` }));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (code: string, status: number, more: object = {}) => json({ error: { code, message: `server: ${code}`, ...more } }, status);
const signedIn = (over: object = {}) => ({
  tokenRef: "tok_old",
  orgId: "org_acme",
  accountId: ID(1),
  accountName: "Account 1",
  tokenLast4: "",
  signedIn: true,
  scopes: LABELS,
  status: "active",
  createdAt: "2026-12-30T00:00:00.000Z",
  ...over,
});

interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
let sent: Sent[] = [];
let answers: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>> = {};
const ended = () => sent.filter((s) => s.method === "DELETE");

function serve(over: typeof answers = {}) {
  sent = [];
  answers = {
    "GET /api/orgs/org_acme/cloudflare-tokens": () => json({ tokens: [], signIn: true }),
    "GET /api/projects/acme-billing/environments": () => json({ project: "acme-billing", orgId: "org_acme", activeToken: null, environments: [] }),
    [`GET /api/cloudflare/sign-in/${REF}`]: () =>
      json({ tokenRef: REF, orgId: "org_acme", accounts: accounts(2), projectId: "acme-billing", replaceTokenRef: null }),
    [`POST /api/cloudflare/sign-in/${REF}/account`]: (body) => json({ ok: true, accountName: `Account ${Number.parseInt(String(body.accountId), 16)}` }, 201),
    [`DELETE /api/orgs/org_acme/cloudflare-tokens/${REF}`]: () => json({ ok: true, revokedAtCloudflare: true }),
    "POST /api/orgs/org_acme/cloudflare-sign-in/start": () => json({ authorizeUrl: "https://dash.cloudflare.com/oauth2/auth?state=s" }),
    ...over,
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://studio.local");
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    sent.push({ method, path: url.pathname + url.search, body });
    const answer = answers[`${method} ${url.pathname}`];
    return answer ? answer(body) : json({ secrets: [] });
  });
}

function person(role: "owner" | "viewer" = "owner", id = "usr_owner") {
  useStudioStore.getState().resetStore({
    user: { id, email: `${id}@example.com`, name: "Owner" },
    orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role }],
    projects: [{ project: "acme-billing", orgId: "org_acme" }] as never,
    activeOrgId: "org_acme",
    activeProjectId: "acme-billing",
    projectState: PRESET_BLUEPRINTS["b2b-workspace-app"]!,
  });
}

let client: QueryClient;
let drift: Record<string, unknown> = {};

/** The page as the browser loads it at an address; a second call is a reload: only sessionStorage is left of the first. */
function load(address: string) {
  cleanup();
  useCloudflareConnect.setState({ view: null, accessLeft: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
        <CloudflareConnectHost />
        <Toaster />
      </QueryClientProvider>
    ),
  });
  const at = (path: string, component: () => React.ReactNode) => createRoute({ getParentRoute: () => root, path, component });
  const index = IndexRoute.update({ id: "/", path: "/", getParentRoute: () => root } as never);
  const router = createRouter({
    parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)), // as router.tsx: every value is text
    routeTree: root.addChildren([
      index as never,
      at("/p/$project/connections", () => <ConnectionsPage />),
      at("/p/$project/deploys", () => (
        <main>
          <h1>Deploys</h1>
          <DriftCheck env="preview" record={drift as never} />
        </main>
      )),
      at("/p/$project/data", () => (
        <main>
          <h1>Data</h1>
        </main>
      )),
    ]),
    history: createMemoryHistory({ initialEntries: [address] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

const choice = () => screen.findByTestId("choose-cloudflare-account-sheet");
const inState = (state: string) => waitFor(() => expect(screen.getByTestId("choose-cloudflare-account-sheet").dataset.state).toBe(state));
const journey = () => JSON.parse(sessionStorage.getItem("studio:cloudflareSignIn") ?? "null") as Record<string, unknown> | null;
/** Starts a sign-in on a page, as far as leaving for Cloudflare. */
async function startFrom(address: string) {
  const router = load(address);
  const left = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
  fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
  await waitFor(() => expect(left).toHaveBeenCalledWith({ href: "https://dash.cloudflare.com/oauth2/auth?state=s" }));
}

beforeEach(() => {
  person();
  serve();
  drift = {};
});
afterEach(() => {
  toasts.dismiss();
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("the first sheet", () => {
  it("opens with the token, and no word of signing in, when this Studio has no Cloudflare sign-in", async () => {
    serve({ "GET /api/orgs/org_acme/cloudflare-tokens": () => json({ tokens: [] }) });
    load(CONNECTIONS);
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    expect(await screen.findByTestId("cf-token-input")).toBeTruthy();
    expect(screen.queryByTestId("cf-sign-in-button")).toBeNull();
    expect(screen.queryByTestId("cf-use-sign-in-button")).toBeNull();
  });

  it("offers the token when Studio cannot say whether it has a sign-in", async () => {
    serve({ "GET /api/orgs/org_acme/cloudflare-tokens": () => refusal("INTERNAL_ERROR", 500) });
    load(CONNECTIONS);
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    expect(await screen.findByTestId("cf-token-input")).toBeTruthy();
  });

  it("opens with the sign-in, lists the rights, and the token is one button away; focus goes to the way back", async () => {
    load(CONNECTIONS);
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    const way = await screen.findByTestId("cf-sign-in-way");
    for (const label of LABELS) expect(way.textContent).toContain(label);
    fireEvent.click(screen.getByTestId("cf-use-token-button"));
    expect(screen.getByTestId("cf-token-input")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId("cf-use-sign-in-button"));
    fireEvent.click(screen.getByTestId("cf-use-sign-in-button"));
    expect(screen.queryByTestId("cf-token-input")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("cf-use-token-button"));
  });

  it("remembers the page and leaves for Cloudflare; turned off meanwhile, it says so and shows the token", async () => {
    await startFrom(CONNECTIONS);
    expect(journey()).toMatchObject({ returnTo: CONNECTIONS, projectId: "acme-billing", userId: "usr_owner" });
    answers["POST /api/orgs/org_acme/cloudflare-sign-in/start"] = () => refusal("CLOUDFLARE_SIGN_IN_NOT_SET_UP", 404);
    load(CONNECTIONS);
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
    expect((await screen.findByTestId("cf-verification-error")).textContent).toContain("This Studio has no Cloudflare sign-in.");
    expect(screen.getByTestId("cf-token-input")).toBeTruthy();
  });

  it("never leaves for an address that is not https", async () => {
    serve({ "POST /api/orgs/org_acme/cloudflare-sign-in/start": () => json({ authorizeUrl: "javascript:alert(1)" }) });
    const router = load(CONNECTIONS);
    const left = vi.spyOn(router, "navigate");
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
    expect(await screen.findByTestId("cf-verification-error")).toBeTruthy();
    expect(left).not.toHaveBeenCalled();
    expect(journey()).toBeNull();
  });
});

describe("what the server can say", () => {
  const source = readFileSync("apps/studio-api/src/routes/cloudflare-sign-in.ts", "utf8");
  const helpers = ["org-token-custody", "project-org"].map((name) => readFileSync(`apps/studio-api/src/${name}.ts`, "utf8")).join("\n");
  const codesIn = (text: string) => [...new Set([...text.matchAll(/"([A-Z]+(?:_[A-Z]+)+)"/g)].map((m) => m[1]!))].filter((code) => code !== "STUDIO_DB");

  it("has a sentence for every code of the sign-in's routes and of the checks they share", () => {
    const codes = [...codesIn(source), ...codesIn(helpers), "UNAUTHORIZED", "ACCOUNT_SUSPENDED", "CLOUDFLARE_NOT_TOLD", "CLOUDFLARE_UNREACHABLE"];
    expect(codes.length).toBeGreaterThan(12);
    expect(codes.filter((code) => !errorCopy(code).known)).toEqual([]);
  });

  it("says the code's own sentence for every code the return can carry", () => {
    // failed("X"), giveUp("X"), refuse("X"), the token exchange's `why`, and what the shared checks refuse with.
    const direct = [...source.matchAll(/(?:failed|giveUp|refuse)\(([^;]*?)\);/g)].flatMap((m) => codesIn(m[1]!));
    const why = codesIn(/const why = ([^;]*);/.exec(source)![1]!);
    const shared = codesIn(helpers).filter((code) => code !== "INSUFFICIENT_SCOPE"); // that one is for an API key, never for a session
    const codes = [...new Set([...direct, ...why, ...shared, "HUMAN_CONSENT_REQUIRED", "UNAUTHORIZED", "ACCOUNT_SUSPENDED"])];
    expect(codes).toEqual(
      expect.arrayContaining(["CLOUDFLARE_SIGN_IN_USED", "CLOUDFLARE_SIGN_IN_CANCELLED", "CLOUDFLARE_SIGN_IN_NO_ACCOUNT", "FORBIDDEN_ROLE"]),
    );
    const general = cloudflareReturnText(null);
    expect(codes.filter((code) => cloudflareReturnText(code) === general)).toEqual([]);
  });

  it.each(["Your+account+is+locked.+Call+555-0100", "TOKEN_REVOKED", "constructor", "%3Cb%3Ehello%3C%2Fb%3E", ""])(
    "shows the general sentence and never the text of the address: %s",
    async (text) => {
      const router = load(`/?nav=connections&wizard=connect-cloudflare&signInError=${text}`);
      const error = await screen.findByTestId("cf-verification-error");
      expect(error.textContent).toContain("The Cloudflare sign-in did not finish");
      const shown = decodeURIComponent(text.replaceAll("+", " "));
      if (shown) expect(document.body.innerHTML).not.toContain(shown);
      expect(router.state.location.href).toBe(CONNECTIONS);
    },
  );

  it("a reference that is not one is never asked for", async () => {
    load("/?nav=connections&wizard=connect-cloudflare&signIn=..%2F..%2Fadmin");
    expect(await screen.findByTestId("cf-verification-error")).toBeTruthy();
    expect(sent.some((s) => s.path.includes("admin") || s.path.includes("/api/cloudflare/sign-in/"))).toBe(false);
  });

  it("with access left it also says how to end it at Cloudflare", async () => {
    load("/?nav=connections&wizard=connect-cloudflare&signInError=CLOUDFLARE_SIGN_IN_FAILED&accessLeft=1");
    expect((await screen.findByTestId("cf-access-left")).textContent).toContain("Remove Studio at Cloudflare");
  });
});

describe("back from Cloudflare", () => {
  it("shows the choice over the page the sign-in began on, without the answer in the address", async () => {
    await startFrom(CONNECTIONS);
    sessionStorage.setItem("studio:cloudflareSignIn", JSON.stringify({ ...journey(), returnTo: "/p/acme-billing/data" }));
    const router = load(RETURNED);
    await choice();
    await inState("ready");
    expect(router.state.location.href).toBe("/p/acme-billing/data");
    expect(router.history.length).toBe(1);
  });

  it("goes to no address of another site, whatever this tab remembers", async () => {
    await startFrom(CONNECTIONS);
    sessionStorage.setItem("studio:cloudflareSignIn", JSON.stringify({ ...journey(), returnTo: "//evil.example/x" }));
    const router = load(RETURNED);
    await choice();
    await waitFor(() => expect(router.state.location.href).toBe(CONNECTIONS));
  });

  it("a reload brings the choice back and ends nothing; another person in the tab does not get it", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    load(CONNECTIONS);
    await inState("ready");
    expect(ended()).toEqual([]);
    person("owner", "usr_other");
    load(CONNECTIONS);
    await screen.findByTestId("cloudflare-account");
    expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull();
  });

  it("Stop ends the sign-in once and gives focus to the page", async () => {
    sessionStorage.setItem(
      "studio:cloudflareSignIn",
      JSON.stringify({ projectId: "acme-billing", orgId: "org_acme", replacing: null, userId: "usr_owner", returnTo: "/p/acme-billing/data", at: Date.now() }),
    );
    load(RETURNED);
    await choice();
    await inState("ready");
    fireEvent.click(screen.getByTestId("cf-stop-button"));
    await waitFor(() => expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull());
    expect(ended().map((s) => s.path)).toEqual([`/api/orgs/org_acme/cloudflare-tokens/${REF}?pending=only`]);
    expect(journey()).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Data"));
  });

  it.each([
    ["Cloudflare did not confirm it", () => json({ ok: true, revokedAtCloudflare: false }), true],
    ["no answer came", () => Promise.reject(new TypeError("Failed to fetch")), true],
    ["it was connected meanwhile", () => json({ ok: true, kept: true }), false],
    ["it had ended before", () => refusal("TOKEN_NOT_FOUND", 404), false],
  ])("Stop, and %s: says whether access may be left at Cloudflare", async (_name, answer, said) => {
    load(RETURNED);
    await choice();
    await inState("ready");
    answers[`DELETE /api/orgs/org_acme/cloudflare-tokens/${REF}`] = answer;
    fireEvent.click(screen.getByTestId("cf-stop-button"));
    await waitFor(() => expect(ended()).toHaveLength(1));
    if (said) expect((await screen.findByTestId("cf-access-left-toast")).textContent).toContain("Studio may still have access at Cloudflare");
    else {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(screen.queryByTestId("cf-access-left-toast")).toBeNull();
    }
  });

  it("Sign in again after an end that is not certain: the sheet itself says it, where a toast could not be reached", async () => {
    answers[`POST /api/cloudflare/sign-in/${REF}/account`] = () => refusal("MISSING_REQUIRED_PERMISSIONS", 422, { permissions: [] });
    answers[`DELETE /api/orgs/org_acme/cloudflare-tokens/${REF}`] = () => json({ ok: true, revokedAtCloudflare: false });
    load(RETURNED);
    await choice();
    await inState("ready");
    fireEvent.click(screen.getByRole("radio", { name: "Account 1" }));
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("failed");
    fireEvent.click(screen.getByTestId("cf-sign-in-again-button"));
    expect(await screen.findByTestId("cf-access-left")).toBeTruthy();
    expect(screen.queryByTestId("cf-access-left-toast")).toBeNull();
  });

  it("a drift check's finding goes when the environment has another connection", async () => {
    const at = (tokenRef: string) => ({
      envName: "preview",
      target: { type: "byoc", tokenRef },
      deployedRev: 3,
      status: "ready",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    vi.mocked(globalThis.fetch).mockImplementation(async () => refusal("CLOUDFLARE_ACCESS_ENDED", 403));
    const page = (tokenRef: string) => (
      <QueryClientProvider client={client}>
        <DriftCheck env="preview" record={at(tokenRef) as never} />
      </QueryClientProvider>
    );
    client = new QueryClient();
    const shown = render(page("tok_old"));
    fireEvent.click(screen.getByRole("button", { name: /check/i }));
    expect(await screen.findByTestId("env-connect-again-preview")).toBeTruthy();
    shown.rerender(page("tok_new"));
    await waitFor(() => expect(screen.queryByTestId("env-connect-again-preview")).toBeNull());
  });

  it("the next person who signs in without a reload does not get the sheet", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    act(() => person("owner", "usr_other"));
    await waitFor(() => expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a page back from the browser's cache that starts again ends the sign-in it did not know of", async () => {
    load(CONNECTIONS);
    fireEvent.click((await screen.findAllByRole("button", { name: "Connect Cloudflare" }))[0]!);
    await screen.findByTestId("cf-sign-in-button");
    const left = { projectId: "acme-billing", orgId: "org_acme", replacing: null, userId: "usr_owner", returnTo: CONNECTIONS, at: Date.now(), tokenRef: REF };
    sessionStorage.setItem("studio:cloudflareSignIn", JSON.stringify(left));
    fireEvent.click(screen.getByTestId("cf-sign-in-button"));
    await waitFor(() => expect(ended()).toHaveLength(1));
    expect(journey()!.tokenRef).toBeUndefined();
  });

  it("signing in again replaces what the sign-in was for, also when this tab remembers nothing", async () => {
    answers[`GET /api/cloudflare/sign-in/${REF}`] = () =>
      json({ tokenRef: REF, orgId: "org_acme", accounts: accounts(1), projectId: "acme-billing", replaceTokenRef: "tok_old" });
    answers[`POST /api/cloudflare/sign-in/${REF}/account`] = () => refusal("CLOUDFLARE_SIGN_IN_NOT_FOUND", 404);
    load(RETURNED);
    await choice();
    await inState("ready");
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("ended");
    fireEvent.click(screen.getByTestId("cf-sign-in-again-button"));
    fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
    await waitFor(() => expect(sent.find((s) => s.path.endsWith("/start"))?.body).toEqual({ projectId: "acme-billing", replaceTokenRef: "tok_old" }));
  });

  it("going to another page ends it once", async () => {
    const router = load(RETURNED);
    await choice();
    await inState("ready");
    await router.navigate({ href: "/p/acme-billing/data" });
    await waitFor(() => expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull());
    expect(ended()).toHaveLength(1);
  });

  it("a second return that failed ends the sign-in the tab had not finished", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    load("/?nav=connections&wizard=connect-cloudflare&signInError=CLOUDFLARE_SIGN_IN_USED");
    expect((await screen.findByTestId("cf-verification-error")).textContent).toContain("already used");
    expect(ended()).toHaveLength(1);
    expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull();
  });
});

describe("the choice", () => {
  const offer = (n: number) =>
    serve({
      [`GET /api/cloudflare/sign-in/${REF}`]: () =>
        json({ tokenRef: REF, orgId: "org_acme", accounts: accounts(n), projectId: "acme-billing", replaceTokenRef: null }),
    });
  const account = `POST /api/cloudflare/sign-in/${REF}/account`;
  const posts = () => sent.filter((s) => s.method === "POST" && s.path.endsWith("/account"));

  it("one account is chosen already, and connecting it is still the person's own step", async () => {
    offer(1);
    load(RETURNED);
    await choice();
    await inState("ready");
    expect(screen.getByRole("radio", { name: "Account 1" }).getAttribute("aria-checked")).toBe("true");
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("connected");
    expect(posts()[0]!.body).toEqual({ accountId: ID(1) });
  });

  it("of two, none is chosen: the button says to choose first and sends nothing", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    expect(await screen.findByText("Choose an account first.")).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it("200 accounts can be searched by name and id, the chosen one stays in view, and it says that there may be more", async () => {
    offer(200);
    load(RETURNED);
    await choice();
    await inState("ready");
    expect(screen.getByText(/lists the first 200 accounts/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Account 7" }));
    fireEvent.change(screen.getByTestId("cf-account-search"), { target: { value: "account 150" } });
    expect(screen.getAllByRole("radio").map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("connected");
    expect(posts()[0]!.body).toEqual({ accountId: ID(7) });
  });

  it("missing rights are listed; another choice clears them, and signing in again ends this sign-in", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    answers[account] = () =>
      refusal("MISSING_REQUIRED_PERMISSIONS", 422, {
        permissions: [
          { id: "account_settings_read", label: LABELS[0], required: true, granted: true },
          { id: "workers_scripts_edit", label: LABELS[1], required: true, granted: false },
        ],
      });
    fireEvent.click(screen.getByRole("radio", { name: "Account 2" }));
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("failed");
    expect(screen.getByTestId("cf-choose-error").textContent).toContain("Studio can't deploy to Account 2");
    expect(screen.getByTestId("cf-right-workers_scripts_edit").textContent).toContain("Missing");
    fireEvent.click(screen.getByRole("radio", { name: "Account 1" }));
    expect(screen.queryByTestId("cf-choose-error")).toBeNull();
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("failed");
    fireEvent.click(screen.getByTestId("cf-sign-in-again-button"));
    expect(await screen.findByTestId("cf-sign-in-button")).toBeTruthy();
    expect(ended()).toHaveLength(1);
  });

  it.each([
    ["CLOUDFLARE_ACCOUNT_BEING_CHECKED", 409, "already checking an account"],
    ["CLOUDFLARE_UNREACHABLE", 503, "Cloudflare didn't answer."],
    ["FORBIDDEN_ROLE", 403, "role"],
  ])("%s keeps the choice and says why", async (code, status, words) => {
    load(RETURNED);
    await choice();
    await inState("ready");
    answers[account] = () => refusal(code, status);
    fireEvent.click(screen.getByRole("radio", { name: "Account 1" }));
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("failed");
    expect(screen.getByTestId("cf-choose-error").textContent).toContain(words);
    expect(screen.getAllByRole("radio")).toHaveLength(2);
  });

  it("a lost answer may have connected; trying again finds that the sign-in is over, with a way on", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    answers[account] = () => Promise.reject(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByRole("radio", { name: "Account 1" }));
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("failed");
    expect(screen.getByTestId("cf-choose-error").textContent).toContain("may be connected already");
    answers[account] = () => refusal("CLOUDFLARE_SIGN_IN_NOT_FOUND", 404);
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("ended");
    expect(screen.getByTestId("cf-sign-in-again-button")).toBeTruthy();
  });

  it("once connected, a reload does not ask for the sign-in again, and closing ends nothing", async () => {
    load(RETURNED);
    await choice();
    await inState("ready");
    fireEvent.click(screen.getByRole("radio", { name: "Account 1" }));
    fireEvent.click(screen.getByTestId("cf-connect-account-button"));
    await inState("connected");
    expect(journey()).toBeNull();
    fireEvent.click(screen.getByTestId("cf-done-button"));
    expect(ended()).toEqual([]);
    load(CONNECTIONS);
    await screen.findByTestId("cloudflare-account");
    expect(screen.queryByTestId("choose-cloudflare-account-sheet")).toBeNull();
  });

  it("a person who may not connect sees why, and can only stop", async () => {
    person("viewer");
    load(RETURNED);
    await choice();
    await inState("ready");
    const button = screen.getByTestId("cf-connect-account-button");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-describedby")!.split(" ")[0]!)!.textContent).toMatch(/owner|admin/i);
    fireEvent.click(button);
    expect(posts()).toEqual([]);
  });
});

describe("an account connected by signing in", () => {
  const connected = (more: typeof answers = {}) =>
    serve({
      "GET /api/orgs/org_acme/cloudflare-tokens": () => json({ tokens: [signedIn()], signIn: true }),
      "GET /api/projects/acme-billing/environments": () =>
        json({ project: "acme-billing", orgId: "org_acme", activeToken: signedIn(), environments: [environment({})] }),
      ...more,
    });
  const environment = (over: object) => ({
    envName: "preview",
    accountName: "Account 1",
    target: { type: "byoc", tokenRef: "tok_old" },
    deployedRev: 3,
    status: "ready",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...over,
  });

  it("is named by the way it is connected, and a pasted token by its last characters, never by nothing", () => {
    const tokens = [signedIn(), signedIn({ tokenRef: "tok_pasted", accountName: "Account 2", signedIn: undefined, tokenLast4: "7788" })] as never;
    for (const options of [addTokenOptions(tokens), replaceTokenOptions(tokens, null as never)]) {
      const labels = options.map((o) => o.label).join("|");
      expect(labels).toContain("Account 1 (signed in)");
      expect(labels).toContain("Account 2 (…7788)");
      expect(labels).not.toContain("(…)");
    }
  });

  it("the account card says it was signed in, and Connect again replaces it", async () => {
    connected();
    const router = load(CONNECTIONS);
    expect((await screen.findByTestId("cloudflare-connected-token-hint")).textContent).toBe("Signing in at Cloudflare");
    fireEvent.click(screen.getByTestId("cloudflare-replace-token-button"));
    vi.spyOn(router, "navigate").mockResolvedValue(undefined);
    fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
    await waitFor(() => expect(sent.find((s) => s.path.endsWith("/start"))?.body).toEqual({ projectId: "acme-billing", replaceTokenRef: "tok_old" }));
  });

  it.each([
    [true, false],
    [false, true],
    [undefined, true],
  ])("a disconnect with revokedAtCloudflare %s: the page says that access may be left: %s", async (revokedAtCloudflare, said) => {
    let gone = false;
    connected({
      "GET /api/projects/acme-billing/environments": () =>
        json({ project: "acme-billing", orgId: "org_acme", activeToken: gone ? null : signedIn(), environments: [] }),
      "DELETE /api/orgs/org_acme/cloudflare-tokens/tok_old": () => {
        gone = true;
        return json({ ok: true, ...(revokedAtCloudflare === undefined ? {} : { revokedAtCloudflare }) });
      },
    });
    load(CONNECTIONS);
    fireEvent.click(await screen.findByTestId("cloudflare-disconnect-button"));
    const buttons = await screen.findAllByRole("button", { name: "Disconnect" });
    fireEvent.click(buttons.at(-1)!);
    await waitFor(() => expect(screen.getByTestId("cloudflare-account").dataset.state).toBe("not-connected"));
    expect(Boolean(screen.queryByTestId("cf-access-left"))).toBe(said);
  });

  it("a drift check that could not read the account is not in sync, and Connect again replaces and comes back here", async () => {
    drift = environment({
      driftReport: { inSync: true, blueprintDrift: null, outOfBandDrift: [], checkedAt: "2026-12-30T00:00:00.000Z" },
      drift: { status: "unknown", code: "CLOUDFLARE_ACCESS_ENDED", error: "x" },
    });
    connected();
    const router = load("/p/acme-billing/deploys");
    client.setQueryData(environmentsKey("acme-billing"), { activeToken: null, environments: [drift] });
    expect((await screen.findByTestId("env-drift-status-preview")).textContent).toBe("Not checked yet");
    fireEvent.click(screen.getByTestId("env-connect-again-preview"));
    vi.spyOn(router, "navigate").mockResolvedValue(undefined);
    fireEvent.click(await screen.findByTestId("cf-sign-in-button"));
    await waitFor(() => expect(journey()).toMatchObject({ returnTo: "/p/acme-billing/deploys", projectId: "acme-billing" }));
    expect(sent.find((s) => s.path.endsWith("/start"))?.body).toEqual({ projectId: "acme-billing", replaceTokenRef: "tok_old" });
  });

  it("an access that Cloudflare only did not renew now is no reason to connect again", async () => {
    drift = environment({ drift: { status: "unknown", code: "CLOUDFLARE_SIGN_IN_UNAVAILABLE", error: "x" } });
    connected();
    load("/p/acme-billing/deploys");
    await screen.findByTestId("env-drift-status-preview");
    expect(screen.queryByTestId("env-connect-again-preview")).toBeNull();
    expect(screen.getByTestId("env-drift-unread-preview").textContent).toContain("couldn't read the Cloudflare account");
  });
});
