import type { Catalog } from "@tangebricks/assembler";
import type { Registry } from "@tangebricks/sdk";
import { applyOps, buildCatalogNodeRegistry } from "./apply.ts";
import type { BlueprintValidationError } from "./apply.ts";
import { computeSemanticDiff } from "./diff.ts";
import type { SemanticDiff } from "./diff.ts";
import { semanticHash } from "./hash.ts";
import { OpSchema, triggerKindOf } from "./ops.ts";
import type { Op } from "./ops.ts";
import { computeReadiness } from "./readiness.ts";
import type { ReadinessResult } from "./readiness.ts";
import { classifyProposalRisk } from "./risk.ts";
import type { ApplyRiskOptions, InboxRisk } from "./risk.ts";
import { normalizeBlueprintState } from "./schema.ts";
import type { BlueprintState } from "./schema.ts";
import { genericChangeSentence, summarizeDiff } from "./summarize.ts";

export type ProposalStatus = "pending" | "accepted" | "partially_accepted" | "rejected";

export interface ProposalActor {
  type: "human" | "agent";
  id: string;
  client?: string;
  onBehalfOf?: string;
}

export interface ProposalRecord {
  proposalId: string;
  project: string;
  baseRev: number;
  actor: ProposalActor;
  ops: Op[];
  summary: string;
  status: ProposalStatus;
  diff: SemanticDiff;
  proposedState: BlueprintState;
  proposedReadiness: ReadinessResult;
  createdAt: string;
  reviewedAt?: string | null;
  reviewedBy?: ProposalActor | null;
  rejectionReason?: string | null;
  acceptedRev?: number | null;
  acceptedOpIds?: string[] | null;
  /**
   * AD-9: what the change does in plain words, generated from `diff` when the proposal is created and stored. `summary`
   * stays the proposer's own text. Proposals stored before story 8.2 get it computed when read.
   */
  plainSummary?: string;
  /** AD-9: a short line per change when there is more than one (empty for a single change). */
  plainSummaryDetails?: string[];
  /** AD-9: risky or normal, with plain reasons, by the AD-V8 gate's rules; stored at creation like `plainSummary`. */
  risk?: InboxRisk;
}

/** AD-9: the plain summary and risk stored on a proposal. */
export interface ProposalDescription {
  plainSummary: string;
  plainSummaryDetails: string[];
  risk: InboxRisk;
}

/** The plain summary of a diff; a diff that cannot be read gives a generic plain sentence, never the proposer's text. */
function plainOf(diff: SemanticDiff, ops: ReadonlyArray<unknown>): { sentence: string; details: string[] } {
  try {
    return summarizeDiff(diff);
  } catch {
    return { sentence: genericChangeSentence(Array.isArray(ops) ? ops.length : 0), details: [] };
  }
}

/** When risk cannot be worked out, the item is marked risky rather than quietly normal. */
const UNCHECKED_RISK: InboxRisk = { level: "risky", reasons: ["Studio could not check this change, so review it with care"] };

function riskOf(ops: ReadonlyArray<unknown>, options: ApplyRiskOptions): InboxRisk {
  try {
    return classifyProposalRisk(Array.isArray(ops) ? ops : [], options);
  } catch {
    return UNCHECKED_RISK;
  }
}

/**
 * AD-9: describes a proposal for a reviewer: the plain summary of its diff and its risk. `options` carries what the gate
 * also uses: the blueprint the proposal is based on and whether the project is live in production.
 */
export function describeProposal(ops: ReadonlyArray<unknown>, diff: SemanticDiff, options: ApplyRiskOptions = {}): ProposalDescription {
  const plain = plainOf(diff, ops);
  return { plainSummary: plain.sentence, plainSummaryDetails: plain.details, risk: riskOf(ops, options) };
}

/** What a reader knows when it describes a proposal stored before story 8.2. */
export interface ProposalReadContext {
  /** The blueprint at the proposal's base revision, when it is cheaply available; else the proposed state stands in. */
  baseState?: BlueprintState | null;
  /** Whether the project is live in production now (unknown: not counted). */
  liveProduction?: boolean;
}

/**
 * AD-9: a proposal with its plain summary and risk. A record stored before they existed gets them computed from its own
 * ops and diff, with the base blueprint and live production when the reader knows them, and never throws.
 */
export function withProposalDescription<T extends ProposalRecord>(proposal: T, context: ProposalReadContext = {}): T {
  if (proposal.plainSummary !== undefined && proposal.risk !== undefined) return proposal;
  const state = context.baseState ?? proposal.proposedState ?? null;
  const plain = plainOf(proposal.diff, proposal.ops ?? []);
  const risk = riskOf(proposal.ops ?? [], {
    currentState: state,
    currentCatalogVersion: state?.metadata?.catalogVersion ?? null,
    ...(context.liveProduction !== undefined ? { liveProduction: context.liveProduction } : {}),
  });
  return {
    ...proposal,
    plainSummary: proposal.plainSummary ?? plain.sentence,
    plainSummaryDetails: proposal.plainSummaryDetails ?? plain.details,
    risk: proposal.risk ?? risk,
  };
}

export type ProposalSelectionEvaluation =
  | {
      ok: true;
      selectedOps: Op[];
      selectedOpIds: string[];
      isPartial: boolean;
      state: BlueprintState;
      semanticHash: string;
      diff: SemanticDiff;
      readiness: ReadinessResult;
    }
  | {
      ok: false;
      status: 422;
      error: {
        code: "VALIDATION_FAILED";
        message: string;
        issues: BlueprintValidationError[];
      };
    };

const BLOCKING_PARTIAL_READINESS_CODES = new Set<string>([
  "MISSING_CAPABILITY_PROVIDER",
  "DUPLICATE_CAPABILITY_PROVIDER",
  "MISSING_IDENTITY_BRICK",
  "INVALID_IDENTITY_BRICK",
  "MISSING_ENTITY_HANDLER",
  "MULTIPLE_ENTITY_HANDLERS",
  "no_trigger",
  "multi_trigger",
  "cycle",
  "orphan_node",
  "bad_ref",
  "incompatible_wire",
]);

/** One line for a set of ops. `currentState`, when given, names what a change replaces (a renamed workflow's old name). */
export function summarizeProposalOps(ops: ReadonlyArray<Op>, currentState?: BlueprintState | null): string {
  if (ops.length === 0) return "Empty proposal";
  const first = ops[0]!;
  const describeOne = (op: Op): string => {
    switch (op.type) {
      case "enable_brick":
        return `Enable brick ${op.brickId}`;
      case "configure_brick":
        return `Configure brick ${op.brickId}`;
      case "remove_brick":
        return `Remove brick ${op.brickId}`;
      case "set_identity":
        return `Set identity to ${op.identity}`;
      case "add_entity":
        return `Add entity ${op.entity.name}`;
      case "update_entity":
        return `Update entity ${op.entity.name}`;
      case "remove_entity":
        return `Remove entity ${op.name}`;
      case "add_workflow":
        return `Add workflow ${op.workflow.id}`;
      case "remove_workflow":
        return `Remove workflow ${op.workflowId}`;
      case "rename_workflow": {
        const old = currentState?.workflows.find((w) => w.id === op.workflowId)?.name.trim();
        return `Rename workflow ${old || op.workflowId} to ${op.name.trim()}`;
      }
      case "set_workflow_trigger": {
        const name = currentState?.workflows.find((w) => w.id === op.workflowId)?.name.trim();
        // An undo of a workflow's first trigger clears it: say so, not "to manual".
        if (op.trigger === null && op.step === null) return `Remove the trigger of ${name || op.workflowId}`;
        return `Set the trigger of ${name || op.workflowId} to ${triggerKindOf(op.trigger)}`;
      }
      case "add_node":
        return `Add node ${op.node.id} to ${op.workflowId}`;
      case "update_node":
        return `Update node ${op.nodeId} in ${op.workflowId}`;
      case "remove_node":
        return `Remove node ${op.nodeId} from ${op.workflowId}`;
      case "connect_edges":
        return `Connect ${op.edges.length} edge(s) in ${op.workflowId}`;
      case "disconnect_edge":
        return `Disconnect edge ${op.edgeId} in ${op.workflowId}`;
      case "bind_secret_ref":
        return `Bind secret ${op.secretName} on ${op.targetId}`;
      case "unbind_secret_ref":
        return `Unbind secret ${op.secretName} on ${op.targetId}`;
      case "set_metadata":
        return "Update blueprint metadata";
      case "set_assets":
        return `Set ${Object.keys(op.assets).length} static asset(s)`;
      case "set_integration":
        return op.integration ? `Import API ${op.app} (${op.integration.manifest?.operations?.length ?? 0} operation(s))` : `Remove imported API ${op.app}`;
    }
  };
  if (ops.length === 1) {
    return describeOne(first);
  }
  return `${describeOne(first)} (+${ops.length - 1} more op${ops.length - 1 === 1 ? "" : "s"})`;
}

/**
 * Evaluates a full or partial selection of `opIds` from a proposal against `currentState`.
 * Preserves the original batch order of `proposalOps`.
 * Validates both local op constraints (via `applyOps`) and cross-op readiness rules.
 */
export function evaluateProposalSelection(
  currentState: BlueprintState,
  proposalOps: ReadonlyArray<unknown>,
  selectedOpIds: ReadonlyArray<string> | undefined,
  catalog: Catalog,
  nodeRegistry?: Registry,
): ProposalSelectionEvaluation {
  const effectiveRegistry = nodeRegistry ?? buildCatalogNodeRegistry(catalog);
  const parsedOps: Op[] = [];
  const parseIssues: BlueprintValidationError[] = [];

  for (let i = 0; i < proposalOps.length; i += 1) {
    const parsed = OpSchema.safeParse(proposalOps[i]);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        parseIssues.push({
          code: "INVALID_OP_SCHEMA",
          path: `ops[${i}]${issue.path.length > 0 ? `.${issue.path.join(".")}` : ""}`,
          message: issue.message,
          suggestedFix: "Provide a valid Blueprint operation matching OpSchema",
        });
      }
    } else {
      parsedOps.push(parsed.data as Op);
    }
  }

  if (parseIssues.length > 0) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "VALIDATION_FAILED",
        message: parseIssues[0]!.message,
        issues: parseIssues,
      },
    };
  }

  if (parsedOps.length === 0) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "VALIDATION_FAILED",
        message: "Proposal must contain at least one operation",
        issues: [
          {
            code: "EMPTY_OP_SELECTION",
            path: "ops",
            message: "Proposal must contain at least one operation",
            suggestedFix: "Select at least one operation to apply",
          },
        ],
      },
    };
  }

  let selectedOps: Op[];
  if (selectedOpIds === undefined) {
    selectedOps = parsedOps;
  } else {
    if (selectedOpIds.length === 0) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          message: "At least one operation must be selected to accept",
          issues: [
            {
              code: "EMPTY_OP_SELECTION",
              path: "opIds",
              message: "At least one operation must be selected to accept",
              suggestedFix: "Select one or more opIds or use Reject to discard the proposal",
            },
          ],
        },
      };
    }

    const availableById = new Map(parsedOps.map((op) => [op.opId, op]));
    const unknownIds = selectedOpIds.filter((id) => !availableById.has(id));
    if (unknownIds.length > 0) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          message: `Unknown opId(s) in selection: ${unknownIds.join(", ")}`,
          issues: unknownIds.map((id) => ({
            code: "UNKNOWN_OP_ID",
            path: `opIds.${id}`,
            message: `Operation "${id}" is not part of this proposal`,
            suggestedFix: `Choose from proposal opIds: ${parsedOps.map((o) => o.opId).join(", ")}`,
          })),
        },
      };
    }

    const selectedSet = new Set(selectedOpIds);
    selectedOps = parsedOps.filter((op) => selectedSet.has(op.opId));
  }

  const normalizedBase = normalizeBlueprintState(currentState);
  const applied = applyOps(normalizedBase, selectedOps, catalog, effectiveRegistry);
  if (!applied.ok) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "VALIDATION_FAILED",
        message: applied.errors[0]?.message ?? "Selected proposal operations failed validation",
        issues: applied.errors,
      },
    };
  }

  const isPartial = selectedOps.length < parsedOps.length;
  const readiness = computeReadiness(applied.state, catalog, effectiveRegistry);

  if (isPartial) {
    const baseReadiness = computeReadiness(normalizedBase, catalog, effectiveRegistry);
    const baseNeedKeys = new Set(baseReadiness.needs.map((n) => `${n.code}:${n.path}`));

    const fullApplied = applyOps(normalizedBase, parsedOps, catalog, effectiveRegistry);
    const fullNeedKeys = new Set(fullApplied.ok ? computeReadiness(fullApplied.state, catalog, effectiveRegistry).needs.map((n) => `${n.code}:${n.path}`) : []);

    const brokenReadinessNeeds = readiness.needs.filter(
      (need) =>
        BLOCKING_PARTIAL_READINESS_CODES.has(need.code) && !baseNeedKeys.has(`${need.code}:${need.path}`) && !fullNeedKeys.has(`${need.code}:${need.path}`),
    );

    if (brokenReadinessNeeds.length > 0) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          message: brokenReadinessNeeds[0]!.message,
          issues: brokenReadinessNeeds.map((n) => ({
            code: n.code,
            path: n.path,
            message: n.message,
            ...(n.suggestedFix ? { suggestedFix: n.suggestedFix } : {}),
          })),
        },
      };
    }
  }

  const diff = computeSemanticDiff(normalizedBase, applied.state);
  const nextHash = semanticHash(applied.state);

  return {
    ok: true,
    selectedOps,
    selectedOpIds: selectedOps.map((op) => op.opId),
    isPartial,
    state: applied.state,
    semanticHash: nextHash,
    diff,
    readiness,
  };
}
