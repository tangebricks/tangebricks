// What an approval of an import or a revert tells the person who decides: each setting before and after, and the risk,
// found with the rules a proposal is rated by. A setting that differs always has a row, also when its value is a secret
// (never shown), too long to show in full, or part of a step or workflow the change adds.
import { MONEY_AFFECTING_BRICKS, classifyProposalRisk, isMoneyNodeType } from "@tangebricks/blueprint";
import type { BlueprintState, Entity, SemanticDiff, WorkflowEdge, WorkflowNode } from "@tangebricks/blueprint";
import { redactTelemetryString } from "@tangebricks/telemetry";
import type { D1Like } from "@tangebricks/sdk";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";

/** One setting as the approval shows it. A side is null where the setting is not there. */
export interface ChangedSetting {
  of: string;
  setting: string;
  before: string | null;
  after: string | null;
}

const MAX_SETTINGS = 200;
const MAX_VALUE_LENGTH = 300;
/** How much of a long value is shown before the first character that differs. */
const LEAD = 40;
const HIDDEN = "a secret value (not shown)";

/** A setting that holds a secret by its name. One that names a secret (`secretName`, `tokenField`) does not hold it. */
const SECRET_NAME = /secret|token|passw|passphrase|api_?-?key|(private|signing|access|encryption)_?-?key|credential|authorization|cookie|^pin$/i;
const NAMES_A_SECRET = /(name|ref|field|header|id|kind|type)$/i;

type Values = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Every single value inside `value`, by its path: a change deep in a step's data is a row of its own. */
function flat(value: unknown, path: string[] = [], out = new Map<string, { path: string[]; value: unknown }>()) {
  const entries = isObject(value) ? Object.entries(value).filter(([, inner]) => inner !== undefined) : [];
  if (entries.length === 0) {
    if (path.length > 0) out.set(JSON.stringify(path), { path, value });
  } else for (const [key, inner] of entries) flat(inner, [...path, key], out);
  return out;
}

function textOf(leaf: { path: string[]; value: unknown } | undefined): string | null {
  if (!leaf) return null;
  if (typeof leaf.value !== "string") return JSON.stringify(leaf.value) ?? "null";
  if (leaf.value !== "" && leaf.path.some((key) => SECRET_NAME.test(key) && !NAMES_A_SECRET.test(key))) return HIDDEN;
  return redactTelemetryString(leaf.value).replace(/(\/\/)[^/@\s]+@/g, "$1[REDACTED]@");
}

/** A long value from just before the first character that differs, so what changed is in the part that is shown. */
function cut(text: string | null, from: number): string | null {
  if (text === null || text.length <= MAX_VALUE_LENGTH) return text;
  const start = Math.max(0, from - LEAD);
  const end = start + MAX_VALUE_LENGTH;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""} (part of ${text.length} characters)`;
}

function changedSettings(of: string, before: Values = {}, after: Values = {}): ChangedSetting[] {
  const [was, will] = [flat(before), flat(after)];
  return [...new Set([...was.keys(), ...will.keys()])].sort().flatMap((key) => {
    const [a, b] = [was.get(key), will.get(key)];
    if (a && b && JSON.stringify(a.value) === JSON.stringify(b.value)) return [];
    const [textA, textB] = [textOf(a), textOf(b)];
    let from = 0;
    while (textA && textB && from < textA.length && textA[from] === textB[from]) from += 1;
    const same = textA === textB && textA !== HIDDEN;
    return [
      {
        of,
        setting: (a ?? b)!.path.join("."),
        before: cut(textA, from),
        after: same ? `${cut(textB, from)} (it differs in a part that is not shown)` : cut(textB, from),
      },
    ];
  });
}

const stepValues = (node: WorkflowNode): Values => ({ type: node.type, label: node.label, ...node.data });
const edgeEnds = (edge: WorkflowEdge) => {
  const end = (id: string, handle: string | undefined) => (handle ? `${id} (${handle})` : id);
  return `${end(edge.source, edge.sourceHandle)} → ${end(edge.target, edge.targetHandle)}`;
};
const tableValues = (entity: Entity | undefined): Values => {
  if (!entity) return {};
  const { name: _name, fields, ...rest } = entity;
  return { ...rest, ...Object.fromEntries(fields.map(({ name, ...field }) => [name, field])) };
};

/** Every changed setting, those that decide about money first. */
function settingsOf(diff: SemanticDiff, from: BlueprintState | null, to: BlueprintState): ChangedSetting[] {
  const workflow = (state: BlueprintState | null, id: string) => state?.workflows?.find((w) => w.id === id);
  const table = (state: BlueprintState | null, name: string) => state?.entities?.find((e) => e.name === name);
  const first: ChangedSetting[] = [];
  const rest: ChangedSetting[] = [];
  const add = (money: boolean, rows: ChangedSetting[]) => (money ? first : rest).push(...rows);
  const isMoneyBrick = (id: string) => (MONEY_AFFECTING_BRICKS as readonly string[]).includes(id);

  for (const b of diff.bricks.added) add(isMoneyBrick(b.id), changedSettings(b.id, {}, b.config));
  for (const b of diff.bricks.updated) add(isMoneyBrick(b.id), changedSettings(b.id, b.before.config, b.after.config));
  const changedWorkflows = [
    ...diff.workflows.added.map((w) => ({ ...w, nodesAdded: w.nodes, nodesRemoved: [], nodesUpdated: [], edgesAdded: w.edges, edgesRemoved: [] })),
    ...diff.workflows.updated,
  ];
  for (const w of changedWorkflows) {
    const [before, after] = [workflow(from, w.id), workflow(to, w.id)];
    const money = [before, after].some((side) => side?.nodes.some((n) => isMoneyNodeType(n.type)));
    const step = (id: string) => `${w.name}: ${id}`;
    add(money, [
      ...changedSettings(w.name, { name: before?.name, trigger: before?.trigger }, { name: after?.name, trigger: after?.trigger }),
      ...w.nodesAdded.flatMap((n) => changedSettings(step(n.id), {}, stepValues(n))),
      ...w.nodesUpdated.flatMap((n) => changedSettings(step(n.id), stepValues(n.before), stepValues(n.after))),
      ...w.nodesRemoved.map((n) => ({ of: step(n.id), setting: "step", before: n.type, after: null })),
      ...w.edgesRemoved.map((e) => ({ of: w.name, setting: "connection", before: edgeEnds(e), after: null })),
      ...w.edgesAdded.map((e) => ({ of: w.name, setting: "connection", before: null, after: edgeEnds(e) })),
    ]);
  }
  for (const { name } of [...diff.entities.added, ...diff.entities.updated])
    add(false, changedSettings(name, tableValues(table(from, name)), tableValues(table(to, name))));
  for (const s of diff.secretRefs.updated) add(isMoneyBrick(s.before.targetId) || isMoneyBrick(s.after.targetId), changedSettings(s.ref, s.before, s.after));
  return [...first, ...rest];
}

/** The change as the ops an agent would have proposed for it: only what differs, so the same rules find the same risks. */
function opsOf(diff: SemanticDiff, from: BlueprintState | null, to: BlueprintState): Array<Record<string, unknown>> {
  const only = (before: Values, after: Values) =>
    Object.fromEntries(
      Object.keys({ ...before, ...after })
        .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
        .map((key) => [key, after[key]]),
    );
  const secrets = [...diff.secretRefs.added, ...diff.secretRefs.removed, ...diff.secretRefs.updated.flatMap((s) => [s.before, s.after])];
  const [versionBefore, versionAfter] = [from?.metadata?.catalogVersion, to.metadata?.catalogVersion];
  return [
    ...diff.bricks.added.map((b) => ({ type: "enable_brick", brickId: b.id, config: b.config })),
    ...diff.bricks.removed.map((b) => ({ type: "remove_brick", brickId: b.id })),
    ...diff.bricks.updated.map((b) => ({ type: "configure_brick", brickId: b.id, config: only(b.before.config, b.after.config) })),
    ...diff.entities.removed.map((e) => ({ type: "remove_entity", name: e.name })),
    ...diff.workflows.added.map((workflow) => ({ type: "add_workflow", workflow })),
    ...diff.workflows.removed.map((w) => ({ type: "remove_workflow", workflowId: w.id })),
    ...diff.workflows.updated.flatMap((w) => {
      const before = from?.workflows?.find((x) => x.id === w.id);
      const after = to.workflows.find((x) => x.id === w.id);
      const workflowId = w.id;
      return [
        ...(before?.name !== after?.name ? [{ type: "rename_workflow", workflowId, name: after?.name ?? "" }] : []),
        ...(JSON.stringify(before?.trigger) !== JSON.stringify(after?.trigger)
          ? [{ type: "set_workflow_trigger", workflowId, trigger: after?.trigger ?? null, step: null }]
          : []),
        ...w.nodesAdded.map((node) => ({ type: "add_node", workflowId, node })),
        ...w.nodesRemoved.map((node) => ({ type: "remove_node", workflowId, nodeId: node.id })),
        ...w.nodesUpdated.map((n) => ({ type: "update_node", workflowId, nodeId: n.id, nodeType: n.after.type })),
        ...w.edgesAdded.map((edge) => ({ type: "connect_edges", workflowId, edge })),
        ...w.edgesRemoved.map((edge) => ({ type: "disconnect_edge", workflowId, edge })),
      ];
    }),
    ...secrets.map((s) => ({ type: "bind_secret_ref", targetKind: s.targetKind, targetId: s.targetId, secretName: s.secretName })),
    ...(diff.assets ? [{ type: "set_assets", assets: to.assets ?? {} }] : []),
    ...(diff.integrations?.added ?? []).map((i) => ({ type: "set_integration", app: i.app, integration: i })),
    ...(diff.integrations?.removed ?? []).map((i) => ({ type: "set_integration", app: i.app, integration: null })),
    // A first import sets the version; there is nothing to upgrade.
    ...(from && versionBefore !== versionAfter ? [{ type: "set_metadata", metadata: { catalogVersion: versionAfter ?? null } }] : []),
  ];
}

/** Whether the project's app is live in production. When that can't be read, it counts as live. */
async function isLiveInProduction(db: D1Like, project: string): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS hit FROM project_environments
         WHERE project_id = ? AND env_name = 'production' AND deployed_rev IS NOT NULL AND ${ENVIRONMENT_OF_PROJECT_ORG} LIMIT 1`,
      )
      .bind(project)
      .first();
    return row !== null;
  } catch (error) {
    console.error("live production lookup failed; the approval counts production as live:", error instanceof Error ? error.message : error);
    return true;
  }
}

/** The part of an import's or a revert's approval summary that says what changes and how risky that is. */
export async function describeChange(
  db: D1Like,
  project: string,
  diff: SemanticDiff,
  from: BlueprintState | null,
  to: BlueprintState,
): Promise<{ changedSettings: ChangedSetting[]; moreChangedSettings?: number; riskReasons: string[] }> {
  const settings = settingsOf(diff, from, to);
  const { reasons } = classifyProposalRisk(opsOf(diff, from, to), { liveProduction: await isLiveInProduction(db, project), currentState: from });
  return {
    changedSettings: settings.slice(0, MAX_SETTINGS),
    ...(settings.length > MAX_SETTINGS ? { moreChangedSettings: settings.length - MAX_SETTINGS } : {}),
    riskReasons: [...reasons, ...(settings.length > MAX_SETTINGS ? ["Changes more settings than can be listed here"] : [])],
  };
}
