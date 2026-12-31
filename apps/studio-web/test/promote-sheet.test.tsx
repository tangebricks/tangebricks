// Story 13.1: the promote sheet (src/shell/promote-sheet.tsx) replaces the old "Move to BYOC" modal and its banner. It
// sends the account details, clears the token as it is sent, keeps the result inside the sheet and claims only what the
// promote answer reported; a viewer can't move the sandbox, and a failure is shown in the sheet with nothing claimed.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TIMED_JOBS_COPY } from "../src/copy/timed-jobs.ts";
import { PROMOTE_COPY } from "../src/copy/promote.ts";
import { PromoteSheet } from "../src/shell/promote-sheet.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
  });
}

function answer(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    project: "acme-saas",
    orgId: "org_1",
    sandboxId: "sbx_1",
    sandboxBuildHash: "sha256:sandbox",
    byocBuildHash: "sha256:account",
    buildHash: "sha256:account",
    codeHash: "c",
    graphHash: "g",
    byocDeploy: { url: "https://acme-saas.example.com" },
    ...overrides,
  };
}

function renderSheet() {
  const onClose = vi.fn();
  const onPromoted = vi.fn();
  render(
    <PromoteSheet project="acme-saas" orgId="org_1" sandbox={{ buildHash: "sha256:sandbox", deployedRev: 4 }} onClose={onClose} onPromoted={onPromoted} />,
  );
  return { onClose, onPromoted };
}

describe("the promote sheet (story 13.1)", () => {
  beforeEach(() => signInAs("owner"));

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("story 14.54: asks about the timed jobs the answer names and moves on with everything typed before", async () => {
    const timedJobs = [{ id: "app/run-retention", does: "Deletes the app's own old run data." }];
    const refused = { ok: false, error: { code: "TIMED_JOBS_CONFIRMATION_REQUIRED", message: "m", timedJobs } };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(refused), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(answer({ oldSandboxDestroyed: true })), { status: 200 }));
    renderSheet();
    fireEvent.change(screen.getByTestId("promote-token-input"), { target: { value: "cf-token" } });
    fireEvent.change(screen.getByTestId("promote-account-id-input"), { target: { value: "acct" } });
    fireEvent.click(screen.getByTestId("promote-submit-button"));

    const step = await screen.findByRole("group", { name: TIMED_JOBS_COPY.titles.move });
    await waitFor(() => expect(document.activeElement).toBe(step));
    expect(step.textContent).toContain(timedJobs[0]!.does);
    expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("ready");
    fireEvent.click(screen.getByTestId("promote-submit-button"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("timed-jobs-confirm-checkbox"));
    fireEvent.click(screen.getByTestId("promote-submit-button"));
    await waitFor(() => expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("moved"));
    const [first, second] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
    expect(second).toEqual({ ...first, confirmTimedJobs: ["app/run-retention"] });
    expect(second).toMatchObject({ token: "cf-token", accountId: "acct" });
  });

  it("sends the account, clears the token, and keeps only the reported result in the sheet", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(answer({ oldSandboxDestroyed: true, assembleCalledDuringPromote: false })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const { onPromoted } = renderSheet();

    expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("ready");
    expect(screen.getByText(PROMOTE_COPY.title)).toBeDefined();
    const tokenInput = screen.getByTestId("promote-token-input") as HTMLInputElement;
    expect(tokenInput.type).toBe("password");
    fireEvent.change(tokenInput, { target: { value: " cf-token " } });
    fireEvent.change(screen.getByTestId("promote-account-id-input"), { target: { value: "acct" } });
    fireEvent.click(screen.getByTestId("promote-submit-button"));

    await waitFor(() => expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("moved"));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/api/projects/acme-saas/sandbox/promote-to-byoc");
    expect(JSON.parse(String(init?.body))).toEqual({
      orgId: "org_1",
      token: "cf-token",
      accountId: "acct",
      shown: { buildHash: "sha256:sandbox", revision: 4 },
    });
    expect(onPromoted).toHaveBeenCalledTimes(1);

    expect(screen.getByTestId("promote-result").textContent).toBe(`${PROMOTE_COPY.reused} ${PROMOTE_COPY.removed.true}`);
    expect(screen.getByTestId("promoted-sandbox-build-hash").textContent).toBe("sha256:sandbox");
    expect(screen.getByTestId("promoted-byoc-build-hash").textContent).toBe("sha256:account");
    expect(screen.getByTestId("promoted-old-sandbox-destroyed").textContent).toBe("Yes");
    expect(screen.getByTestId("promoted-url").textContent).toBe("https://acme-saas.example.com");
    // The form (and the token with it) is gone once the move is done.
    expect(screen.queryByTestId("promote-token-input")).toBeNull();
    expect(screen.getByTestId("promote-done-button")).toBeDefined();
  });

  it("Story 14.15: says which revision moves and sends what the sandbox ran; when that changed, the shell reads it again", async () => {
    const body = JSON.stringify({ ok: false, error: { code: "PLAN_OUTDATED", message: "not what the sandbox ran" } });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status: 409, headers: { "content-type": "application/json" } }));
    const onOutdated = vi.fn();
    render(
      <PromoteSheet
        project="acme-saas"
        orgId="org_1"
        sandbox={{ buildHash: "sha256:sandbox", deployedRev: 4 }}
        onOutdated={onOutdated}
        onClose={vi.fn()}
        onPromoted={vi.fn()}
      />,
    );
    expect(screen.getByTestId("promote-moves").textContent).toBe(PROMOTE_COPY.moves(4));
    fireEvent.click(screen.getByTestId("promote-submit-button"));
    await waitFor(() => expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("failed"));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ orgId: "org_1", shown: { buildHash: "sha256:sandbox", revision: 4 } });
    expect(onOutdated).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("promote-sheet").textContent).toContain("so nothing went live");
  });

  it("Story 14.15: moves nothing while there is no sandbox to show", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    render(<PromoteSheet project="acme-saas" orgId="org_1" sandbox={null} onClose={vi.fn()} onPromoted={vi.fn()} />);
    fireEvent.click(screen.getByTestId("promote-submit-button"));
    expect(screen.getByTestId("promote-submit-button").getAttribute("aria-disabled")).toBe("true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says Unknown and makes no build claim when the answer leaves them out", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(answer()), { status: 200, headers: { "content-type": "application/json" } }));
    renderSheet();
    fireEvent.click(screen.getByTestId("promote-submit-button"));

    await waitFor(() => expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("moved"));
    expect(screen.getByTestId("promote-result").textContent).toBe(PROMOTE_COPY.removed.unknown);
    expect(screen.getByTestId("promoted-old-sandbox-destroyed").textContent).toBe("Unknown");
  });

  it("shows a failure in the sheet and claims nothing", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: { message: "The token can't edit Workers scripts." } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
    const { onPromoted } = renderSheet();
    fireEvent.change(screen.getByTestId("promote-token-input"), { target: { value: "bad" } });
    fireEvent.click(screen.getByTestId("promote-submit-button"));

    await waitFor(() => expect(screen.getByTestId("promote-sheet").getAttribute("data-state")).toBe("failed"));
    expect(screen.getByText(PROMOTE_COPY.failed)).toBeDefined();
    expect(onPromoted).not.toHaveBeenCalled();
    expect(screen.queryByTestId("promote-result")).toBeNull();
    expect((screen.getByTestId("promote-token-input") as HTMLInputElement).value).toBe("");
  });

  it("refuses a viewer, with the reason, and sends nothing", () => {
    signInAs("viewer");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    renderSheet();
    const submit = screen.getByTestId("promote-submit-button");
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(submit);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
