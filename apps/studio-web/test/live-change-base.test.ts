// Story 14.33: a live change applies only to the revision it builds on; otherwise the page loads the saved state, so it
// never shows steps that are not the saved ones. Also the two last fixes of 14.29: a newer state stays when an older answer
// arrives, and the revision list is loaded with the state.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { trackProjectLoad, useStudioStore } from "../src/store.ts";
import { createEmptyBlueprintState } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const PROJECT = "base-proj";
const step = (id: string) => ({ id, type: "core.noop", label: id, data: {} });
const withSteps = (...ids: string[]): BlueprintState =>
  ({ ...createEmptyBlueprintState(PROJECT), workflows: [{ id: "wf", name: "Flow", trigger: "core.webhook", nodes: ids.map(step), edges: [] }] }) as never;
const change = (revision: number, id: string, extra: Record<string, unknown> = {}) =>
  ({
    project: PROJECT,
    revision,
    parentRevision: revision - 1,
    author: { type: "human", id: "bob" },
    ops: [{ opId: `op-${revision}`, type: "add_node", workflowId: "wf", node: step(id) }],
    ...extra,
  }) as never;

/** The server: its revision and steps, and how often its state was asked for. */
let server = { revision: 5, steps: ["a"] };
let loads = 0;
let answer: () => Promise<void> = async () => {};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rows = (upTo: number) =>
  Array.from({ length: upTo }, (_, i) => ({
    revision: upTo - i,
    parentRevision: upTo - i - 1,
    summary: `r${upTo - i}`,
    author: { type: "human", id: "bob" },
    ops: [],
  }));

const steps = () => useStudioStore.getState().projectState?.workflows[0]?.nodes.map((n) => n.id);
const page = () => {
  const { currentRevision, revisions } = useStudioStore.getState();
  return { revision: currentRevision, steps: steps(), listed: revisions[0]?.revision };
};
const apply = (...frames: never[]) => useStudioStore.getState().applyIncomingCatchup(frames);

beforeEach(() => {
  server = { revision: 5, steps: ["a"] };
  loads = 0;
  answer = async () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const { revision, steps: saved } = server;
      if (url.endsWith(`/api/projects/${PROJECT}`)) {
        loads += 1;
        await answer();
        return json({ project: PROJECT, revision, state: withSteps(...saved), readiness: { ready: true, needs: [] } });
      }
      if (url.includes(`/api/projects/${PROJECT}/revisions`)) return json({ revisions: rows(revision) });
      return json({ error: { code: "NOT_FOUND", message: "no" } }, 404);
    }),
  );
  useStudioStore.getState().resetStore({ activeProjectId: PROJECT, currentRevision: 5, projectState: withSteps("a"), revisions: rows(5) as never });
});
afterEach(() => vi.unstubAllGlobals());

describe("a live change and the revision it builds on", () => {
  test("the next one is applied without a load", () => {
    apply(change(6, "b"));
    expect(page()).toEqual({ revision: 6, steps: ["a", "b"], listed: 6 });
    expect(loads).toBe(0);
  });

  test("one after a gap is not applied to the wrong steps: the saved state and its revisions are loaded", async () => {
    server = { revision: 7, steps: ["c"] };
    apply(change(7, "b"));
    expect(steps()).toEqual(["a"]);
    await vi.waitFor(() => expect(page()).toEqual({ revision: 7, steps: ["c"], listed: 7 }));
    apply(change(8, "d"));
    expect(page()).toEqual({ revision: 8, steps: ["c", "d"], listed: 8 });
    expect(loads).toBe(1);
  });

  test("one the page already has is not applied twice, also when the revision list lacks it", () => {
    useStudioStore.setState({ revisions: [] });
    apply(change(4, "b"), change(5, "a"));
    expect(page()).toEqual({ revision: 5, steps: ["a"], listed: undefined });
    expect(loads).toBe(0);
  });

  test("another project's change is left out", () => {
    apply(change(6, "b", { project: "other-proj" }));
    expect(page()).toEqual({ revision: 5, steps: ["a"], listed: 5 });
    expect(loads).toBe(0);
  });

  test("changes that arrive while the state loads start no load of their own, and one it lacks is loaded after it", async () => {
    let release = () => {};
    answer = () => new Promise<void>((resolve) => (release = resolve));
    server = { revision: 7, steps: ["c"] };
    apply(change(7, "b"));
    await vi.waitFor(() => expect(loads).toBe(1));
    server = { revision: 9, steps: ["c", "d", "e"] };
    apply(change(8, "d"), change(9, "e"));
    answer = async () => {};
    release();
    await vi.waitFor(() => expect(page()).toEqual({ revision: 9, steps: ["c", "d", "e"], listed: 9 }));
    expect(loads).toBe(2);
  });

  test("with no state yet, the first load answers for the history a new socket sends", async () => {
    useStudioStore.setState({ projectState: null, revisions: [] });
    const first = trackProjectLoad(PROJECT, async () => {
      await answer();
      useStudioStore.getState().setProjectData({ project: PROJECT, revision: 5, state: withSteps("a"), revisions: rows(5) as never });
    });
    apply(change(1, "x"), change(2, "y"), change(5, "z"));
    expect(useStudioStore.getState().projectState).toBeNull();
    await first;
    expect(page()).toEqual({ revision: 5, steps: ["a"], listed: 5 });
    expect(loads).toBe(0);
  });

  test("a server that keeps answering an older state is asked a few times, not for ever", async () => {
    apply(change(9, "b"));
    await vi.waitFor(() => expect(loads).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loads).toBe(3);
    expect(page()).toEqual({ revision: 5, steps: ["a"], listed: 5 });
  });

  test("each load that brings something newer is followed by another while changes keep coming", async () => {
    answer = async () => {
      const next = server.revision + 1;
      if (next <= 11) {
        server = { revision: next, steps: [`s${next}`] };
        apply(change(next, "b", { parentRevision: next - 1 }));
      }
    };
    server = { revision: 7, steps: ["s7"] };
    apply(change(7, "b"));
    await vi.waitFor(() => expect(page()).toEqual({ revision: 11, steps: ["s11"], listed: 11 }));
  });

  test("a load that never answers does not keep later changes away", async () => {
    vi.useFakeTimers();
    try {
      answer = () => new Promise<void>(() => {});
      apply(change(7, "b"));
      await vi.advanceTimersByTimeAsync(1);
      answer = async () => {};
      server = { revision: 8, steps: ["c"] };
      apply(change(8, "c"));
      expect(loads).toBe(1);
      await vi.advanceTimersByTimeAsync(20_100);
      expect(page()).toEqual({ revision: 8, steps: ["c"], listed: 8 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("the late answer to the person's own save does not take the page back", async () => {
    let answerSave!: (response: Response) => void;
    const saved = new Promise<Response>((resolve) => (answerSave = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => saved),
    );
    const own = useStudioStore.getState().commitOps([{ opId: "mine", type: "add_node", workflowId: "wf", node: step("mine") }], "Mine");
    apply(change(6, "mine"), change(7, "theirs"));
    answerSave(json({ ok: true, project: PROJECT, revision: 6, parentRevision: 5, state: withSteps("a", "mine"), readiness: { ready: true, needs: [] } }));
    expect((await own).ok).toBe(true);
    expect(page()).toEqual({ revision: 7, steps: ["a", "mine", "theirs"], listed: 7 });
  });

  test("a newer state stays when an older answer arrives", async () => {
    let release = () => {};
    answer = () => new Promise<void>((resolve) => (release = resolve));
    server = { revision: 7, steps: ["c"] };
    apply(change(7, "b"));
    await vi.waitFor(() => expect(loads).toBe(1));
    // The person's own save lands first, with its newer state.
    useStudioStore.getState().setProjectData({ project: PROJECT, revision: 8, state: withSteps("c", "mine"), revisions: rows(8) as never });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page()).toEqual({ revision: 8, steps: ["c", "mine"], listed: 8 });
  });
});
