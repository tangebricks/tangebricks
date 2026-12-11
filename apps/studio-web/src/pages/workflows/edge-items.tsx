import type { NodeLiveTelemetryState } from "../../store.ts";
import type { WorkflowEdge } from "../../types.ts";

// The item count each wire carried in the last run (story 13.3 moved it out of WorkflowCanvasView.tsx). A traversed
// wire shows the count as its label on the canvas; the legacy "Traversed Edges" strip that repeated them is gone.

export interface EdgeItemCount {
  count: number;
  label: string;
}

function computeEdgeItemCount(
  upstreamTelemetry: NodeLiveTelemetryState | undefined,
  sourceHandle = "out",
  downstreamTelemetry?: NodeLiveTelemetryState,
): EdgeItemCount | null {
  if (!upstreamTelemetry || upstreamTelemetry.status !== "succeeded") {
    return null;
  }
  if (downstreamTelemetry && downstreamTelemetry.status === "skipped") {
    return null;
  }
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(upstreamTelemetry.outputPreview || "{}");
  } catch {
    parsed = {};
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (sourceHandle !== "out") {
      const outObj = rec.out as Record<string, unknown> | undefined;
      if (outObj && typeof outObj.branch === "string" && outObj.branch !== sourceHandle) {
        return null;
      }
      if (sourceHandle in rec && rec[sourceHandle] === null) {
        return null;
      }
    }
    const portVal = sourceHandle in rec ? rec[sourceHandle] : "out" in rec ? rec.out : rec;
    const count = Array.isArray(portVal) ? portVal.length : portVal === null || portVal === undefined ? 0 : 1;
    if (count === 0 && sourceHandle !== "out") {
      return null;
    }
    return {
      count,
      label: count === 1 ? "1 item" : `${count} items`,
    };
  }
  const count = Array.isArray(parsed) ? parsed.length : 1;
  return {
    count,
    label: count === 1 ? "1 item" : `${count} items`,
  };
}

/** The wires a run went through, by wire id, with how many items each carried. */
export function edgeItemCountsOf(edges: readonly WorkflowEdge[], telemetry: Record<string, NodeLiveTelemetryState>): Map<string, EdgeItemCount> {
  const map = new Map<string, EdgeItemCount>();
  for (const edge of edges) {
    const computed = computeEdgeItemCount(telemetry[edge.source], edge.sourceHandle ?? "out", telemetry[edge.target]);
    if (computed) map.set(edge.id, computed);
  }
  return map;
}

/** A traversed wire's label: its item count, findable by the wire's id. */
export function edgeItemLabel(edgeId: string, info: EdgeItemCount) {
  return (
    <tspan data-testid={`edge-item-count-${edgeId}`} data-edge-id={edgeId} data-item-count={String(info.count)}>
      {info.label}
    </tspan>
  );
}
