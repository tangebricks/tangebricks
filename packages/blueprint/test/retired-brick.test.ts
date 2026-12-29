// Story 14.5: admin-console is out of the catalog, and a project saved before that still names it. Such a project gets an
// error that names platform-admin wherever it is read, the brick can be removed, and its history can still be rebuilt.
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { missingBrickMessage, retiredBrick } from "@tangebricks/assembler";
import {
  applyOps,
  collectBlueprintActionableIssues,
  computeReadiness,
  createEmptyBlueprint,
  parseBlueprintBundle,
  replayCatalog,
  revertOpsPastRetired,
  toActionableIssue,
} from "../src/index.ts";
import type { BlueprintState, Op } from "../src/index.ts";

const RETIRED = /^brick "admin-console" was retired and is no longer in the catalog: use "platform-admin" instead/;

const saved = (): BlueprintState => ({
  ...createEmptyBlueprint("old-app"),
  bricks: [
    { id: "admin-console", config: {} },
    { id: "multi-workspace", config: {} },
  ],
});

const op = (type: string, brickId: string, more: object = {}) => ({ opId: `t-${type}-${brickId}`, type, brickId, ...more });

describe("the message for a brick the catalog does not have", () => {
  test("any other id is unknown as before, one that names an object's own property included", () => {
    expect(missingBrickMessage("no-such-brick", catalog)).toBe(`unknown brick "no-such-brick" (available: ${Object.keys(catalog.bricks).sort().join(", ")})`);
    expect(missingBrickMessage("no-such-brick", { bricks: {} })).toBe('unknown brick "no-such-brick" (available: none)');
    for (const id of ["constructor", "__proto__", "toString"]) expect(retiredBrick(id, catalog), id).toBeUndefined();
  });
});

describe("a saved project that names a retired brick", () => {
  test("readiness and the issues list say it was retired, name the replacement and offer remove_brick, once", () => {
    const readiness = computeReadiness(saved(), catalog);
    expect(readiness.ready).toBe(false);
    const need = readiness.needs.find((n) => n.code === "UNKNOWN_BRICK")!;
    expect(need.path).toBe("bricks.admin-console");
    expect(need.message).toMatch(RETIRED);
    expect(need.suggestedFix).toMatch(/Remove "admin-console" with remove_brick, then enable "platform-admin"/);

    const issues = collectBlueprintActionableIssues(saved(), { catalog }).filter((i) => i.code === "UNKNOWN_BRICK");
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toMatch(RETIRED);
    expect(issues[0]!.remediationOp).toEqual({ kind: "remove_brick", payloadExample: { brickId: "admin-console" } });
  });

  test("removing it works, alone or with another change, and other changes work while it is on", () => {
    const removed = applyOps(saved(), [op("remove_brick", "admin-console")], catalog);
    expect(removed.ok && removed.state.bricks.map((b) => b.id)).toEqual(["multi-workspace"]);
    const other = applyOps(saved(), [op("enable_brick", "audit-trail")], catalog);
    expect(other.ok && other.state.bricks.map((b) => b.id)).toEqual(["admin-console", "audit-trail", "multi-workspace"]);
  });

  test("turning it on, configuring it, or removing it where it is off is refused, naming the replacement", () => {
    const refusal = (state: BlueprintState, change: object) => {
      const res = applyOps(state, [change], catalog);
      if (res.ok) throw new Error("applied");
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]!.code).toBe("UNKNOWN_BRICK");
      expect(res.errors[0]!.message).toMatch(RETIRED);
      return res.errors[0]!;
    };
    const empty = createEmptyBlueprint("new-app");
    const enable = refusal(empty, op("enable_brick", "admin-console"));
    expect(enable.suggestedFix).toBe('Enable "platform-admin" with enable_brick instead');
    expect(toActionableIssue(enable, { catalog, state: empty }).remediationOp).toEqual({
      kind: "enable_brick",
      payloadExample: { brickId: "platform-admin" },
    });
    refusal(empty, op("remove_brick", "admin-console"));
    expect(refusal(saved(), op("configure_brick", "admin-console", { config: {} })).suggestedFix).toMatch(/^Remove "admin-console"/);
  });
});

describe("a revert past a retired brick", () => {
  const off: BlueprintState = { ...createEmptyBlueprint("old-app"), bricks: [{ id: "multi-workspace", config: {} }] };
  const run = (ops: object[], state: BlueprintState) => revertOpsPastRetired(ops as Op[], state, catalog);
  const on = op("enable_brick", "admin-console");
  const remove = op("remove_brick", "admin-console");
  const other = op("enable_brick", "audit-trail");

  test("drops the detour and keeps every other op, or one removal when the project has the brick", () => {
    expect(run([other, on, remove], off)).toEqual([other]);
    expect(run([remove, on, other, remove], saved())).toEqual([remove, other]);
    expect(run([remove, other, on], saved())).toEqual([other]);
    expect(run([op("enable_brick", "no-such-brick")], off)).toEqual([op("enable_brick", "no-such-brick")]);
  });

  test("with nothing else to change it is still one harmless op", () => {
    const ops = run([on, remove], off);
    expect(ops).toHaveLength(1);
    const res = applyOps(off, ops, catalog);
    expect(res.ok && res.state.bricks).toEqual(off.bricks);
  });

  test("one that would bring the brick back keeps its ops, and is refused", () => {
    expect(run([other, on], off)).toEqual([other, on]);
    expect(applyOps(off, run([other, on], off), catalog).ok).toBe(false);
  });
});

test("importing a file that lists a retired brick is refused, and the fix is to edit the file", () => {
  const res = parseBlueprintBundle(saved(), { catalog });
  if (res.ok) throw new Error("imported");
  expect(res.errors[0]!.message).toMatch(RETIRED);
  expect(res.errors[0]!.suggestedFix).toBe('Delete "admin-console" from "bricks" in the file, then import it again');
});

describe("replaying history with a retired brick in it", () => {
  const history = [op("enable_brick", "multi-workspace"), op("enable_brick", "admin-console"), op("configure_brick", "admin-console", { config: {} })];

  test("the replay catalog takes the stored ops; the real one refuses them", () => {
    const empty = createEmptyBlueprint("old-app");
    expect(applyOps(empty, history, catalog).ok).toBe(false);
    const replayed = applyOps(empty, history, replayCatalog(catalog));
    expect(replayed.ok && replayed.state).toEqual(saved());
  });

  test("it adds only the retired bricks, leaves the catalog as it was, and never replaces an entry the catalog has", () => {
    const replay = replayCatalog(catalog);
    expect(Object.keys(replay.bricks).sort()).toEqual([...Object.keys(catalog.bricks), "admin-console"].sort());
    expect(catalog.bricks["admin-console"]).toBeUndefined();
    expect(replayCatalog(replay)).toBe(replay);
    const res = applyOps(createEmptyBlueprint("x"), [op("enable_brick", "no-such-brick")], replay);
    expect(res.ok).toBe(false);
  });
});
