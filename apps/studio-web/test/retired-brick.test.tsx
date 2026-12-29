// Story 14.5: what a person with an old project sees. admin-console has no catalog entry and never will again, so the
// Bricks page and the inspector say that it was retired and what replaces it, with a Turn off that works.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BRICKS_COPY, RETIRED_BRICK_COPY, TURN_OFF_COPY } from "../src/copy/bricks.ts";
import { readinessCopy } from "../src/copy/readiness.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { BricksPage } from "../src/pages/bricks/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG, computeBrickDisableImpact, reconstructBlueprintStateAtRevision } from "../src/types.ts";
import type { BlueprintState, RevisionSummary } from "../src/types.ts";

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") vi.stubGlobal("ResizeObserver", NoopResizeObserver);

const TITLE = RETIRED_BRICK_COPY.title("admin-console", "platform-admin");

const blueprint = (bricks: string[]): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((id) => ({ id, config: {} })),
  entities: [],
  workflows: [],
  secretRefs: [],
});

function open(role: "owner" | "viewer", bricks: string[], selected?: string) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: blueprint(bricks),
    catalog: DEFAULT_CATALOG,
    activeNav: "bricks",
    view: { ...DEFAULT_VIEW },
    ...(selected ? { selection: { kind: "brick" as const, id: selected } } : {}),
  });
  render(<BricksPage />);
}

afterEach(() => cleanup());

describe("a project that still lists the retired admin-console (story 14.5)", () => {
  it("the Bricks page names the replacement, and Turn off removes the brick in one change", async () => {
    const sent: Array<{ ops: Array<Record<string, unknown>> }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/ops")) return new Response("{}", { status: 404 });
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ revision: 1, state: blueprint(["multi-workspace"]) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    open("owner", ["admin-console", "multi-workspace"]);

    const notice = screen.getByTestId("retired-brick-admin-console");
    expect(notice.textContent).toContain(TITLE);
    // Not the "reload to try again" of an entry that has not loaded.
    expect(screen.queryByTestId("bricks-partial")).toBeNull();
    expect(screen.getByTestId("enabled-brick-card-multi-workspace")).toBeTruthy();

    fireEvent.click(within(notice).getByRole("button", { name: "Turn off admin-console" }));
    const sheet = screen.getByRole("dialog", { name: "Turn off admin-console" });
    expect(within(sheet).getByTestId("brick-disable-removes").textContent).toContain(RETIRED_BRICK_COPY.removes);
    fireEvent.click(screen.getByTestId("brick-disable-confirm"));
    const step = screen.getByRole("group", { name: /^Turn off .*\?$/ });
    expect(step.textContent).toContain(RETIRED_BRICK_COPY.noReturn);
    expect(step.textContent).not.toContain("Ctrl+Z");
    fireEvent.click(within(step).getByRole("button", { name: "Turn off admin-console" }));

    await waitFor(() => expect(screen.queryByTestId("retired-brick-admin-console")).toBeNull());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ops.map((o) => [o.type, o.brickId])).toEqual([["remove_brick", "admin-console"]]);
  });

  it("as the only brick it shows the notice, not the empty page", () => {
    open("owner", ["admin-console"]);
    expect(screen.getByTestId("retired-brick-admin-console")).toBeTruthy();
    expect(screen.queryByTestId("bricks-app-empty")).toBeNull();
  });

  it("the inspector a Fix opens says the same, with Turn off", () => {
    open("owner", ["admin-console"], "admin-console");
    const detail = screen.getByTestId("inspector-brick-detail");
    expect(detail.textContent).toContain(TITLE);
    fireEvent.click(within(detail).getByRole("button", { name: "Turn off admin-console" }));
    expect(screen.getByRole("dialog", { name: "Turn off admin-console" })).toBeTruthy();
  });

  it("a viewer reads the notice and gets no Turn off", () => {
    open("viewer", ["admin-console"], "admin-console");
    expect(screen.getAllByTestId("retired-brick-admin-console")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Turn off admin-console" })).toBeNull();
  });

  it("a brick that is only missing from this catalog keeps the reload message", () => {
    open("owner", ["not-loaded-yet"]);
    expect(screen.getByTestId("bricks-partial").textContent).toContain(BRICKS_COPY.partialTitle(1));
    expect(computeBrickDisableImpact("not-loaded-yet", blueprint(["not-loaded-yet"]))).toBeNull();
  });

  it("the readiness sentence names the replacement; a turn-off of a catalog brick still promises Ctrl+Z", () => {
    expect(readinessCopy("UNKNOWN_BRICK", { brick: "admin-console" }).sentence).toBe("The admin-console brick was retired. platform-admin replaces it.");
    expect(readinessCopy("UNKNOWN_BRICK", { brick: "other" }).sentence).toBe("The other brick isn't in the catalog any more.");
    expect(TURN_OFF_COPY.confirmConsequence("Wallet", 0, 0)).toContain("Ctrl+Z brings it all back.");
  });

  it("Ctrl+Z after the turn-off says it can't be undone, and the next one undoes the edit before it", async () => {
    const sent: Array<{ ops: Array<Record<string, unknown>> }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ revision: 3, state: blueprint([]) }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    open("owner", ["multi-workspace"]);
    useStudioStore.setState({
      currentRevision: 2,
      undoStack: [
        { ops: [], inverseOps: [{ opId: "a", type: "remove_brick", brickId: "multi-workspace" }], summary: "Turn on", revision: 1 },
        { ops: [], inverseOps: [{ opId: "b", type: "enable_brick", brickId: "admin-console" }], summary: "Turn off", revision: 2 },
      ],
    });
    const refused = await useStudioStore.getState().undoLastBatch();
    const message = RETIRED_BRICK_COPY.undoRefused("admin-console", "platform-admin");
    expect(refused).toEqual({ ok: false, error: message });
    expect(useStudioStore.getState().mutationError).toBe(message);
    expect(sent).toHaveLength(0);

    expect((await useStudioStore.getState().undoLastBatch()).ok).toBe(true);
    expect(sent[0]!.ops.map((o) => [o.type, o.brickId])).toEqual([["remove_brick", "multi-workspace"]]);
  });

  it("a past revision is rebuilt with the brick in it, forwards and backwards", () => {
    const rev = (revision: number, type: string, brickId: string, inverse: string) =>
      ({
        revision,
        parentRevision: revision - 1,
        ops: [{ opId: `r${revision}`, type, brickId }],
        inverseOps: [{ opId: `r${revision}:inv`, type: inverse, brickId }],
      }) as unknown as RevisionSummary;
    const all = [
      rev(1, "enable_brick", "multi-workspace", "remove_brick"),
      rev(2, "enable_brick", "admin-console", "remove_brick"),
      rev(3, "remove_brick", "admin-console", "enable_brick"),
    ];
    const now = blueprint(["multi-workspace"]);
    for (const known of [all, all.slice(1)]) {
      const at2 = reconstructBlueprintStateAtRevision("acme-saas", known, 2, now, 3);
      expect(at2.bricks.map((b) => b.id).sort()).toEqual(["admin-console", "multi-workspace"]);
    }
  });
});
