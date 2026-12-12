// Story 9.4 (R10; AD-S2, AD-11): renaming a workflow through the Studio API is one rename_workflow op in one revision.
// The revision stores its inverse, so reverting it (Studio's undo replays the stored inverse) restores the old name with
// the steps, edges and pinned data intact; the id never changes, so pins keyed by it stay attached.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureTestProjectToken } from "./project-token.ts";
import { defaultOwnerSessionHeaders, postOpsWithReview } from "./human-session.ts";

const studioEnv = env as unknown as StudioApiEnv;

interface StateBody {
  revision: number;
  state: { workflows: Array<{ id: string; name: string; nodes: Array<{ id: string }>; edges: Array<{ id: string }> }> };
}

async function call(path: string, headers: Record<string, string>, init: { method?: string; body?: unknown } = {}) {
  const res = await app.request(
    path,
    {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { ...headers, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    },
    studioEnv,
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("rename_workflow through the Studio API (story 9.4)", () => {
  test("one op in one revision; reverting it restores the old name with steps, edges and pins intact", async () => {
    const project = `rename-wf-${crypto.randomUUID().slice(0, 8)}`;
    const { headers: tokenHeaders } = await ensureTestProjectToken(studioEnv, project);
    const owner = await defaultOwnerSessionHeaders(studioEnv);

    const seed = await postOpsWithReview(studioEnv, project, tokenHeaders, {
      ops: [
        { opId: "s1", type: "enable_brick", brickId: "multi-workspace" },
        {
          opId: "s2",
          type: "add_workflow",
          workflow: {
            id: "wf_orders",
            name: "Orders",
            trigger: { kind: "manual" },
            nodes: [
              { id: "t", type: "trigger.manual", label: "Start", data: {} },
              { id: "p", type: "transform.pick", label: "Pick amount", data: { path: "amount" } },
            ],
            edges: [{ id: "e1", source: "t", target: "p", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    });
    expect(seed.status, await seed.clone().text()).toBe(200);
    const seeded = (await seed.json()) as StateBody;
    const before = seeded.state.workflows.find((w) => w.id === "wf_orders")!;

    const pin = await call(`/api/projects/${project}/workflows/wf_orders/nodes/t/pin`, owner, { method: "PUT", body: { output: { orderId: "ord_1" } } });
    expect(pin.status, JSON.stringify(pin.body)).toBe(200);

    // The rename, as Studio's header sends it: a person's session, one op.
    const renamed = await call(`/api/projects/${project}/ops`, owner, {
      body: {
        baseRevision: seeded.revision,
        summary: "Rename workflow to Order intake",
        ops: [{ opId: "rn-1", type: "rename_workflow", workflowId: "wf_orders", name: "Order intake" }],
      },
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.revision).toBe(seeded.revision + 1);
    const after = (renamed.body as StateBody).state.workflows.find((w) => w.id === "wf_orders")!;
    expect(after).toEqual({ ...before, name: "Order intake" });

    const history = await call(`/api/projects/${project}/revisions?limit=1`, owner);
    expect(history.status).toBe(200);
    expect(history.body.revisions[0]).toMatchObject({ revision: seeded.revision + 1, opCount: 1, summary: "Rename workflow to Order intake" });

    // The pin is keyed by the workflow id, which the rename keeps.
    const pinsAfterRename = await call(`/api/projects/${project}/workflows/wf_orders/pins`, owner);
    expect(pinsAfterRename.body.pinnedOutputs.t?.output.orderId).toBe("ord_1");

    // Undo: replay the revision's stored inverse (a revert to the revision before the rename).
    const reverted = await call(`/api/projects/${project}/revert`, owner, {
      body: { targetRevision: seeded.revision, baseRevision: seeded.revision + 1 },
    });
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(reverted.body.revision).toBe(seeded.revision + 2);
    expect((reverted.body as StateBody).state.workflows.find((w) => w.id === "wf_orders")).toEqual(before);
    const revertRev = await call(`/api/projects/${project}/revisions?limit=1`, owner);
    expect(revertRev.body.revisions[0]).toMatchObject({ opCount: 1 });

    const pinsAfterUndo = await call(`/api/projects/${project}/workflows/wf_orders/pins`, owner);
    expect(pinsAfterUndo.body.pinnedOutputs.t?.output.orderId).toBe("ord_1");
  });

  test("an empty name or an unknown workflow is refused and nothing changes", async () => {
    const project = `rename-wf-bad-${crypto.randomUUID().slice(0, 8)}`;
    const { headers: tokenHeaders } = await ensureTestProjectToken(studioEnv, project);
    const owner = await defaultOwnerSessionHeaders(studioEnv);
    const seed = await postOpsWithReview(studioEnv, project, tokenHeaders, {
      ops: [
        { opId: "s1", type: "enable_brick", brickId: "multi-workspace" },
        { opId: "s2", type: "add_workflow", workflow: { id: "wf_a", name: "A", nodes: [], edges: [] } },
      ],
    });
    expect(seed.status).toBe(200);
    const { revision } = (await seed.json()) as StateBody;

    const empty = await call(`/api/projects/${project}/ops`, owner, {
      body: { baseRevision: revision, ops: [{ opId: "rn-e", type: "rename_workflow", workflowId: "wf_a", name: "  " }] },
    });
    expect(empty.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(empty.body)).toContain("INVALID_WORKFLOW_NAME");

    const unknown = await call(`/api/projects/${project}/ops`, owner, {
      body: { baseRevision: revision, ops: [{ opId: "rn-u", type: "rename_workflow", workflowId: "wf_nope", name: "B" }] },
    });
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(unknown.body)).toContain("UNKNOWN_WORKFLOW");

    const now = await call(`/api/projects/${project}`, owner);
    expect(now.body.revision).toBe(revision);
  });
  test("an agent's direct rename of a workflow that moves money is refused and must be proposed; a plain one applies", async () => {
    const project = `rename-wf-money-${crypto.randomUUID().slice(0, 8)}`;
    const { headers: tokenHeaders } = await ensureTestProjectToken(studioEnv, project);
    const seed = await postOpsWithReview(studioEnv, project, tokenHeaders, {
      ops: [
        { opId: "s1", type: "enable_brick", brickId: "multi-workspace" },
        { opId: "s2", type: "enable_brick", brickId: "credit-wallet" },
        {
          opId: "s3",
          type: "add_workflow",
          workflow: {
            id: "wf_topup",
            name: "Top up",
            nodes: [
              { id: "t", type: "trigger.manual", data: {} },
              { id: "c", type: "credit-wallet.credit", data: {} },
            ],
            edges: [{ id: "e", source: "t", target: "c", sourceHandle: "out", targetHandle: "in" }],
          },
        },
        { opId: "s4", type: "add_workflow", workflow: { id: "wf_plain", name: "Plain", nodes: [], edges: [] } },
      ],
    });
    expect(seed.status, await seed.clone().text()).toBe(200);
    const { revision } = (await seed.json()) as StateBody;

    const money = await call(`/api/projects/${project}/ops`, tokenHeaders, {
      body: { baseRevision: revision, mode: "apply", ops: [{ opId: "rn-m", type: "rename_workflow", workflowId: "wf_topup", name: "Wallet top-up" }] },
    });
    expect(money.status).toBe(403);
    expect(money.body.error.code).toBe("PROPOSAL_REQUIRED");

    const plain = await call(`/api/projects/${project}/ops`, tokenHeaders, {
      body: { baseRevision: revision, mode: "apply", ops: [{ opId: "rn-p", type: "rename_workflow", workflowId: "wf_plain", name: "Still plain" }] },
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(plain.body.revision).toBe(revision + 1);
  });
});
