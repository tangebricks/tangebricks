// Story 14.5: the in-memory store reverts past a brick that was retired after the project turned it on and off.
import { catalog } from "@tangebricks/assembler/catalog";
import { replayCatalog } from "@tangebricks/blueprint";
import { expect, test } from "vitest";
import { createInMemoryBlueprintClient } from "../src/store.ts";

test("a revert to before a retired brick was on works in the in-memory store, and one that brings it back is refused", async () => {
  const shipped = { ...catalog, bricks: { ...replayCatalog(catalog).bricks } };
  const client = createInMemoryBlueprintClient(shipped);
  const author = { type: "human" as const, id: "test:owner" };
  const steps = [
    ["enable_brick", "multi-workspace"],
    ["enable_brick", "admin-console"],
    ["remove_brick", "admin-console"],
  ] as const;
  for (const [i, [type, brickId]] of steps.entries()) {
    const res = await client.applyOps({ project: "old-app", baseRevision: i, author, ops: [{ opId: `s${i}`, type, brickId }] });
    expect(res.ok, JSON.stringify(res)).toBe(true);
  }
  delete shipped.bricks["admin-console"]; // the brick is retired now

  const back = await client.revertToRevision!({ project: "old-app", targetRevision: 2, author });
  expect(back.ok).toBe(false);
  expect(JSON.stringify(back)).toContain("platform-admin");
  const before = await client.revertToRevision!({ project: "old-app", targetRevision: 1, author });
  expect(before.ok, JSON.stringify(before)).toBe(true);
  expect((await client.getProject("old-app"))!.state.bricks.map((b) => b.id)).toEqual(["multi-workspace"]);
});
