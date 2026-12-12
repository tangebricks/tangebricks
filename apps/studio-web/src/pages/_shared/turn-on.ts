import { TURN_ON_COPY } from "../../copy/bricks.ts";
import { isMoneyNodeType } from "@tangebricks/blueprint";
import type { BlueprintState, BrickEnablePreview } from "../../types.ts";

// Story 10.2: the one batch the turn-on sheet commits. Every brick the brick needs, then the brick, then (as before) the
// identity switch when a sign-in brick lands on a project still on the stub identity, then whatever its caller adds (9.11's
// step picker adds the step). One batch is one revision and one undo, and studio-api's AD-V8 gate classifies the whole
// batch at once, so an op a caller adds can never slip past a proposal on its own. A brick already on in the current
// state gets no enable_brick: enabling it again would reset its settings to {}.

export type StudioOp = Record<string, unknown>;

export function turnOnOps(
  preview: BrickEnablePreview,
  state: Pick<BlueprintState, "bricks" | "identity"> | null | undefined,
  extraOps: readonly StudioOp[] = [],
  stamp = Date.now(),
): StudioOp[] {
  const on = new Set((state?.bricks ?? []).map((b) => b.id));
  const ops: StudioOp[] = [];
  for (const id of [...preview.missingProviders.map((p) => p.brickId), preview.brickId]) {
    if (on.has(id)) continue;
    on.add(id);
    ops.push({ opId: `enable-${id}-${stamp}`, type: "enable_brick", brickId: id, config: {} });
  }
  if (
    preview.manifest.provides.includes("user-identity") &&
    preview.manifest.worker?.guard?.capability === "user-identity" &&
    (state?.identity ?? "stub") === "stub"
  ) {
    ops.push({ opId: `set-identity-${preview.brickId}-${stamp}`, type: "set_identity", identity: preview.brickId });
  }
  return [...ops, ...extraOps];
}

/** The revision's summary: the caller's label when it gives one, else "Turn on Credit wallet and Multi-workspace". */
export function turnOnSummary(preview: BrickEnablePreview, label?: string): string {
  const trimmed = label?.trim();
  if (trimmed) return trimmed;
  return TURN_ON_COPY.summary(
    brickName(preview),
    preview.missingProviders.map((p) => p.displayName),
  );
}

export function brickName(preview: BrickEnablePreview): string {
  return preview.manifest.ui?.displayName ?? preview.brickId;
}

/** The money steps a caller's extra ops add (9.11: a credit-wallet step), by their label, else their type. */
export function moneyStepNames(extraOps: readonly StudioOp[]): string[] {
  const names: string[] = [];
  for (const op of extraOps) {
    if (op.type !== "add_node" || typeof op.node !== "object" || op.node === null) continue;
    const node = op.node as { type?: unknown; label?: unknown };
    if (!isMoneyNodeType(node.type)) continue;
    names.push(typeof node.label === "string" && node.label.trim() ? node.label.trim() : String(node.type));
  }
  return names;
}
