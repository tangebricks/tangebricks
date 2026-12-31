import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AuthScreen } from "../src/components/AuthScreen.tsx";
import { PASSWORD_COPY } from "../src/copy/password.ts";

// Story 16.9: the form for a forgotten password on the sign-in page.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ url: string; body: unknown }> = [];
function serve(methods: object, answers: Record<string, () => Response> = {}) {
  calls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const answer = Object.entries(answers).find(([path]) => url.includes(path))?.[1];
    return answer ? answer() : url.includes("/auth/methods") ? json({ social: [], ...methods }) : json({ ok: true });
  });
}
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const lead = () => screen.getByTestId("auth-lead").textContent;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("asks for the address, then for the code with the new password, and goes back to the sign-in", async () => {
  let wrong = true;
  serve(
    { passwordReset: true },
    {
      "/password/forgot": () => json({ ok: true, request: "r1" }, 202),
      "/password/reset": () => (wrong ? json({ error: { code: "SIGN_UP_CODE_WRONG", message: "That code is wrong." } }, 403) : json({ ok: true })),
    },
  );
  render(<AuthScreen />);
  await waitFor(() => expect(calls).toHaveLength(1));
  type("auth-email-input", "asha@example.com");
  click("auth-forgot");
  await waitFor(() => expect(lead()).toBe(PASSWORD_COPY.forgot.lead));
  expect((screen.getByTestId("forgot-email") as HTMLInputElement).value).toBe("asha@example.com");
  click("forgot-submit");
  await waitFor(() => expect(lead()).toBe(PASSWORD_COPY.forgot.sent("asha@example.com")));
  expect(screen.getByText(PASSWORD_COPY.forgot.effect)).toBeTruthy();
  type("forgot-code", "12345678");
  type("forgot-password", "a-new-password");
  click("forgot-submit");
  await waitFor(() => expect(screen.getByTestId("auth-error").textContent).toContain("That code is wrong."));
  wrong = false;
  click("forgot-submit");
  await waitFor(() => expect(screen.getByTestId("password-changed").textContent).toContain(PASSWORD_COPY.changedTitle));
  expect((screen.getByTestId("auth-email-input") as HTMLInputElement).value).toBe("asha@example.com");
  expect(calls.at(-1)!.body).toEqual({ email: "asha@example.com", request: "r1", code: "12345678", newPassword: "a-new-password" });
});

it("says whom to ask where this Studio can't send email", async () => {
  serve({ contact: "help@example.com" });
  render(<AuthScreen />);
  await waitFor(() => expect(calls).toHaveLength(1));
  click("auth-forgot");
  await waitFor(() => expect(lead()).toBe(PASSWORD_COPY.forgot.ask("help@example.com")));
  expect(screen.queryByTestId("forgot-submit")).toBeNull();
  click("forgot-back");
  expect(screen.getByTestId("auth-password-input")).toBeTruthy();
});

it("does not say that nothing changed when the answer got lost, nor that there is no email before it knows", async () => {
  serve({ passwordReset: true }, { "/password/forgot": () => json({ ok: true, request: "r1" }, 202), "/password/reset": () => json({}, 502) });
  render(<AuthScreen />);
  click("auth-forgot");
  expect(lead()).toBe(PASSWORD_COPY.forgot.loading);
  await waitFor(() => expect(lead()).toBe(PASSWORD_COPY.forgot.lead));
  type("forgot-email", "asha@example.com");
  click("forgot-submit");
  await waitFor(() => expect(screen.getByTestId("forgot-code")).toBeTruthy());
  type("forgot-code", "12345678");
  type("forgot-password", "a-new-password");
  click("forgot-submit");
  await waitFor(() => expect(screen.getByTestId("forgot-unclear").textContent).toContain(PASSWORD_COPY.forgot.unknown));
  expect(screen.queryByTestId("auth-error")).toBeNull();
});
