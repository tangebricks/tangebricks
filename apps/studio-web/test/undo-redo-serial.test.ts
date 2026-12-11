// Undo and redo run one at a time. A second Ctrl+Z (or Ctrl+Shift+Z) pressed while the first one's commit is still on
// its way must undo (or redo) the change before it, not read the old stacks and repeat the same one. This happened in the
// story 9.10 e2e: the socket's revision frame showed the new revision before the commit's answer landed, the test
// pressed again, and the redo applied the wrong change.
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useStudioStore } from "../src/store.ts";
import { applyStudioOps } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const BLUEPRINT: BlueprintState = {
  ...createEmptyBlueprint("acme-saas"),
  workflows: [{ id: "wf-billing", name: "Billing", trigger: { kind: "manual" }, nodes: [], edges: [] }],
};

/** A server that applies ops after a short delay, so a second call can start while the first is in flight. */
function serve() {
  let state = structuredClone(BLUEPRINT);
  let revision = 3;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") === "POST" && url.endsWith("/ops")) {
      const body = JSON.parse(String(init?.body)) as { ops: Array<Record<string, unknown>> };
      await new Promise((resolve) => setTimeout(resolve, 20));
      state = applyStudioOps(state, body.ops);
      revision += 1;
      return Response.json({ project: "acme-saas", revision, parentRevision: revision - 1, state, semanticHash: `h${revision}`, readiness: { needs: [] } });
    }
    return Response.json({});
  }) as typeof fetch;
}

const name = () => useStudioStore.getState().projectState?.workflows[0]?.name;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("undo and redo, pressed again before the last one's answer", () => {
  it("undo twice undoes the last two changes, and redo twice redoes both, in order", async () => {
    serve();
    useStudioStore.getState().resetStore({
      user: { id: "u_1", email: "a@example.com", name: "A" },
      orgs: [{ id: "org_a", slug: "a", name: "A", role: "owner" }],
      activeOrgId: "org_a",
      activeProjectId: "acme-saas",
      projectState: structuredClone(BLUEPRINT),
      currentRevision: 3,
    });
    const store = useStudioStore.getState();
    await store.commitOps([{ opId: "r1", type: "rename_workflow", workflowId: "wf-billing", name: "First" }], "Rename to First");
    await store.commitOps([{ opId: "r2", type: "rename_workflow", workflowId: "wf-billing", name: "Second" }], "Rename to Second");
    expect(name()).toBe("Second");

    const undos = [useStudioStore.getState().undoLastBatch(), useStudioStore.getState().undoLastBatch()];
    expect(await Promise.all(undos)).toMatchObject([{ ok: true }, { ok: true }]);
    expect(name()).toBe("Billing");

    const redos = [useStudioStore.getState().redoLastBatch(), useStudioStore.getState().redoLastBatch()];
    expect(await Promise.all(redos)).toMatchObject([{ ok: true }, { ok: true }]);
    expect(name()).toBe("Second");
    expect(useStudioStore.getState().currentRevision).toBe(9);
  });
});
