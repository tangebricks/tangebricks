// AD-9 / AD-V8: what makes a change risky, decided once. The MCP server and studio-api both import this module: the
// gate that refuses an agent's direct edit (`classifyApplyRisk`, moved here from packages/mcp-server unchanged), the
// risk stored on every proposal (`classifyProposalRisk`) and the risk of every approval request
// (`classifyApprovalRisk`). Studio shows the result and never works it out itself.

import { plainName, plainStepName } from "./summarize.ts";
import type { BlueprintState } from "./schema.ts";

/**
 * Story 3.1: set_assets replaces the script and markup served without the key on the app's public origin, so it needs a human.
 * Story 6.13: set_integration adds (or removes) an API imported from a spec, with the host it may call; also human-only.
 */
export const DESTRUCTIVE_OP_KINDS = ["remove_brick", "remove_entity", "remove_workflow", "remove_node", "set_assets", "set_integration"] as const;

export const MONEY_AFFECTING_BRICKS = ["credit-wallet", "subscription-plans", "metered-usage", "checkout-gateway"] as const;

/** True for a node type that belongs to a money brick (`credit-wallet.debit`, `checkout-gateway.*`, ...). */
export function isMoneyNodeType(nodeType: unknown): boolean {
  if (typeof nodeType !== "string") return false;
  const brick = nodeType.split(".")[0] ?? "";
  return (MONEY_AFFECTING_BRICKS as readonly string[]).includes(brick);
}

/** Ops that edit inside a workflow: in a workflow that holds a money node, each one changes how money moves. */
export const WORKFLOW_EDIT_OPS: ReadonlySet<string> = new Set(["update_node", "remove_node", "connect_edges", "disconnect_edge"]);

/** A risky part of a change: the gate's machine reason and the plain sentence a reviewer reads. */
interface RiskFinding {
  machine: string;
  plain: string;
}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Names from the current blueprint, so a reason says "Invoice billing" rather than an id. Falls back to the id as words. */
function namer(state: BlueprintState | null | undefined) {
  // Defensive on purpose: this runs inside the AD-V8 gate, so a stored blueprint with a missing or odd field must never
  // make naming throw.
  const workflows = new Map(workflowsOf(state).map((wf) => [wf.id, wf]));
  return {
    /** The workflow's name, else its id in words, else "" (the caller then says "a workflow"). */
    workflow(id: string): string {
      const name = workflows.get(id)?.name;
      return typeof name === "string" && name.trim().length > 0 ? name.trim() : plainName(id);
    },
    step(workflowId: string, nodeId: string): string {
      const node = nodesOf(workflows.get(workflowId)).find((n) => n.id === nodeId);
      return node ? plainStepName(node, nodeId) : plainName(nodeId);
    },
  };
}

/** The workflows of a state, skipping anything that is not a workflow object. */
function workflowsOf(state: BlueprintState | null | undefined): Array<{ id: unknown; name?: unknown; nodes?: unknown }> {
  const list: unknown = state?.workflows;
  return Array.isArray(list) ? list.filter((wf): wf is { id: unknown } => typeof wf === "object" && wf !== null) : [];
}

/** The nodes of a workflow, or none when it has no node list. */
function nodesOf(workflow: { nodes?: unknown } | undefined): Array<{ id?: unknown; type: string; label?: string }> {
  const nodes = workflow?.nodes;
  return Array.isArray(nodes) ? nodes.filter((n): n is { type: string } => typeof n === "object" && n !== null) : [];
}

/** A plain reason, or a neutral one when naming fails: the machine reason beside it is never affected. */
function safePlain(make: () => string, fallback: string): string {
  try {
    const text = make();
    return text.trim().length > 0 ? text : fallback;
  } catch {
    return fallback;
  }
}

/** "the table Invoices", or "a table" when there is no name to give. */
const the = (kind: string, name: string, article = "a") => (name ? `the ${kind} ${name}` : `${article} ${kind}`);
/** A bare name, or "a workflow" when there is none. */
const named = (kind: string, name: string) => name || `a ${kind}`;
/** ": Credit wallet", or nothing when there is no name. */
const colon = (name: string) => (name ? `: ${name}` : "");

function plainDestructive(op: Record<string, unknown>, t: string, names: ReturnType<typeof namer>): string {
  switch (t) {
    case "remove_brick":
      return `Removes ${the("brick", plainName(op.brickId))}`;
    case "remove_entity":
      return `Deletes ${the("table", plainName(op.name))}`;
    case "remove_workflow":
      return `Deletes ${the("workflow", names.workflow(str(op.workflowId)))}`;
    case "remove_node":
      return `Deletes ${the("step", names.step(str(op.workflowId), str(op.nodeId)))} from ${named("workflow", names.workflow(str(op.workflowId)))}`;
    case "set_assets":
      return Object.keys(asRecord(op.assets)).length === 0 ? "Removes the public files of your app" : "Replaces the public files of your app";
    case "set_integration":
      return op.integration === null
        ? `Removes ${the("imported API", plainName(op.app), "an")}`
        : `Imports ${the("API", plainName(op.app), "an")}, so your app can call a new host`;
    default:
      return "Removes something from your app";
  }
}

function plainMoneyBrick(op: Record<string, unknown>, t: string, brick: string): string {
  const name = plainName(brick);
  switch (t) {
    case "enable_brick":
      return `Turns on a money brick${colon(name)}`;
    case "remove_brick":
      return `Removes a money brick${colon(name)}`;
    case "configure_brick": {
      const keys = Object.keys(asRecord(op.config))
        .map((k) => plainName(k).toLowerCase())
        .filter((k) => k.length > 0);
      return keys.length > 0 ? `Changes a money setting: ${keys.join(", ")} in ${named("brick", name)}` : `Changes a money setting${colon(name)}`;
    }
    case "bind_secret_ref":
    case "unbind_secret_ref":
      return `Changes the keys of a money brick${colon(name)}`;
    default:
      return `Changes a money brick${colon(name)}`;
  }
}

function findOpRisks(ops: ReadonlyArray<Record<string, unknown>>, currentState?: BlueprintState | null) {
  const destructive: RiskFinding[] = [];
  const money: RiskFinding[] = [];
  const destructiveSet = new Set<string>(DESTRUCTIVE_OP_KINDS);
  const moneyBrickSet = new Set<string>(MONEY_AFFECTING_BRICKS);
  const names = namer(currentState);
  // Workflows that already hold a money node: any edit to their nodes or wiring changes how money moves.
  const moneyWorkflows = new Set(
    workflowsOf(currentState)
      .filter((wf) => nodesOf(wf).some((n) => isMoneyNodeType(n.type)))
      .map((wf) => wf.id),
  );

  for (const op of ops) {
    const t = typeof op.type === "string" ? op.type : "";
    const id = typeof op.opId === "string" ? op.opId : t;
    const targetBrick = typeof op.brickId === "string" ? op.brickId : typeof op.targetId === "string" ? op.targetId : "";
    if (destructiveSet.has(t)) {
      destructive.push({
        machine: targetBrick ? `${t}:${targetBrick}` : `${t}:${id}`,
        plain: safePlain(() => plainDestructive(op, t, names), "Removes something from your app"),
      });
    }
    if (moneyBrickSet.has(targetBrick)) {
      money.push({ machine: `${t}:${targetBrick}`, plain: safePlain(() => plainMoneyBrick(op, t, targetBrick), "Changes a money brick") });
      continue;
    }
    const workflowId = typeof op.workflowId === "string" ? op.workflowId : "";
    if (t === "add_node" && isMoneyNodeType(asRecord(op.node).type)) {
      const node = asRecord(op.node);
      money.push({
        machine: `add_node:${String(node.type)}`,
        plain: safePlain(
          () =>
            `Adds a money step to ${named("workflow", names.workflow(workflowId))}: ${plainStepName({ type: String(node.type), ...(typeof node.label === "string" ? { label: node.label } : {}) })}`,
          "Adds a money step",
        ),
      });
    } else if (t === "update_node" && (isMoneyNodeType(op.nodeType) || isMoneyNodeType(asRecord(op.patch).type) || isMoneyNodeType(asRecord(op.node).type))) {
      money.push({
        machine: `update_node:${workflowId}`,
        plain: safePlain(() => `Changes a money step in ${named("workflow", names.workflow(workflowId))}`, "Changes a money step"),
      });
    } else if (t === "add_workflow" && nodesOf(asRecord(op.workflow)).some((n) => isMoneyNodeType(n.type))) {
      const workflow = asRecord(op.workflow);
      money.push({
        machine: `add_workflow:${String(workflow.id)}`,
        plain: safePlain(() => `Adds a workflow that moves money${colon(str(workflow.name) || plainName(workflow.id))}`, "Adds a workflow that moves money"),
      });
    } else if (t === "rename_workflow" && moneyWorkflows.has(workflowId)) {
      // Story 9.4 review: renaming a workflow that moves money changes what a reviewer sees it called, so a person approves it.
      money.push({
        machine: `rename_workflow:${workflowId} (holds a money node)`,
        plain: safePlain(
          () => `Renames a workflow that moves money: ${names.workflow(workflowId)} → ${str(op.name).trim()}`,
          "Renames a workflow that moves money",
        ),
      });
    } else if (t === "set_workflow_trigger" && isMoneyNodeType(asRecord(op.step).type)) {
      // Story 9.5 review: the step it puts in place is a money step (whatever the workflow holds now): a person approves it.
      const step = asRecord(op.step);
      money.push({
        machine: `set_workflow_trigger:${String(step.type)}`,
        plain: safePlain(
          () =>
            `Adds a money step to ${named("workflow", names.workflow(workflowId))}: ${plainStepName({ type: String(step.type), ...(typeof step.label === "string" ? { label: step.label } : {}) })}`,
          "Adds a money step",
        ),
      });
    } else if (t === "set_workflow_trigger" && moneyWorkflows.has(workflowId)) {
      // Story 9.5: changing when a workflow that moves money starts is a money change, so a person approves it.
      money.push({
        machine: `set_workflow_trigger:${workflowId} (holds a money node)`,
        plain: safePlain(
          () =>
            `Changes when a workflow that moves money starts: ${names.workflow(workflowId)} → ${typeof op.trigger === "string" ? op.trigger : str(asRecord(op.trigger).kind) || "manual"}`,
          "Changes when a workflow that moves money starts",
        ),
      });
    } else if (WORKFLOW_EDIT_OPS.has(t) && moneyWorkflows.has(workflowId)) {
      money.push({
        machine: `${t}:${workflowId} (holds a money node)`,
        plain: safePlain(() => `Changes a workflow that moves money${colon(names.workflow(workflowId))}`, "Changes a workflow that moves money"),
      });
    }
  }
  return { destructive, money };
}

/** The safety hints of a set of ops: which are destructive and which touch money, by op and target. */
export function classifyOpsSafety(ops: ReadonlyArray<Record<string, unknown>>, currentState?: BlueprintState | null) {
  const { destructive, money } = findOpRisks(ops, currentState);
  return {
    destructiveHint: destructive.length > 0,
    moneyAffectingHint: money.length > 0,
    destructiveOps: destructive.map((f) => f.machine),
    moneyAffectingOps: money.map((f) => f.machine),
  };
}

/** The reasons a direct (non-proposal) edit by an agent is refused (AD-V8). Empty means the edit is preview-safe. */
export interface ApplyRisk {
  risky: boolean;
  reasons: string[];
}

export interface ApplyRiskOptions {
  liveProduction?: boolean;
  /** The project's current `metadata.catalogVersion`: a `set_metadata` with `replace: true` would drop it. */
  currentCatalogVersion?: string | null;
  /** The current blueprint: an edit inside a workflow that holds a money node is a money change. */
  currentState?: BlueprintState | null;
}

function findApplyRisks(ops: ReadonlyArray<Record<string, unknown>>, options: ApplyRiskOptions): RiskFinding[] {
  const { destructive, money } = findOpRisks(ops, options.currentState);
  const findings: RiskFinding[] = [
    ...money.map((f) => ({ machine: `money setting: ${f.machine}`, plain: f.plain })),
    ...destructive.map((f) => ({ machine: `destructive: ${f.machine}`, plain: f.plain })),
  ];
  for (const op of ops) {
    if (op.type !== "set_metadata") continue;
    const metadata = op.metadata;
    if (typeof metadata === "object" && metadata !== null && Object.prototype.hasOwnProperty.call(metadata, "catalogVersion")) {
      findings.push({ machine: "brick upgrade: set_metadata.catalogVersion", plain: "Upgrades the bricks to another catalog version" });
    } else if (op.replace === true && options.currentCatalogVersion) {
      // replace drops every metadata key it does not name, so it removes the pinned catalogVersion: a brick upgrade.
      findings.push({ machine: "brick upgrade: set_metadata replace drops catalogVersion", plain: "Upgrades the bricks to another catalog version" });
    }
  }
  if (options.liveProduction) {
    findings.push({
      machine: "production: the project has a live production deployment, so a direct edit would reach it",
      plain: "Your app is live in production, so this change reaches it",
    });
  }
  return findings;
}

/**
 * AD-V8: the one test for whether an agent may apply ops directly. An op on a money brick, a destructive op, a brick
 * upgrade (`set_metadata.catalogVersion`) or any edit to a project with a live production deployment (AD-S10 hot path)
 * must go through a proposal that an editor accepts in Studio.
 */
export function classifyApplyRisk(ops: ReadonlyArray<Record<string, unknown>>, options: ApplyRiskOptions = {}): ApplyRisk {
  const reasons = findApplyRisks(ops, options).map((f) => f.machine);
  return { risky: reasons.length > 0, reasons };
}

/** AD-9: the risk every Inbox item carries. Only two levels; the reasons are short sentences a builder reads. */
export interface InboxRisk {
  level: "risky" | "normal";
  reasons: string[];
}

const toInboxRisk = (reasons: readonly string[]): InboxRisk => {
  const unique = [...new Set(reasons)];
  return { level: unique.length > 0 ? "risky" : "normal", reasons: unique };
};

/** AD-9: a proposal's risk, by the same rules as the AD-V8 gate (money, destructive, brick upgrade, live production). */
export function classifyProposalRisk(ops: ReadonlyArray<unknown>, options: ApplyRiskOptions = {}): InboxRisk {
  const records = ops.filter((op): op is Record<string, unknown> => typeof op === "object" && op !== null);
  return toInboxRisk(findApplyRisks(records, options).map((f) => f.plain));
}

/** The approval actions that change the blueprint itself: their risk is worked out from the change when approval is asked. */
const BLUEPRINT_ACTIONS: ReadonlySet<string> = new Set(["import", "revert"]);

/** The approval actions that put a build live in the approval's environment. */
const DEPLOYING_ACTIONS: ReadonlySet<string> = new Set(["deploy", "promote", "promote_to_byoc"]);

/**
 * AD-9: an approval request's risk. Risky when it deploys (or rolls back) production, when a rollback restores an
 * earlier copy of the data (any environment), or when the plan it is bound to runs a destructive migration, as its
 * stored summary records; an import or a revert for the reasons a proposal of the same change would have, which its
 * summary lists (`riskReasons`); otherwise normal.
 */
export function classifyApprovalRisk(approval: { action: string; env?: string | null; summary?: Readonly<Record<string, unknown>> | null }): InboxRisk {
  const reasons: string[] = [];
  const production = approval.env === "production";
  if (production && DEPLOYING_ACTIONS.has(approval.action)) reasons.push("Deploys to production");
  if (production && approval.action === "rollback") reasons.push("Rolls back production");
  const summary = approval.summary ?? {};
  // Story 6.4: a rollback that restores an earlier copy of the data loses what was written since, in any environment.
  const rollback = asRecord(summary.rollback);
  if (approval.action === "rollback" && (summary.restoreData === true || rollback.dataKept === false)) {
    reasons.push("Restores an earlier copy of the data; newer data is lost");
  }
  if (BLUEPRINT_ACTIONS.has(approval.action) && Array.isArray(summary.riskReasons)) {
    reasons.push(...summary.riskReasons.filter((r): r is string => typeof r === "string"));
  }
  // A destructive migration: the table it drops when the summary records one, never the migration's file name.
  const migrations = Array.isArray(summary.migrations) ? summary.migrations : [];
  const destructive = migrations.map(asRecord).filter((m) => m.destructive === true);
  for (const m of destructive) {
    const table = plainName(m.table);
    reasons.push(table ? `Runs a migration that can delete the table ${table}` : "Runs a migration that can delete data");
  }
  const warnings = typeof summary.destructiveWarnings === "number" ? summary.destructiveWarnings : 0;
  if (destructive.length === 0 && warnings > 0) reasons.push("Runs a migration that can delete data");
  return toInboxRisk(reasons);
}
