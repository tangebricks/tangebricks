// Story 14.15: the in-memory store follows the same rule as Studio's: used op ids make a retry only with the same content.
import { catalog } from "@tangebricks/assembler/catalog";
import { describe, expect, it } from "vitest";
import { createInMemoryBlueprintClient } from "../src/index.ts";

const author = { type: "agent" as const, id: "agent:test" };
const reviewer = { type: "human" as const, id: "user:owner" };
const entity = (opId: string, name: string) => ({
  opId,
  type: "add_entity",
  entity: { name, workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 100 }] },
});

async function store() {
  const client = createInMemoryBlueprintClient(catalog);
  const send = (ops: unknown[], mode: "apply" | "propose" = "apply") => client.applyOps({ project: "shop", author, ops, mode });
  expect((await send([{ opId: "op-base", type: "enable_brick", brickId: "multi-workspace", config: {} }])).ok).toBe(true);
  const names = async () => (await client.getProject("shop"))!.state.entities!.map((e) => e.name).sort();
  return { client, send, names };
}

describe("op ids that were used before, in the in-memory store", () => {
  it("another change with a used op id is made, and the same one again is a retry", async () => {
    const { send, names } = await store();
    expect(await send([entity("op-1", "notes")])).toMatchObject({ ok: true, data: { revision: 2 } });
    expect(await send([entity("op-1", "tasks")])).toMatchObject({ ok: true, data: { revision: 3 } });
    expect(await names()).toEqual(["notes", "tasks"]);
    expect(await send([entity("op-1", "tasks")])).toMatchObject({ ok: true, idempotent: true, data: { revision: 3 } });
  });

  it("an accepted proposal's change is made, also when it was made and undone since", async () => {
    const { client, send, names } = await store();
    const proposed = await send([entity("op-1", "notes")], "propose");
    const proposalId = (proposed as { data: { proposalId: string } }).data.proposalId;
    await send([entity("op-1", "notes")]);
    await send([{ opId: "op-2", type: "remove_entity", name: "notes" }]);
    expect(await client.acceptProposal!({ project: "shop", proposalId, reviewer })).toMatchObject({ ok: true, data: { status: "accepted", revision: 4 } });
    expect(await names()).toEqual(["notes"]);
  });
});
