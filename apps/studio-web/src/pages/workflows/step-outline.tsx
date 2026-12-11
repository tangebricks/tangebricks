import type { KeyboardEvent } from "react";
import { STEP_OUTLINE_COPY } from "../../copy/workflow-page.ts";
import type { PaletteNodeItem, WorkflowDefinition, WorkflowNode } from "../../types.ts";
import { List } from "../../ui/list-row.tsx";
import type { ListRowItem } from "../../ui/list-row.tsx";

// Story 13.3 (audit P0-6; EXPERIENCE.md "No drag-only actions"): the outline, the keyboard's list of a workflow's steps,
// rebuilt on ui/list-row. Each row is a step by name, with the steps before and after it by name; never a step id or
// its type. The list is one tab stop (Up and Down move); Enter opens the step's inspector, C opens 'Connect to…'.

/** A step's name: its own label, else its catalog name, never its id. */
function outlineStepName(node: WorkflowNode, palette: readonly PaletteNodeItem[]): string {
  return node.label?.trim() || palette.find((p) => p.type === node.type)?.label || "Unnamed step";
}

/** The steps in run order: a step comes after every step it runs after (stored order breaks ties; a loop keeps it). */
function runOrder(workflow: WorkflowDefinition): WorkflowNode[] {
  const waiting = new Map(workflow.nodes.map((n) => [n.id, 0]));
  for (const e of workflow.edges) if (waiting.has(e.target) && waiting.has(e.source)) waiting.set(e.target, waiting.get(e.target)! + 1);
  const order: WorkflowNode[] = [];
  const left = [...workflow.nodes];
  while (left.length > 0) {
    const i = Math.max(
      0,
      left.findIndex((n) => waiting.get(n.id) === 0),
    );
    const [next] = left.splice(i, 1);
    order.push(next!);
    for (const e of workflow.edges) if (e.source === next!.id && waiting.has(e.target)) waiting.set(e.target, waiting.get(e.target)! - 1);
  }
  return order;
}

/** The outline's rows, in run order: each step by name; the second line names the steps it runs after and leads to. */
export function outlineRows(workflow: WorkflowDefinition, palette: readonly PaletteNodeItem[]): ListRowItem[] {
  const name = new Map(workflow.nodes.map((n) => [n.id, outlineStepName(n, palette)]));
  const named = (ids: string[]) => [...new Set(ids)].map((id) => name.get(id) ?? "a removed step");
  return runOrder(workflow).map((node) => {
    const before = named(workflow.edges.filter((e) => e.target === node.id).map((e) => e.source));
    const after = named(workflow.edges.filter((e) => e.source === node.id).map((e) => e.target));
    const runs = before.length > 0 ? STEP_OUTLINE_COPY.after(before) : STEP_OUTLINE_COPY.first;
    const leads = after.length > 0 ? STEP_OUTLINE_COPY.leadsTo(after) : STEP_OUTLINE_COPY.last;
    return { id: node.id, title: name.get(node.id) ?? "", secondary: `${runs} · ${leads}` };
  });
}

export interface StepOutlineProps {
  workflow: WorkflowDefinition;
  palette: readonly PaletteNodeItem[];
  selectedId: string | null;
  onSelect: (stepId: string) => void;
  /** Enter (and double click): select the step and move focus into its inspector. */
  onOpen: (stepId: string) => void;
  /** C on a row: 'Connect to…' for that step. */
  onConnect: (stepId: string) => void;
  /** Hides the outline (the empty state's action). */
  onClose: () => void;
}

export function StepOutline({ workflow, palette, selectedId, onSelect, onOpen, onConnect, onClose }: StepOutlineProps) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== "c") return;
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-row-id]");
    const id = row?.dataset.rowId;
    if (!id) return;
    e.preventDefault();
    onConnect(id);
  };
  return (
    <section aria-labelledby="step-outline-heading" data-testid="workflow-outline-region" className="flex min-w-0 flex-col gap-2 rounded-md p-4 elev-1">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
        <h2 id="step-outline-heading" className="type-h2 text-text-primary">
          {STEP_OUTLINE_COPY.heading(workflow.name)}
        </h2>
        <p className="type-caption text-text-secondary">{STEP_OUTLINE_COPY.hint}</p>
      </div>
      {/* C bubbles up from the focused row; the list handles the arrows, Enter and Space itself. */}
      <div onKeyDown={onKeyDown}>
        <List
          label={STEP_OUTLINE_COPY.listLabel(workflow.name)}
          density="two-line"
          items={outlineRows(workflow, palette)}
          selectedId={selectedId}
          onSelect={(id) => onSelect(id)}
          onOpen={onOpen}
          empty={{ ...STEP_OUTLINE_COPY.empty, action: { label: STEP_OUTLINE_COPY.hide, onClick: onClose } }}
        />
      </div>
    </section>
  );
}
