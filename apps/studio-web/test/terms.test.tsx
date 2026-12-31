import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AuthScreen } from "../src/components/AuthScreen.tsx";
import { AcceptTerms } from "../src/components/terms.tsx";
import { TERMS_COPY } from "../src/copy/terms.ts";
import { useStudioStore } from "../src/store.ts";

// Story 16.9: the terms on the sign-up form, and the page that asks somebody who has an account.

const TERMS = { url: "https://example.com/terms", version: "2027-01", leastAge: 16, privacyUrl: "https://example.com/privacy" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ url: string; headers: Headers; body: string }> = [];
let methods: object = {};
let refusal: Response | null = null;
function serve(first: object) {
  calls = [];
  methods = first;
  refusal = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    if (url.includes("/auth/methods")) return json({ social: ["github"], ...methods });
    if (refusal) return refusal.clone();
    if (url.includes("/sign-up/email")) return json({ user: { id: "usr_1", name: "Asha", email: "asha@example.com" } });
    return json({ ok: true, projects: [], orgs: [] });
  });
}
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const submit = () => fireEvent.click(screen.getByTestId("auth-submit-button"));
const signUps = () => calls.filter((call) => call.url.includes("/sign-up/email"));
const isTicked = () => screen.getByTestId("terms-box").getAttribute("aria-checked");
const fill = () => {
  type("auth-name-input", "Asha");
  type("auth-email-input", "asha@example.com");
  type("auth-password-input", "longenough");
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStudioStore.setState({ user: null, orgs: [], activeOrgId: null, projects: [] } as never);
});

it("links both texts and asks in one box that is not ticked beforehand", async () => {
  serve({ terms: TERMS, privacyUrl: TERMS.privacyUrl });
  render(<AuthScreen onGitHub={async () => {}} />);
  const links = await screen.findByTestId("terms-links");
  expect([...links.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([TERMS.url, TERMS.privacyUrl]);
  expect(screen.queryByTestId("terms-box")).toBeNull();
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  expect(isTicked()).toBe("false");
  expect(screen.getByText("I am at least 16 and I accept the terms")).toBeTruthy();
  fill();
  submit();
  expect((await screen.findByTestId("auth-error")).textContent).toContain(TERMS_COPY.tick);
  expect(signUps()).toEqual([]);
  fireEvent.click(screen.getByTestId("terms-box"));
  submit();
  await waitFor(() => expect(useStudioStore.getState().user?.id).toBe("usr_1"));
  expect(signUps()[0]!.headers.get("x-terms-accepted")).toBe("2027-01");
});

it("shows the box again, not ticked, when the terms changed while the page was open", async () => {
  serve({ terms: TERMS });
  render(<AuthScreen />);
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  fireEvent.click(await screen.findByTestId("terms-box"));
  fill();
  expect(isTicked()).toBe("true");
  methods = { terms: { ...TERMS, version: "2027-02" } };
  refusal = json({ code: "TERMS_NOT_ACCEPTED", message: "Accept the terms first." }, 403);
  submit();
  await waitFor(() => expect(isTicked()).toBe("false"));
  expect(screen.getByTestId("auth-error").textContent).toContain("Accept the terms first.");
});

it("shows only the privacy policy, and no box, in a Studio without terms; and nothing without either", async () => {
  serve({ privacyUrl: TERMS.privacyUrl });
  render(<AuthScreen />);
  expect((await screen.findByTestId("terms-links")).querySelectorAll("a")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  expect(screen.queryByTestId("terms-box")).toBeNull();
  cleanup();
  serve({});
  render(<AuthScreen />);
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(screen.queryByTestId("terms-links")).toBeNull();
});

const ask = () => {
  serve({});
  useStudioStore.setState({ user: { id: "usr_1", name: "Asha", email: "asha@example.com", acceptTerms: TERMS } } as never);
  render(<AcceptTerms />);
};
const button = (name: string) => screen.getByRole("button", { name });

it("accepts the version it shows, and only when the box is ticked", async () => {
  ask();
  fireEvent.click(button(TERMS_COPY.submit));
  expect((await screen.findByRole("alert")).textContent).toContain(TERMS_COPY.tick);
  expect(calls).toEqual([]);
  fireEvent.click(screen.getByTestId("terms-box"));
  fireEvent.click(button(TERMS_COPY.submit));
  await waitFor(() => expect(useStudioStore.getState().user?.acceptTerms).toBeUndefined());
  expect(calls[0]).toMatchObject({ url: expect.stringContaining("/api/me/terms"), body: JSON.stringify({ version: "2027-01" }) });
});

it("leaves somebody signed out who signed out while the answer was under way", async () => {
  ask();
  expect(document.activeElement?.textContent).toBe(TERMS_COPY.heading);
  let answer: (response: Response) => void = () => {};
  vi.mocked(globalThis.fetch).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  fireEvent.click(screen.getByTestId("terms-box"));
  fireEvent.click(button(TERMS_COPY.submit));
  useStudioStore.setState({ user: null } as never);
  answer(json({ ok: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(useStudioStore.getState().user).toBeNull();
});

it("says why it did not work, and lets the person go on without accepting", async () => {
  ask();
  refusal = json({ error: { code: "TERMS_CHANGED", message: "The terms have changed meanwhile." } }, 409);
  fireEvent.click(screen.getByTestId("terms-box"));
  fireEvent.click(button(TERMS_COPY.submit));
  expect((await screen.findByRole("alert")).textContent).toContain("The terms have changed meanwhile.");
  expect(useStudioStore.getState().user?.acceptTerms).toBeTruthy();
  fireEvent.click(button(TERMS_COPY.look));
  await waitFor(() => expect(screen.queryByTestId("accept-terms")).toBeNull());
  expect(useStudioStore.getState().user?.id).toBe("usr_1");
});
