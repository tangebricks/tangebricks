// Story 14.15: a request whose op ids were all used before is a retry only when it says the same as what was committed
// under them. Another change with those ids is made like any other, and an accepted proposal's change is always made.
import { describe, expect, it } from "vitest";
import { call, ownerWorld } from "./owner-world.ts";
import type { World } from "./owner-world.ts";

const entity = (opId: string, name: string, maxLength = 100) => ({
  opId,
  type: "add_entity",
  entity: { name, workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength }] },
});
const base = [{ opId: "op-base", type: "enable_brick", brickId: "multi-workspace", config: {} }];
const path = (w: World, rest: string) => `/api/projects/${w.project}/${rest}`;
const send = (w: World, ops: unknown[], more: Record<string, unknown> = {}) => call(path(w, "ops"), w, { ops, ...more });
const accept = (w: World, id: string, body: Record<string, unknown> = {}) => call(path(w, `proposals/${id}/accept`), w, body);
async function propose(w: World, ops: unknown[]): Promise<string> {
  const res = await call(path(w, "proposals"), w, { ops });
  expect(res.status, res.text).toBe(200);
  expect(res.body).toMatchObject({ status: "pending", proposalId: expect.any(String) });
  return res.body.proposalId as string;
}
const entities = async (w: World) => ((await call(`/api/projects/${w.project}`, w)).body.state.entities as Array<{ name: string }>).map((e) => e.name).sort();
const statusOf = async (w: World, id: string) => (await call(path(w, `proposals?proposalId=${id}`), w)).body.proposal.status as string;

async function world(): Promise<World> {
  const w = await ownerWorld();
  expect((await send(w, base)).status).toBe(200);
  return w;
}

describe("op ids that were used before", () => {
  it("two pending proposals with the same op ids: accepting the second makes its change too", async () => {
    const w = await world();
    const first = await propose(w, [entity("op-1", "notes")]);
    const second = await propose(w, [entity("op-1", "tasks")]);
    expect((await accept(w, first)).body).toMatchObject({ status: "accepted", revision: 2 });
    const res = await accept(w, second);
    expect(res.body, res.text).toMatchObject({ status: "accepted", revision: 3, proposal: { acceptedRev: 3 } });
    expect(await entities(w)).toEqual(["notes", "tasks"]);
  });

  it("a proposal accepted in part makes the part, also when its op id was used before", async () => {
    const w = await world();
    const id = await propose(w, [entity("op-1", "notes"), entity("op-2", "tasks")]);
    expect((await send(w, [entity("op-2", "invoices")])).status).toBe(200);
    expect((await accept(w, id, { opIds: ["op-2"] })).body).toMatchObject({ status: "partially_accepted", revision: 3 });
    expect(await entities(w)).toEqual(["invoices", "tasks"]);
  });

  it("a proposal like a change that was made and undone since makes the change again", async () => {
    const w = await world();
    const id = await propose(w, [entity("op-1", "notes")]);
    expect((await send(w, [entity("op-1", "notes")])).body.revision).toBe(2);
    expect((await call(path(w, "revert"), w, { targetRevision: 1 })).status).toBe(200);
    expect(await entities(w)).toEqual([]);
    expect((await accept(w, id)).body).toMatchObject({ status: "accepted", revision: 4 });
    expect(await entities(w)).toEqual(["notes"]);
  });

  it("a proposal whose change can't be made any more is not recorded as accepted", async () => {
    const w = await world();
    const id = await propose(w, [entity("op-1", "notes")]);
    expect((await send(w, [entity("op-1", "notes", 50)])).status).toBe(200);
    expect((await accept(w, id)).status).toBe(422);
    expect(await statusOf(w, id)).toBe("pending");
  });

  it("another edit or suggestion with used op ids is a change of its own", async () => {
    const w = await world();
    expect((await send(w, [entity("op-1", "notes")])).body.revision).toBe(2);
    expect((await send(w, [entity("op-1", "tasks")])).body.revision).toBe(3);
    expect(await entities(w)).toEqual(["notes", "tasks"]);
    await propose(w, [entity("op-1", "invoices")]);
  });

  it("the same request again is answered as already made, whatever the order of its keys", async () => {
    const w = await world();
    const op = entity("op-1", "notes");
    expect((await send(w, [op])).body.revision).toBe(2);
    const { opId, type, entity: declared } = op;
    for (const again of [op, { entity: { fields: declared.fields, workspaceScoped: true, name: "notes" }, type, opId }]) {
      expect((await send(w, [again])).body, JSON.stringify(again)).toMatchObject({ revision: 2 });
    }
    expect((await call(`/api/projects/${w.project}`, w)).body.revision).toBe(2);
  });
});
