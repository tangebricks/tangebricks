import { triggerKindOf } from "@tangebricks/blueprint";
import type { Op } from "@tangebricks/blueprint";
import { describeError } from "./errors.ts";
import { readinessCopy, subjectOfNeed } from "./readiness.ts";
import type { NamedWorkflows } from "./readiness.ts";
import { triggerTagText } from "./workflows.ts";
import { countOf } from "./count.ts";
import type { ChangeNames } from "./change-names.ts";

// Story 8.1 (EXPERIENCE.md Voice and Tone; architecture Consistency Conventions): one change of a suggested change in
// plain words. UI copy uses the plain names (step, data table, connection); the ids stay as the server sent them,
// because the builder searches for them. Story 8.4 adds the names of the objects the Inbox groups changes under, and
// the words for an accept the server refuses (AD-10: the sentence here, the wire code only in a collapsed Details).

const plural = countOf;

/** The kinds of object a change can touch, as a group heading names them. */
export const OBJECT_KIND = {
  workflow: "Workflow",
  table: "Data table",
  brick: "Brick",
  identity: "Sign-in",
  secret: "Secret",
  project: "Project",
  assets: "Static files",
  integration: "Imported API",
} as const;

/** Story 8.4: the risky filter with nothing to show. */
export const RISKY_EMPTY = {
  title: "No risky suggested changes.",
  body: "Studio marks a change risky when it needs extra care.",
  action: "Show everything",
} as const;

/** Story 8.4: a suggested change with no changes in it. */
export const NO_CHANGES = "This suggestion has no changes. Reject it to clear it from your Inbox.";

/** Story 8.4: the app moved on since the agent based its suggestion on it. */
export function staleSuggestion(baseRev: number, currentRev: number): { title: string; body: string } {
  return {
    title: `Your app changed since the agent suggested this (based on revision ${baseRev}, now revision ${currentRev}).`,
    body: "Check the changes before accepting.",
  };
}

/** What the Inbox says about an accept the server refused. */
export interface AcceptRefusalCopy {
  /** What happened and what to do, in one or two sentences. */
  sentence: string;
  /** The needs the choice would add, one plain sentence each (a refused partial accept). */
  reasons: string[];
  /** The wire code and the issue codes, for the collapsed Details only. */
  details: string | null;
}

interface RefusalIssue {
  code: string;
  path?: string;
  message?: string;
}

function issuesOf(error: unknown): RefusalIssue[] {
  const issues = typeof error === "object" && error !== null ? (error as { issues?: unknown }).issues : undefined;
  return Array.isArray(issues)
    ? issues.filter((i): i is RefusalIssue => typeof i === "object" && i !== null && typeof (i as RefusalIssue).code === "string")
    : [];
}

/**
 * An accept the server refused. A partial accept that would add a blocking need (`VALIDATION_FAILED` with readiness
 * codes, packages/blueprint `evaluateProposalSelection`) names each need in plain words, with the names of the
 * workflows and steps from `named`; anything else gets the error copy. The codes go only into `details`.
 */
export function describeAcceptRefusal(error: unknown, { partial, named }: { partial: boolean; named?: NamedWorkflows | null }): AcceptRefusalCopy {
  const described = describeError(error);
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : null;
  const issues = issuesOf(error);
  const needs =
    code === "VALIDATION_FAILED" ? issues.map((i) => ({ issue: i, copy: readinessCopy(i.code, subjectOfNeed(i, named)) })).filter((n) => n.copy.known) : [];
  const details = code ? [code, ...issues.map((i) => (i.path ? `${i.code} at ${i.path}` : i.code))].join("\n") : described.details;
  if (needs.length === 0) return { sentence: described.text, reasons: [], details };
  const reasons = [...new Set(needs.map((n) => n.copy.sentence))];
  const sentence = partial
    ? "Accepting only the chosen changes would leave your app broken. Choose the changes they depend on too, or accept all of them."
    : "Accepting these changes would leave your app broken. Ask your agent for a new suggestion.";
  return { sentence, reasons, details };
}

/** One change, verb first ("Add the invoices data table"). Story 13.3: workflows and steps by name, never by id. */
export function describeChange(op: Op, before: ChangeNames = {}): string {
  const workflow = (id: string) => before.workflow?.(id)?.trim();
  const theWorkflow = (id: string) => workflow(id) ?? "a workflow";
  const step = (workflowId: string, id: string) => before.step?.(workflowId, id)?.trim();
  switch (op.type) {
    case "enable_brick":
      return `Turn on the ${op.brickId} brick`;
    case "configure_brick":
      return `Change the settings of the ${op.brickId} brick`;
    case "remove_brick":
      return `Turn off the ${op.brickId} brick`;
    case "set_identity":
      return `Use ${op.identity} for sign-in`;
    case "add_entity":
      return `Add the ${op.entity.name} data table`;
    case "update_entity":
      return `Change the ${op.entity.name} data table`;
    case "remove_entity":
      return `Remove the ${op.name} data table`;
    case "add_workflow":
      return `Add the ${op.workflow.name} workflow`;
    case "remove_workflow": {
      const name = workflow(op.workflowId);
      return name ? `Remove the ${name} workflow` : "Remove a workflow";
    }
    case "rename_workflow": {
      const old = workflow(op.workflowId);
      return old && old !== op.name.trim() ? `Rename ${old} to ${op.name.trim()}` : `Rename a workflow to ${op.name.trim()}`;
    }
    case "set_workflow_trigger": {
      // Story 9.5: how a workflow starts, in the trigger tag's words.
      const name = theWorkflow(op.workflowId);
      if (op.trigger === null && op.step === null) return `Remove the trigger of ${name}`;
      const tag = triggerTagText(triggerKindOf(op.trigger)).toLowerCase();
      return `Start ${name} with ${/^[aeiou]/.test(tag) ? "an" : "a"} ${tag}`;
    }
    case "add_node": {
      const name = op.node.label?.trim() || step(op.workflowId, op.node.id);
      return `${name ? `Add the step ${name}` : "Add a step"} to ${theWorkflow(op.workflowId)}`;
    }
    case "update_node": {
      const name = step(op.workflowId, op.nodeId);
      return `${name ? `Change the step ${name}` : "Change a step"} in ${theWorkflow(op.workflowId)}`;
    }
    case "remove_node": {
      const name = step(op.workflowId, op.nodeId);
      return `${name ? `Remove the step ${name}` : "Remove a step"} from ${theWorkflow(op.workflowId)}`;
    }
    case "connect_edges":
      return `Add ${plural(op.edges.length, "connection", "connections")} between steps in ${theWorkflow(op.workflowId)}`;
    case "disconnect_edge":
      return `Remove a connection between steps in ${theWorkflow(op.workflowId)}`;
    case "bind_secret_ref":
      return `Use the secret ${op.secretName} in ${op.targetId}`;
    case "unbind_secret_ref":
      return `Stop using the secret ${op.secretName} in ${op.targetId}`;
    case "set_metadata":
      return "Change the project's details";
    case "set_assets":
      return `Replace the static files (${plural(Object.keys(op.assets).length, "file", "files")})`;
    case "set_integration":
      return op.integration ? `Import the ${op.app} API` : `Remove the imported ${op.app} API`;
    default:
      return "Change the project";
  }
}

/** "1 change", "3 changes". */
export function changeCount(n: number): string {
  return plural(n, "change", "changes");
}
