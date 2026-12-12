import { TURN_OFF_COPY } from "../../copy/bricks.ts";
import type { BlueprintState, BrickDisableImpact } from "../../types.ts";
import type { StudioOp } from "./turn-on.ts";

// Story 10.3: the one batch the turn-off sheet commits, built from the project as it is now. The identity goes back to
// the stub first when a brick turned off is the sign-in brick, then every brick that needs it (deepest first), then the
// brick. One batch is one revision and one undo: the inverse, worked out from the same state, turns the bricks back on
// in the reverse order with the settings each had. A brick already off gets no remove_brick (it would refuse the batch).

export function turnOffOps(impact: BrickDisableImpact, state: Pick<BlueprintState, "bricks" | "identity"> | null | undefined, stamp = Date.now()): StudioOp[] {
  const on = new Set((state?.bricks ?? []).map((b) => b.id));
  const ids = [...impact.dependentBricks.map((d) => d.brickId), impact.brickId].filter((id, i, all) => on.has(id) && all.indexOf(id) === i);
  const ops: StudioOp[] = [];
  const identity = state?.identity ?? "stub";
  if (identity !== "stub" && ids.includes(identity)) {
    ops.push({ opId: `reset-identity-${impact.brickId}-${stamp}`, type: "set_identity", identity: "stub" });
  }
  for (const id of ids) ops.push({ opId: `remove-${id}-${stamp}`, type: "remove_brick", brickId: id });
  return ops;
}

/** The revision's summary: "Turn off Dynamic data and Faceted search". */
export function turnOffSummary(impact: BrickDisableImpact): string {
  return TURN_OFF_COPY.summary(
    impact.manifest.ui?.displayName ?? impact.brickId,
    impact.dependentBricks.map((d) => d.displayName),
  );
}
