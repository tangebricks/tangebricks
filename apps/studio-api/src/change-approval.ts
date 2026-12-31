// What an approval of an import or a revert tells the person who decides: each setting before and after, and the risk,
// found with the rules a proposal is rated by. A setting that differs always has a row, also when its value is a secret
// (never shown), too long to show in full, or part of a step or workflow the change adds.
import { MONEY_AFFECTING_BRICKS, classifyProposalRisk, isMoneyNodeType, ofWorkflow } from "@tangebricks/blueprint";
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

/** A setting that holds a secret by its name. One that names a secret (`secretName`, `tokenRef`) does not hold it. */
const SECRET_NAME = /secret|token|passw|passphrase|passcode|api_?-?key|(private|signing|access|encryption)_?-?key|credential|authorization|cookie|^pin$/i;
const NAMES_A_SECRET = /(name|ref|kind|type)$/i;
/** Numbers are shown (`maxTokens`), except under a name that can only be the secret itself. */
const SECRET_NUMBER = /^pin$|(password|passcode|secret)$/i;

type Values = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Where a value is: keys, and numbers for the places in a list (a list and an object with the same values differ). */
type Path = ReadonlyArray<string | number>;
interface Leaf {
  path: Path;
  value: unknown;
}

/** Every single value inside `value`, by its path: a change deep in a step's data is a row of its own. */
function flat(value: unknown, path: Path = [], out = new Map<string, Leaf>()) {
  const entries = isObject(value) ? Object.entries(value).filter(([, inner]) => inner !== undefined) : [];
  if (entries.length === 0) {
    if (path.length > 0) out.set(JSON.stringify(path), { path, value });
  } else for (const [key, inner] of entries) flat(inner, [...path, Array.isArray(value) ? Number(key) : key], out);
  return out;
}

const written = (char: string) => `\\u{${char.codePointAt(0)!.toString(16)}}`;

/** Characters that don't show, or can pass for others in an address, are written out, so a changed value looks changed. */
const visible = (text: string): string =>
  text
    .replace(/\/\/[^/?#\\\s]+/g, (host) => host.replace(/[^!-~]/gu, written))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, written)
    .replace(/^ +| {2,}| +$/g, (spaces) => written(" ").repeat(spaces.length));

interface Shown {
  text: string | null;
  /** False when something of the value is left out. */
  whole: boolean;
}

function show(leaf: Leaf | undefined, holdsSecrets: boolean): Shown {
  if (!leaf) return { text: null, whole: true };
  const { path, value } = leaf;
  const secret = holdsSecrets && path.some((key) => SECRET_NAME.test(String(key)) && !NAMES_A_SECRET.test(String(key)));
  if (typeof value !== "string") {
    const hide = secret && typeof value === "number" && path.some((key) => SECRET_NUMBER.test(String(key)));
    return hide ? { text: HIDDEN, whole: false } : { text: JSON.stringify(value) ?? "null", whole: true };
  }
  if (secret && value !== "") return { text: HIDDEN, whole: false };
  // Only what stands before the host is a login: "https://a.example?@b.example" goes to a.example.
  // Matched up to the end of the host first, so a long text is read once.
  const safe = redactTelemetryString(value).replace(/(\/\/|\b(?:https?|wss?|ftp):)([^/?#\\\s]+)/gi, (_all, start: string, rest: string) => {
    const login = rest.lastIndexOf("@");
    return login === -1 ? `${start}${rest}` : `${start}[REDACTED]${rest.slice(login)}`;
  });
  // A text that reads like a number, a switch, nothing or a note of ours is quoted.
  const text = /^(null|true|false|-?\d.*|[[{"].*|a secret value.*|not set|empty|)$/s.test(safe) ? JSON.stringify(safe) : safe;
  return { text: visible(text), whole: safe === value };
}

/** A long value from just before the first character that differs, so what changed is in the part that is shown. */
function cut({ text, whole }: Shown, from: number): Shown {
  if (text === null || text.length <= MAX_VALUE_LENGTH) return { text, whole };
  const start = Math.max(0, from - LEAD);
  const end = start + MAX_VALUE_LENGTH;
  return { text: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""} (part of ${text.length} characters)`, whole: false };
}

/** A changed setting, and whether both its sides are shown in full. */
type Row = ChangedSetting & { whole: boolean };

const nameOf = (path: Path) => path.map((key) => (typeof key === "number" ? `[${key}]` : /^[\w-]+$/.test(key) ? key : visible(JSON.stringify(key)))).join(".");

function changedSettings(of: string, before: Values = {}, after: Values = {}, holdsSecrets = true): Row[] {
  const [was, will] = [flat(before), flat(after)];
  return [...new Set([...was.keys(), ...will.keys()])].sort().flatMap((key) => {
    const [a, b] = [was.get(key), will.get(key)];
    if (a && b && JSON.stringify(a.value) === JSON.stringify(b.value)) return [];
    const [full, next] = [show(a, holdsSecrets), show(b, holdsSecrets)];
    let from = 0;
    while (full.text && next.text && from < full.text.length && full.text[from] === next.text[from]) from += 1;
    const [shownBefore, shownAfter] = [cut(full, from), cut(next, from)];
    const same = full.text === next.text && full.text !== HIDDEN;
    const name = nameOf((a ?? b)!.path);
    return [
      {
        of: visible(of),
        setting: name.length > MAX_VALUE_LENGTH ? `${name.slice(0, MAX_VALUE_LENGTH)}…` : name,
        before: shownBefore.text,
        after: same ? `${shownAfter.text} (it differs in a part that is not shown)` : shownAfter.text,
        whole: shownBefore.whole && shownAfter.whole && name.length <= MAX_VALUE_LENGTH,
      },
    ];
  });
}

/** What the step is stays apart from its data, whose keys anyone may choose. */
const stepValues = (node: WorkflowNode): Values => ({ kind: node.type, label: node.label, data: node.data });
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
function settingsOf(diff: SemanticDiff, from: BlueprintState | null, to: BlueprintState): Row[] {
  const workflow = (state: BlueprintState | null, id: string) => state?.workflows?.find((w) => w.id === id);
  const table = (state: BlueprintState | null, name: string) => state?.entities?.find((e) => e.name === name);
  const first: Row[] = [];
  const rest: Row[] = [];
  const add = (money: boolean, rows: Row[]) => (money ? first : rest).push(...rows);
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
    const flow = `${w.name} (${w.id})`;
    const step = (id: string) => `${flow}: ${id}`;
    const row = (of: string, setting: string, was: string | null, will: string | null) => ({ of: visible(of), setting, before: was, after: will, whole: true });
    add(money, [
      ...changedSettings(flow, { name: before?.name, trigger: before?.trigger }, { name: after?.name, trigger: after?.trigger }),
      ...w.nodesAdded.flatMap((n) => changedSettings(step(n.id), {}, stepValues(n))),
      ...w.nodesUpdated.flatMap((n) => changedSettings(step(n.id), stepValues(n.before), stepValues(n.after))),
      ...w.nodesRemoved.map((n) => row(step(n.id), "step", visible(n.type), null)),
      ...w.edgesRemoved.map((e) => row(flow, "connection", visible(edgeEnds(e)), null)),
      ...w.edgesAdded.map((e) => row(flow, "connection", null, visible(edgeEnds(e)))),
    ]);
  }
  for (const { name } of [...diff.entities.added, ...diff.entities.updated])
    add(false, changedSettings(name, tableValues(table(from, name)), tableValues(table(to, name)), false));
  const bindings = [
    ...diff.secretRefs.added.map((s) => [undefined, s] as const),
    ...diff.secretRefs.removed.map((s) => [s, undefined] as const),
    ...diff.secretRefs.updated.map((s) => [s.before, s.after] as const),
  ];
  // Which secret goes where; a binding holds names only.
  const boundTo = (s: { targetKind: string; targetId: string; secretName: string; workflowId?: string | undefined } | undefined) =>
    s ? { boundTo: `${s.targetKind} ${s.workflowId ? `${s.workflowId}/` : ""}${s.targetId}: ${s.secretName}` } : {};
  for (const [a, b] of bindings)
    add(
      [a, b].some((s) => s && isMoneyBrick(s.targetId)),
      changedSettings((a ?? b)!.ref, boundTo(a), boundTo(b), false),
    );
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
    ...secrets.map((s) => ({ type: "bind_secret_ref", targetKind: s.targetKind, targetId: s.targetId, secretName: s.secretName, ...ofWorkflow(s) })),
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

/** What an import changes beside the diff's parts: the metadata fields, and the catalog version by value. */
function changedMetadataOf(from: object = {}, to: object = {}): { changedMetadata?: string[] } {
  const [before, after] = [from as Record<string, unknown>, to as Record<string, unknown>];
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort();
  if (changed.length === 0) return {};
  const version = (value: unknown) => (typeof value === "string" ? value : "none");
  return {
    changedMetadata: changed.map((key) => (key === "catalogVersion" ? `catalogVersion (${version(before[key])} to ${version(after[key])})` : key)),
  };
}

/** The part of an import's or a revert's approval summary that says what changes and how risky that is. */
export async function describeChange(
  db: D1Like,
  project: string,
  diff: SemanticDiff,
  from: BlueprintState | null,
  to: BlueprintState,
): Promise<{ changedSettings: ChangedSetting[]; moreChangedSettings?: number; changedMetadata?: string[]; riskReasons: string[] }> {
  const settings = settingsOf(diff, from, to);
  const { reasons } = classifyProposalRisk(opsOf(diff, from, to), { liveProduction: await isLiveInProduction(db, project), currentState: from });
  return {
    changedSettings: settings.slice(0, MAX_SETTINGS).map(({ whole: _whole, ...row }) => row),
    ...(settings.length > MAX_SETTINGS ? { moreChangedSettings: settings.length - MAX_SETTINGS } : {}),
    ...changedMetadataOf(from?.metadata, to.metadata),
    riskReasons: [
      ...reasons,
      ...(settings.every((row) => row.whole) ? [] : ["Changes a value that is not shown in full"]),
      ...(settings.length > MAX_SETTINGS ? ["Changes more settings than can be listed here"] : []),
    ],
  };
}
