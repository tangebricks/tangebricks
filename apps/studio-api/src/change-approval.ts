// What an approval of an import or a revert tells the person who decides: each setting before and after, and the risk,
// found with the rules a proposal is rated by. Values of secrets are never part of it.
import { classifyProposalRisk } from "@tangebricks/blueprint";
import type { BlueprintState, SemanticDiff } from "@tangebricks/blueprint";
import { REDACTED_PLACEHOLDER, redactTelemetryPayload } from "@tangebricks/telemetry";
import type { D1Like } from "@tangebricks/sdk";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";

/** One setting as the approval shows it. A side is null where the setting is not there. */
export interface ChangedSetting {
  of: string;
  setting: string;
  before: string | null;
  after: string | null;
}

const MAX_SETTINGS = 60;
const MAX_VALUE_LENGTH = 300;
const HIDDEN = "a secret value (not shown)";

type Values = Readonly<Record<string, unknown>>;

/** A value as text. One too long to show in full says so, and how long it is. */
function shown(value: unknown): string | null {
  if (value === undefined) return null;
  const text = (typeof value === "string" ? value : JSON.stringify(value)) ?? "null";
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}… (cut, ${text.length} characters in all)` : text;
}

function changedSettings(of: string, before: Values = {}, after: Values = {}): ChangedSetting[] {
  const safe = [before, after].map((values) => redactTelemetryPayload(values) as Values);
  const side = (index: 0 | 1, key: string) => {
    const text = shown(safe[index]?.[key]);
    return text?.includes(REDACTED_PLACEHOLDER) ? HIDDEN : text;
  };
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort()
    .map((key) => ({ of, setting: key, before: side(0, key), after: side(1, key) }));
}

/** A step's own settings and what else it is: its name, kind and place are not settings. */
const stepValues = (node: object): Values => {
  const { id: _id, position: _position, config, params, ...rest } = node as Record<string, unknown>;
  return { ...rest, ...((config ?? {}) as Values), ...((params ?? {}) as Values) };
};

function settingsOf(diff: SemanticDiff, from: BlueprintState | null, to: BlueprintState): ChangedSetting[] {
  const workflow = (state: BlueprintState | null, id: string) => state?.workflows?.find((w) => w.id === id);
  return [
    ...diff.bricks.added.flatMap((b) => changedSettings(b.id, {}, b.config)),
    ...diff.bricks.updated.flatMap((b) => changedSettings(b.id, b.before.config, b.after.config)),
    ...diff.workflows.updated.flatMap((w) => {
      const [before, after] = [workflow(from, w.id), workflow(to, w.id)];
      return [
        ...changedSettings(w.name, { name: before?.name, trigger: before?.trigger }, { name: after?.name, trigger: after?.trigger }),
        ...w.nodesUpdated.flatMap((n) => changedSettings(`${w.name}: ${n.id}`, stepValues(n.before), stepValues(n.after))),
      ];
    }),
  ];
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
    ...(versionBefore !== versionAfter ? [{ type: "set_metadata", metadata: { catalogVersion: versionAfter ?? null } }] : []),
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
    riskReasons: reasons,
  };
}
