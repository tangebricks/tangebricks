// What uses each secret and connection of a project: the bricks and steps bound to it, and the steps whose settings name it.
import { ofWorkflow, stepConnectionName } from "@tangebricks/blueprint";
import type { ProjectStatePayload } from "./blueprint-do.ts";

export interface SecretUse {
  targetKind: "brick" | "node" | "connection";
  targetId: string;
  secretName: string;
  /** The step's workflow, when its settings say which: two workflows can each have a step of the same id. */
  workflowId?: string;
}

const named = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export function secretUsesOf(state: ProjectStatePayload["state"] | null | undefined): Map<string, SecretUse[]> {
  const uses = new Map<string, SecretUse[]>();
  const of = (ref: string) => {
    const list = uses.get(ref) ?? [];
    uses.set(ref, list);
    return list;
  };
  for (const sr of state?.secretRefs ?? []) {
    of(sr.ref).push({
      targetKind: sr.targetKind === "connection" ? "node" : sr.targetKind,
      targetId: sr.targetId,
      secretName: sr.secretName,
      ...ofWorkflow(sr),
    });
  }
  for (const wf of state?.workflows ?? []) {
    for (const node of wf.nodes ?? []) {
      const data = (node.data as Record<string, unknown> | undefined) ?? {};
      const ref = named(data.connectionRef) ?? stepConnectionName({ type: node.type, data }) ?? named(data.connection);
      if (!ref) continue;
      const list = of(ref);
      // A binding names the step without its workflow: the first step of that id is that use, any other is one more.
      const bound = list.find((use) => use.targetId === node.id && use.targetKind === "node" && (use.workflowId ?? wf.id) === wf.id);
      if (bound) bound.workflowId = wf.id;
      else list.push({ targetKind: "node", targetId: node.id, secretName: "connection", workflowId: wf.id });
    }
  }
  return uses;
}
