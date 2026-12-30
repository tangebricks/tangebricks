import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AuthScreen } from "../src/components/AuthScreen.tsx";
import { ConfirmEmail } from "../src/components/confirm-email.tsx";
import { AUTH_COPY, SIGN_UP_COPY } from "../src/copy/auth.ts";
import { useStudioStore } from "../src/store.ts";

// Story 16.7: the sign-up form of a Studio with invitations, an emailed code and a bot check.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
function serve(methods: object, answers: Record<string, () => Response> = {}) {
  calls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers), body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    const answer = Object.entries(answers).find(([path]) => url.includes(path))?.[1];
    if (answer) return answer();
    if (url.includes("/auth/methods")) return json({ social: ["github"], ...methods });
    if (url.includes("/sign-up/email")) return json({ user: { id: "usr_1", name: "Asha", email: "asha@example.com" } });
    if (url.includes("/orgs")) return json({ orgs: [] });
    return json({ ok: true, projects: [] }, 200);
  });
}
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (globalThis as { turnstile?: unknown }).turnstile;
  useStudioStore.setState({ user: null, orgs: [], activeOrgId: null, projects: [] } as never);
});

it("asks for the address first, then for the code with the name and the password", async () => {
  serve({ signUp: "invite-only" });
  render(<AuthScreen />);
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  await waitFor(() => expect(screen.getByTestId("auth-lead").textContent).toBe(SIGN_UP_COPY.inviteLead));
  expect(screen.queryByTestId("auth-password-input")).toBeNull();
  type("auth-email-input", "asha@example.com");
  fireEvent.click(screen.getByTestId("auth-submit-button"));
  await waitFor(() => expect(screen.getByTestId("auth-lead").textContent).toBe(SIGN_UP_COPY.sentInvite("asha@example.com")));
  type("auth-code-input", "12345678");
  type("auth-name-input", "Asha");
  type("auth-password-input", "longenough");
  fireEvent.click(screen.getByTestId("auth-submit-button"));
  await waitFor(() => expect(useStudioStore.getState().user?.id).toBe("usr_1"));
  const signUp = calls.find((call) => call.url.includes("/sign-up/email"))!;
  expect(signUp.headers.get("x-sign-up-code")).toBe("12345678");
  expect(signUp.body.email).toBe("asha@example.com");
});

it("sends the pass of the bot check, and nothing before there is one", async () => {
  let pass: (token: string) => void = () => {};
  (globalThis as { turnstile?: unknown }).turnstile = {
    render: (_: unknown, options: { callback: typeof pass; action: string }) => {
      expect(options.action).toBe("studio-sign-up");
      pass = options.callback;
      return "w1";
    },
    remove: () => {},
  };
  const append = vi
    .spyOn(document.head, "append")
    .mockImplementation((...nodes) => queueMicrotask(() => (nodes[0] as HTMLScriptElement).onload?.(new Event("load"))));
  serve({ botCheck: { siteKey: "site", action: "studio-sign-up" } });
  render(<AuthScreen />);
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  await waitFor(() => expect(append).toHaveBeenCalled());
  type("auth-name-input", "Asha");
  type("auth-email-input", "asha@example.com");
  type("auth-password-input", "longenough");
  fireEvent.click(screen.getByTestId("auth-submit-button"));
  expect(calls.some((call) => call.url.includes("/sign-up/email"))).toBe(false);
  await waitFor(() => {
    pass("token-1");
    fireEvent.click(screen.getByTestId("auth-submit-button"));
    expect(calls.find((call) => call.url.includes("/sign-up/email"))?.headers.get("x-captcha-response")).toBe("token-1");
  });
});

it("tells somebody GitHub sent back that they are on the waiting list", () => {
  serve({});
  render(<AuthScreen onGitHub={async () => {}} providerError="ON_THE_WAITING_LIST" />);
  expect(screen.getByTestId("auth-error").textContent).toBe(SIGN_UP_COPY.waitingTitle + SIGN_UP_COPY.waiting);
});

it("asks for nothing more in a Studio without the settings", async () => {
  serve({});
  render(<AuthScreen />);
  fireEvent.click(screen.getByTestId("auth-tab-signup"));
  await waitFor(() => expect(calls.some((call) => call.url.includes("/auth/methods"))).toBe(true));
  expect(screen.getByTestId("auth-lead").textContent).toBe(AUTH_COPY.lead);
  expect(screen.getByTestId("auth-password-input")).toBeTruthy();
  expect(screen.queryByTestId("bot-check")).toBeNull();
});

it("confirms the address of an older account, and shows what the server said when that fails", async () => {
  let ok = false;
  serve({}, { "/me/email/confirm": () => (ok ? json({ ok: true }) : json({ error: { code: "SIGN_UP_CODE_WRONG", message: "That code is wrong." } }, 403)) });
  useStudioStore.setState({ user: { id: "usr_1", name: "Asha", email: "asha@example.com", confirmEmail: true } } as never);
  render(<ConfirmEmail />);
  fireEvent.click(screen.getByRole("button", { name: SIGN_UP_COPY.sendCode }));
  fireEvent.change(await screen.findByLabelText(SIGN_UP_COPY.code), { target: { value: "12345678" } });
  const confirm = () => fireEvent.click(screen.getByRole("button", { name: SIGN_UP_COPY.confirmSubmit }));
  confirm();
  expect((await screen.findByRole("alert")).textContent).toContain("That code is wrong.");
  ok = true;
  confirm();
  await waitFor(() => expect(useStudioStore.getState().user?.confirmEmail).toBe(false));
});

it("opens Studio when there is nothing to confirm any more", async () => {
  serve({}, { "/me/email/start": () => json({ ok: true, needed: false }) });
  useStudioStore.setState({ user: { id: "usr_1", name: "Asha", email: "asha@example.com", confirmEmail: true } } as never);
  render(<ConfirmEmail />);
  fireEvent.click(screen.getByRole("button", { name: SIGN_UP_COPY.sendCode }));
  await waitFor(() => expect(useStudioStore.getState().user?.confirmEmail).toBe(false));
});
