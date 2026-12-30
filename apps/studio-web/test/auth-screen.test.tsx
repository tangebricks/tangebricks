import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGitHubSignIn } from "../src/api.ts";
import { AuthScreen } from "../src/components/AuthScreen.tsx";
import { AUTH_COPY } from "../src/copy/auth.ts";
import { useStudioStore } from "../src/store.ts";

// Story 12.15 (fix 2): sign-in and sign-up in the black + platinum design, with the shared primitives. Behaviour,
// test ids and error handling are 7.x's: the same requests, the server's message in a danger callout, a labelled form.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStudioStore.setState({ user: null, orgs: [], activeOrgId: null, projects: [] } as never);
});

describe("the sign-in screen", () => {
  it("is a labelled form on the black ground with the design's controls", () => {
    render(<AuthScreen />);
    const page = screen.getByTestId("auth-screen");
    expect(page.className).toContain("bg-surface-0");
    expect(page.className).not.toMatch(/slate|navy/);
    // The tb mark beside the name is decorative.
    expect(screen.getByTestId("auth-brand-mark").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(AUTH_COPY.signInHeading);
    expect(screen.getByLabelText(AUTH_COPY.email)).toBe(screen.getByTestId("auth-email-input"));
    expect(screen.getByLabelText(AUTH_COPY.password)).toBe(screen.getByTestId("auth-password-input"));
    expect(screen.queryByTestId("auth-name-input")).toBeNull();
    expect(screen.getByTestId("auth-tab-signin").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("auth-submit-button").textContent).toContain(AUTH_COPY.signInSubmit);
  });

  it("switches to Create account, with the name field and the password rule", () => {
    render(<AuthScreen />);
    fireEvent.click(screen.getByTestId("auth-tab-signup"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(AUTH_COPY.signUpHeading);
    expect(screen.getByLabelText(AUTH_COPY.name)).toBe(screen.getByTestId("auth-name-input"));
    expect(screen.getByText(AUTH_COPY.passwordHelper)).toBeTruthy();
    expect(screen.getByTestId("auth-tab-signup").getAttribute("aria-pressed")).toBe("true");
  });

  it("signs in with the same requests, then fills the store", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/sign-in")) return json({ user: { id: "usr_1", name: "Asha", email: "asha@example.com" } });
      if (url.includes("/orgs")) return json({ orgs: [{ id: "org_1", name: "Acme", slug: "acme", role: "owner" }] });
      return json({ projects: [] });
    });
    render(<AuthScreen />);
    fireEvent.change(screen.getByTestId("auth-email-input"), { target: { value: "asha@example.com" } });
    fireEvent.change(screen.getByTestId("auth-password-input"), { target: { value: "longenough" } });
    fireEvent.click(screen.getByTestId("auth-submit-button"));
    await waitFor(() => expect(useStudioStore.getState().user?.id).toBe("usr_1"));
    expect(urls.some((u) => u.includes("/sign-in"))).toBe(true);
  });

  it("shows the server's message in an alert, and clears it on switching mode", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } }, 401));
    render(<AuthScreen />);
    fireEvent.change(screen.getByTestId("auth-email-input"), { target: { value: "asha@example.com" } });
    fireEvent.change(screen.getByTestId("auth-password-input"), { target: { value: "wrongpass" } });
    fireEvent.click(screen.getByTestId("auth-submit-button"));
    const alert = await screen.findByTestId("auth-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain(AUTH_COPY.signInFailed);
    fireEvent.click(screen.getByTestId("auth-tab-signup"));
    expect(screen.queryByTestId("auth-error")).toBeNull();
  });

  it("offers GitHub only where the server has it, and starts it with a POST that names the pages to come back to", async () => {
    let social: string[] = [];
    const started: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/methods")) return json({ social });
      started.push(init!);
      return json({ code: "PROVIDER_NOT_FOUND", message: "Provider not found" }, 404);
    });
    const { unmount } = render(<AuthScreen onGitHub={async () => {}} />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId("auth-github-button")).toBeNull();
    unmount();

    social = ["github"];
    const onGitHub = async () => void (await startGitHubSignIn("https://studio.example.test", "/projects/acme?tab=logs"));
    render(<AuthScreen onGitHub={onGitHub} />);
    fireEvent.click(await screen.findByTestId("auth-github-button"));
    expect((await screen.findByTestId("auth-error")).textContent).toContain("Provider not found");
    expect(started.map((init) => init.method)).toEqual(["POST"]);
    expect(JSON.parse(String(started[0]!.body))).toEqual({
      provider: "github",
      callbackURL: `https://studio.example.test/projects/acme?tab=logs`,
      errorCallbackURL: `https://studio.example.test/sign-in?redirect=%2Fprojects%2Facme%3Ftab%3Dlogs`,
    });
  });
});
