import { canonicalizeValue, normalizeBlueprintState } from "./schema.ts";
import { isSameKeySlot } from "./key-slot.ts";
import { sha256HexSync } from "./hash.ts";
import type { BlueprintState, BrickEntry, Entity, EntityField, SecretRef, Workflow, WorkflowEdge, WorkflowNode } from "./schema.ts";

export interface BrickDiffUpdate {
  id: string;
  before: BrickEntry;
  after: BrickEntry;
}

export interface EntityFieldDiffUpdate {
  name: string;
  before: EntityField;
  after: EntityField;
}

export interface EntityDiffUpdate {
  name: string;
  fieldsAdded: EntityField[];
  fieldsRemoved: EntityField[];
  fieldsUpdated: EntityFieldDiffUpdate[];
}

export interface WorkflowNodeDiffUpdate {
  id: string;
  before: WorkflowNode;
  after: WorkflowNode;
}

export interface WorkflowDiffUpdate {
  id: string;
  name: string;
  nodesAdded: WorkflowNode[];
  nodesRemoved: WorkflowNode[];
  nodesUpdated: WorkflowNodeDiffUpdate[];
  edgesAdded: WorkflowEdge[];
  edgesRemoved: WorkflowEdge[];
}

export interface SecretRefDiffUpdate {
  ref: string;
  before: SecretRef;
  after: SecretRef;
}

/** Story 3.1: one static asset file in a diff: its size in bytes and the sha256 of its text. */
interface AssetFileSummary {
  path: string;
  size: number;
  sha256: string;
}

interface AssetFileChange {
  path: string;
  before: AssetFileSummary;
  after: AssetFileSummary;
  /** A unified diff of the text, bounded (see ASSET_DIFF_MAX_LINES); `truncated` says when lines were left out. */
  diff: string;
  truncated: boolean;
}

/**
 * Story 3.1: what a change to the project's static assets (served to anyone, without the access key) does. Any change
 * needs a human's approval: an asset is script and markup on the app's public origin.
 */
export interface AssetsDiff {
  added: Array<AssetFileSummary & { preview: string; truncated: boolean }>;
  removed: AssetFileSummary[];
  changed: AssetFileChange[];
  requiresHumanApproval: boolean;
}

/** Story 6.13: one imported integration as a reviewer sees it: where it calls, how it authenticates, what it adds. */
export interface IntegrationDiffSummary {
  app: string;
  displayName: string;
  baseUrl: string;
  allowedHosts: string[];
  /** The auth scheme type only; no credential is ever stored. */
  authType: string;
  operations: Array<{ operationId: string; method: string; path: string; nodeType: string }>;
  specHash: string;
  source: { kind: "url"; url: string } | { kind: "upload"; filename?: string };
  fidelityLevel: string;
  /** The approximated or unsupported entries the approving human acknowledges. */
  acknowledged: Array<{ op: string | null; code: string; pointer: string; status: string }>;
}

/**
 * Story 6.13: what a change to the project's imported integrations does. Any change needs a human's approval: an import
 * lets the app call a new host.
 */
export interface IntegrationsDiff {
  added: IntegrationDiffSummary[];
  removed: IntegrationDiffSummary[];
  requiresHumanApproval: boolean;
}

export interface SemanticDiff {
  identity: { from: string; to: string } | null;
  bricks: {
    added: BrickEntry[];
    removed: BrickEntry[];
    updated: BrickDiffUpdate[];
  };
  entities: {
    added: Entity[];
    removed: Entity[];
    updated: EntityDiffUpdate[];
  };
  workflows: {
    added: Workflow[];
    removed: Workflow[];
    updated: WorkflowDiffUpdate[];
  };
  secretRefs: {
    added: SecretRef[];
    removed: SecretRef[];
    updated: SecretRefDiffUpdate[];
  };
  /** Story 3.1: present when the static assets changed (absent in an unchanged diff and in diffs stored before it). */
  assets?: AssetsDiff;
  /** Story 6.13: present when the imported integrations changed (absent otherwise and in diffs stored before it). */
  integrations?: IntegrationsDiff;
  isEmpty: boolean;
}

/** The most lines an asset diff (or an added file's preview) shows before it is cut with a note. */
const ASSET_DIFF_MAX_LINES = 200;
/** Files longer than this many lines on either side get a size-and-hash summary instead of a line diff. */
const ASSET_DIFF_MAX_INPUT_LINES = 2_000;

const assetSummary = (path: string, text: string): AssetFileSummary => ({ path, size: new TextEncoder().encode(text).byteLength, sha256: sha256HexSync(text) });

function bounded(lines: string[]): { text: string; truncated: boolean } {
  if (lines.length <= ASSET_DIFF_MAX_LINES) return { text: lines.join("\n"), truncated: false };
  return { text: [...lines.slice(0, ASSET_DIFF_MAX_LINES), `... (${lines.length - ASSET_DIFF_MAX_LINES} more lines not shown)`].join("\n"), truncated: true };
}

/** A unified-style line diff (LCS), every changed line with "-" or "+" and unchanged lines with " ", bounded. */
function unifiedTextDiff(path: string, before: string, after: string): { text: string; truncated: boolean } {
  const a = before.split("\n");
  const b = after.split("\n");
  const header = [`--- a/${path}`, `+++ b/${path}`];
  if (a.length > ASSET_DIFF_MAX_INPUT_LINES || b.length > ASSET_DIFF_MAX_INPUT_LINES) {
    return { text: [...header, `(too long for a line diff: ${a.length} -> ${b.length} lines; compare the sha256 values)`].join("\n"), truncated: true };
  }
  // lcs[i][j]: the longest common subsequence of a[i..] and b[j..]
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (j < b.length && (i >= a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      out.push(`+${b[j]}`);
      j += 1;
    } else {
      out.push(`-${a[i]}`);
      i += 1;
    }
  }
  const body = bounded(out);
  return { text: [...header, body.text].join("\n"), truncated: body.truncated };
}

/** Story 3.1: the asset files added, removed and changed between two states, with sizes, hashes and bounded text diffs. */
function diffAssets(fromAssets: Readonly<Record<string, string>> = {}, toAssets: Readonly<Record<string, string>> = {}): AssetsDiff {
  const paths = [...new Set([...Object.keys(fromAssets), ...Object.keys(toAssets)])].sort();
  const diff: AssetsDiff = { added: [], removed: [], changed: [], requiresHumanApproval: false };
  for (const path of paths) {
    const before = fromAssets[path];
    const after = toAssets[path];
    if (before === undefined && after !== undefined) {
      const preview = bounded(after.split("\n"));
      diff.added.push({ ...assetSummary(path, after), preview: preview.text, truncated: preview.truncated });
    } else if (before !== undefined && after === undefined) {
      diff.removed.push(assetSummary(path, before));
    } else if (before !== undefined && after !== undefined && before !== after) {
      const text = unifiedTextDiff(path, before, after);
      diff.changed.push({ path, before: assetSummary(path, before), after: assetSummary(path, after), diff: text.text, truncated: text.truncated });
    }
  }
  diff.requiresHumanApproval = diff.added.length + diff.removed.length + diff.changed.length > 0;
  return diff;
}

function integrationSummary(app: string, record: NonNullable<BlueprintState["integrations"]>[string]): IntegrationDiffSummary {
  const m = record.manifest;
  return {
    app,
    displayName: m.ui.displayName,
    baseUrl: m.baseUrl,
    allowedHosts: [...m.allowedHosts],
    authType: m.auth.type,
    operations: m.operations.map((op) => ({ operationId: op.operationId, method: op.method, path: op.path, nodeType: `int:${app}.${op.operationId}` })),
    specHash: record.specHash,
    source: record.source,
    fidelityLevel: m.fidelity.level,
    acknowledged: record.acknowledged.map((a) => ({ op: a.op, code: a.code, pointer: a.pointer, status: a.status })),
  };
}

function diffIntegrations(from: BlueprintState["integrations"] = {}, to: BlueprintState["integrations"] = {}): IntegrationsDiff {
  const diff: IntegrationsDiff = { added: [], removed: [], requiresHumanApproval: false };
  for (const app of [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()) {
    const before = from[app];
    const after = to[app];
    if (before && after && stableJson(before) === stableJson(after)) continue;
    if (before) diff.removed.push(integrationSummary(app, before));
    if (after) diff.added.push(integrationSummary(app, after));
  }
  diff.requiresHumanApproval = diff.added.length + diff.removed.length > 0;
  return diff;
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function diffBricks(fromBricks: ReadonlyArray<BrickEntry>, toBricks: ReadonlyArray<BrickEntry>): SemanticDiff["bricks"] {
  const fromMap = new Map(fromBricks.map((b) => [b.id, b]));
  const toMap = new Map(toBricks.map((b) => [b.id, b]));

  const added: BrickEntry[] = [];
  const removed: BrickEntry[] = [];
  const updated: BrickDiffUpdate[] = [];

  for (const [id, after] of toMap) {
    const before = fromMap.get(id);
    if (!before) {
      added.push(after);
    } else if (stableJson(before.config) !== stableJson(after.config)) {
      updated.push({ id, before, after });
    }
  }

  for (const [id, before] of fromMap) {
    if (!toMap.has(id)) {
      removed.push(before);
    }
  }

  return { added, removed, updated };
}

function diffEntities(fromEntities: ReadonlyArray<Entity>, toEntities: ReadonlyArray<Entity>): SemanticDiff["entities"] {
  const fromMap = new Map(fromEntities.map((e) => [e.name, e]));
  const toMap = new Map(toEntities.map((e) => [e.name, e]));

  const added: Entity[] = [];
  const removed: Entity[] = [];
  const updated: EntityDiffUpdate[] = [];

  for (const [name, after] of toMap) {
    const before = fromMap.get(name);
    if (!before) {
      added.push(after);
      continue;
    }

    const fromFields = new Map(
      [...before.fields]
        .map((f) => canonicalizeValue(f))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((f) => [f.name, f]),
    );
    const toFields = new Map(
      [...after.fields]
        .map((f) => canonicalizeValue(f))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((f) => [f.name, f]),
    );

    const fieldsAdded: EntityField[] = [];
    const fieldsRemoved: EntityField[] = [];
    const fieldsUpdated: EntityFieldDiffUpdate[] = [];

    for (const [fName, afterField] of toFields) {
      const beforeField = fromFields.get(fName);
      if (!beforeField) {
        fieldsAdded.push(afterField);
      } else if (stableJson(beforeField) !== stableJson(afterField)) {
        fieldsUpdated.push({ name: fName, before: beforeField, after: afterField });
      }
    }

    for (const [fName, beforeField] of fromFields) {
      if (!toFields.has(fName)) {
        fieldsRemoved.push(beforeField);
      }
    }

    if (fieldsAdded.length > 0 || fieldsRemoved.length > 0 || fieldsUpdated.length > 0) {
      updated.push({ name, fieldsAdded, fieldsRemoved, fieldsUpdated });
    }
  }

  for (const [name, before] of fromMap) {
    if (!toMap.has(name)) {
      removed.push(before);
    }
  }

  return { added, removed, updated };
}

function diffWorkflows(fromWorkflows: ReadonlyArray<Workflow>, toWorkflows: ReadonlyArray<Workflow>): SemanticDiff["workflows"] {
  const fromMap = new Map(fromWorkflows.map((w) => [w.id, w]));
  const toMap = new Map(toWorkflows.map((w) => [w.id, w]));

  const added: Workflow[] = [];
  const removed: Workflow[] = [];
  const updated: WorkflowDiffUpdate[] = [];

  for (const [id, after] of toMap) {
    const before = fromMap.get(id);
    if (!before) {
      added.push(after);
      continue;
    }

    const fromNodes = new Map(before.nodes.map((n) => [n.id, n]));
    const toNodes = new Map(after.nodes.map((n) => [n.id, n]));

    const nodesAdded: WorkflowNode[] = [];
    const nodesRemoved: WorkflowNode[] = [];
    const nodesUpdated: WorkflowNodeDiffUpdate[] = [];

    for (const [nodeId, afterNode] of toNodes) {
      const beforeNode = fromNodes.get(nodeId);
      if (!beforeNode) {
        nodesAdded.push(afterNode);
      } else if (stableJson(beforeNode) !== stableJson(afterNode)) {
        nodesUpdated.push({ id: nodeId, before: beforeNode, after: afterNode });
      }
    }

    for (const [nodeId, beforeNode] of fromNodes) {
      if (!toNodes.has(nodeId)) {
        nodesRemoved.push(beforeNode);
      }
    }

    const fromEdges = new Map(before.edges.map((e) => [e.id, e]));
    const toEdges = new Map(after.edges.map((e) => [e.id, e]));

    const edgesAdded: WorkflowEdge[] = [];
    const edgesRemoved: WorkflowEdge[] = [];

    for (const [edgeId, afterEdge] of toEdges) {
      const beforeEdge = fromEdges.get(edgeId);
      if (!beforeEdge) {
        edgesAdded.push(afterEdge);
      } else if (stableJson(beforeEdge) !== stableJson(afterEdge)) {
        edgesRemoved.push(beforeEdge);
        edgesAdded.push(afterEdge);
      }
    }

    for (const [edgeId, beforeEdge] of fromEdges) {
      if (!toEdges.has(edgeId)) {
        edgesRemoved.push(beforeEdge);
      }
    }

    const metaChanged = before.name !== after.name || stableJson(before.trigger) !== stableJson(after.trigger);

    if (metaChanged || nodesAdded.length > 0 || nodesRemoved.length > 0 || nodesUpdated.length > 0 || edgesAdded.length > 0 || edgesRemoved.length > 0) {
      updated.push({
        id,
        name: after.name,
        nodesAdded,
        nodesRemoved,
        nodesUpdated,
        edgesAdded,
        edgesRemoved,
      });
    }
  }

  for (const [id, before] of fromMap) {
    if (!toMap.has(id)) {
      removed.push(before);
    }
  }

  return { added, removed, updated };
}

function diffSecretRefs(fromRefs: ReadonlyArray<SecretRef>, toRefs: ReadonlyArray<SecretRef>): SemanticDiff["secretRefs"] {
  const remainingFrom = [...fromRefs];
  const remainingTo = [...toRefs];

  // 1. Remove exact matches
  for (let i = remainingTo.length - 1; i >= 0; i -= 1) {
    const after = remainingTo[i]!;
    const exactIdx = remainingFrom.findIndex((b) => b.ref === after.ref && isSameKeySlot(b, after));
    if (exactIdx !== -1) {
      remainingFrom.splice(exactIdx, 1);
      remainingTo.splice(i, 1);
    }
  }

  const updated: SecretRefDiffUpdate[] = [];

  // 2. Match updated secret refs by target slot (targetKind:targetId:secretName) or by ref handle
  for (let i = 0; i < remainingTo.length;) {
    const after = remainingTo[i]!;
    let matchIdx = remainingFrom.findIndex((b) => isSameKeySlot(b, after));
    if (matchIdx === -1) {
      matchIdx = remainingFrom.findIndex((b) => b.ref === after.ref);
    }
    if (matchIdx !== -1) {
      const [before] = remainingFrom.splice(matchIdx, 1);
      remainingTo.splice(i, 1);
      updated.push({ ref: after.ref, before: before!, after });
    } else {
      i += 1;
    }
  }

  return {
    added: remainingTo,
    removed: remainingFrom,
    updated,
  };
}

export function computeSemanticDiff(fromState: BlueprintState, toState: BlueprintState): SemanticDiff {
  const fromNorm = normalizeBlueprintState(fromState);
  const toNorm = normalizeBlueprintState(toState);

  const identity = fromNorm.identity !== toNorm.identity ? { from: fromNorm.identity, to: toNorm.identity } : null;
  const bricks = diffBricks(fromNorm.bricks, toNorm.bricks);
  const entities = diffEntities(fromNorm.entities, toNorm.entities);
  const workflows = diffWorkflows(fromNorm.workflows, toNorm.workflows);
  const secretRefs = diffSecretRefs(fromNorm.secretRefs, toNorm.secretRefs);
  const assets = diffAssets(fromNorm.assets, toNorm.assets);
  const integrations = diffIntegrations(fromNorm.integrations, toNorm.integrations);

  const isEmpty =
    !assets.requiresHumanApproval &&
    !integrations.requiresHumanApproval &&
    identity === null &&
    bricks.added.length === 0 &&
    bricks.removed.length === 0 &&
    bricks.updated.length === 0 &&
    entities.added.length === 0 &&
    entities.removed.length === 0 &&
    entities.updated.length === 0 &&
    workflows.added.length === 0 &&
    workflows.removed.length === 0 &&
    workflows.updated.length === 0 &&
    secretRefs.added.length === 0 &&
    secretRefs.removed.length === 0 &&
    secretRefs.updated.length === 0;

  return {
    identity,
    bricks,
    entities,
    workflows,
    secretRefs,
    ...(assets.requiresHumanApproval ? { assets } : {}),
    ...(integrations.requiresHumanApproval ? { integrations } : {}),
    isEmpty,
  };
}
