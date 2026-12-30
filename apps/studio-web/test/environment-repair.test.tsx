import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeError, describeFailedStep } from "../src/copy/errors.ts";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";
import type { StudioOrgRole } from "../src/types.ts";

// Story 14.30: deploy settings recorded under another organization, on the Connections page: the notice, the dialog that
// says what is lost before anything is removed, and the way into it from a refused connect. Every id and token is fake.

const LOST = ["The saved Cloudflare account and token.", "Studio's record of what is deployed there."];
const KEPT = ["The project and its secrets.", "Everything in Cloudflare."];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Server {
  toRepair: string[];
  /** The answer of the next POST, when it is a refusal. */
  refusal?: Response;
  /** What needs the repair after that refusal. */
  after?: string[] | "fails";
  /** The next POST removes the settings, and its answer is lost. */
  lost?: boolean;
  reviewFails?: boolean;
  asked: number;
  sent: unknown[];
}

function open(role: StudioOrgRole, over: Partial<Server> = {}): Server {
  const server: Server = { toRepair: ["preview", "production"], asked: 0, sent: [], ...over };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/environment-repair")) {
      if (init?.method === "POST") {
        server.sent.push(JSON.parse(String(init.body)));
        const { refusal } = server;
        if (refusal) {
          delete server.refusal;
          if (server.after === "fails") server.reviewFails = true;
          else server.toRepair = server.after ?? server.toRepair;
          return refusal;
        }
        const removed = server.toRepair;
        server.toRepair = [];
        if (server.lost) throw new TypeError("Failed to fetch");
        return json({ ok: true, project: "acme-billing", removed });
      }
      server.asked += 1;
      if (server.reviewFails) return json({ error: { code: "INTERNAL_ERROR", message: "No" } }, 500);
      const environments = server.toRepair;
      return json({ project: "acme-billing", needed: environments.length > 0, environments, lost: LOST, kept: KEPT });
    }
    if (url.includes("/verify-and-save")) return json({ ok: false, error: { code: "ENVIRONMENT_ORG_CONFLICT", message: "Recorded under another." } }, 409);
    if (url.includes("/environments")) {
      const repair = server.toRepair.length > 0 ? { environmentsToRepair: server.toRepair } : {};
      return json({ project: "acme-billing", orgId: "org_acme", activeToken: null, environments: [], ...repair });
    }
    if (url.includes("/secrets")) return json({ secrets: [] });
    return json({});
  });
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "person@example.com", name: "Person" },
    orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role }],
    activeOrgId: "org_acme",
    activeProjectId: "acme-billing",
    projectState: PRESET_BLUEPRINTS["b2b-workspace-app"]!,
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ConnectionsPage />
    </QueryClientProvider>,
  );
  return server;
}
const dialog = () => screen.findByRole("dialog", { name: "Remove the saved deploy settings?" });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Repair of saved deploy settings (story 14.30)", () => {
  it("an owner reads what is lost and what stays, and only then removes exactly what was named", async () => {
    const server = open("owner");
    const notice = await screen.findByTestId("environment-repair-notice");
    expect(notice.textContent).toContain("Preview and Production");
    expect(server.asked).toBe(0);
    fireEvent.click(within(notice).getByTestId("environment-repair-open"));
    const box = await dialog();
    const lost = await within(box).findByTestId("environment-repair-lost");
    for (const line of LOST) expect(lost.textContent).toContain(line);
    for (const line of KEPT) expect(within(box).getByTestId("environment-repair-kept").textContent).toContain(line);
    expect(box.textContent).toContain("This can't be undone.");
    expect(server.sent).toEqual([]);
    fireEvent.click(within(box).getByTestId("environment-repair-confirm"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.sent).toEqual([{ confirm: true, environments: ["preview", "production"] }]);
    await waitFor(() => expect(screen.queryByTestId("environment-repair-notice")).toBeNull());
  });

  it("Cancel removes nothing", async () => {
    const server = open("owner");
    fireEvent.click(await screen.findByTestId("environment-repair-open"));
    const box = await dialog();
    await within(box).findByTestId("environment-repair-lost");
    fireEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.sent).toEqual([]);
  });

  it("when the environments changed meanwhile, nothing is removed and the new ones are shown before it can be confirmed again", async () => {
    const server = open("owner", { refusal: json({ error: { code: "REPAIR_CHANGED", message: "Look again" } }, 409), after: ["preview"] });
    fireEvent.click(await screen.findByTestId("environment-repair-open"));
    const box = await dialog();
    fireEvent.click(await within(box).findByTestId("environment-repair-confirm"));
    expect((await within(box).findByRole("alert")).textContent).toContain("so nothing was removed");
    await waitFor(() => expect(box.textContent).toContain("Preview: these settings"));
    fireEvent.click(within(box).getByTestId("environment-repair-confirm"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.sent.at(-1)).toEqual({ confirm: true, environments: ["preview"] });
  });

  it.each(["admin", "builder", "viewer"] as const)("%s: reads why, and is offered nothing", async (role) => {
    const server = open(role);
    const notice = await screen.findByTestId("environment-repair-notice");
    expect(within(notice).getByTestId("environment-repair-reason").textContent).toContain("Ask an owner.");
    expect(screen.queryByTestId("environment-repair-open")).toBeNull();
    expect(server.asked).toBe(0);
  });

  it("a refused connect leads to the same dialog, which opens once the sheet is closed", async () => {
    open("owner");
    fireEvent.click(await screen.findByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: "cf_made_up_token" } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    const alert = await within(sheet).findByTestId("cf-verification-error");
    expect(alert.textContent).toContain("on the Connections page");
    fireEvent.click(within(alert).getByTestId("environment-repair-open"));
    await within(await dialog()).findByTestId("environment-repair-lost");
    expect(screen.queryByRole("dialog", { name: "Connect Cloudflare" })).toBeNull();
  });

  it("an answer that never arrived is not called a refusal", async () => {
    const server = open("owner", { lost: true });
    fireEvent.click(await screen.findByTestId("environment-repair-open"));
    const box = await dialog();
    fireEvent.click(await within(box).findByTestId("environment-repair-confirm"));
    const alert = await within(box).findByRole("alert");
    expect(alert.textContent).toContain("may be removed already");
    expect(alert.textContent).not.toContain("weren't removed");
    await waitFor(() => expect(box.textContent).toContain("There is nothing to remove"));
    expect(server.sent).toHaveLength(1);
  });

  it("nothing can be confirmed when what it removes could not be loaded again", async () => {
    open("owner", { refusal: json({ error: { code: "REPAIR_CHANGED", message: "Look again" } }, 409), after: "fails" });
    fireEvent.click(await screen.findByTestId("environment-repair-open"));
    const box = await dialog();
    fireEvent.click(await within(box).findByTestId("environment-repair-confirm"));
    await waitFor(() => expect(within(box).queryByTestId("environment-repair-confirm")).toBeNull());
    expect(within(box).queryByTestId("environment-repair-lost")).toBeNull();
  });

  it("another project does not show the last one's answer", async () => {
    open("owner", { refusal: json({ error: { code: "REPAIR_CHANGED", message: "Look again" } }, 409) });
    fireEvent.click(await screen.findByTestId("environment-repair-open"));
    fireEvent.click(await within(await dialog()).findByTestId("environment-repair-confirm"));
    await within(await dialog()).findByRole("alert");
    act(() => useStudioStore.setState({ activeProjectId: "acme-other" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("no notice when nothing needs it", async () => {
    open("owner", { toRepair: [] });
    await screen.findByTestId("connect-cloudflare-button");
    expect(screen.queryByTestId("environment-repair-notice")).toBeNull();
  });
});

describe("A deploy that was not recorded", () => {
  it("shows what was made and where, not only in Details", () => {
    const message = "The app was changed in the Cloudflare account Acme (acc). What is there: Worker px-a-preview.";
    for (const code of ["DEPLOYMENT_ACCOUNT_CHANGED", "DEPLOYMENT_NOT_RECORDED", "DEPLOYMENT_SAVE_FAILED"]) {
      expect(describeFailedStep({ code, message }).sentence).toBe(message);
      expect(describeError({ code, message }).text).toContain(message);
      expect(describeFailedStep({ code }).sentence).toContain("The app was changed on Cloudflare");
    }
    expect(describeFailedStep({ code: "TOKEN_REVOKED", message: "raw" }).sentence).toBe("The saved Cloudflare token was removed.");
  });
});
