// Story 13.6 (audit P1-20): a sync announcement is read once. The shell keeps one polite live region for it; a second
// region with the same text made screen readers say every sync message twice.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { useStudioStore } from "../src/store.ts";
import { createEmptyBlueprintState } from "../src/types.ts";

beforeEach(() => {
  // The shell's own loads get an empty answer; this test only reads the live region.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }));
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    activeProjectId: "live-region-proj",
    projectState: createEmptyBlueprintState("live-region-proj"),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("a sync announcement sits in exactly one live region", () => {
  render(<StudioApp />);
  act(() => {
    useStudioStore.getState().applyIncomingCatchup([
      {
        revision: 1,
        parentRevision: 0,
        author: { type: "agent", id: "claude-1", client: "Claude Desktop" },
        summary: "Enable credit-wallet brick",
        ops: [{ opId: "u-1", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 20 } }],
      },
    ]);
  });
  const regions = [...document.querySelectorAll("[aria-live]")].filter((region) => /made 1 change in revision r1/.test(region.textContent ?? ""));
  expect(regions).toHaveLength(1);
  expect(regions[0]!.getAttribute("aria-live")).toBe("polite");
});
