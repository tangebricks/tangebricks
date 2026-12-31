import { enabledSchedules } from "@tangebricks/assembler/schedules";
import type { ScheduleSettingCondition } from "@tangebricks/assembler/schedules";
import {
  MONEY_AFFECTING_BRICKS,
  applyOp,
  applyOps,
  buildCatalogNodeRegistry,
  computeReadiness,
  createEmptyBlueprint,
  isMoneyNodeType,
  isTriggerStepType,
  normalizeBlueprintState,
  replayCatalog,
  semanticHash as canonicalSemanticHash,
  withEndedStepKeys,
} from "@tangebricks/blueprint";
import { extractStepExpressionPills, extractTemplatePlaceholders, validateStepExpression } from "@tangebricks/runtime/expressions";
import { triggerOutputFields, triggerOutputShape } from "@tangebricks/sdk";
import type {
  BlueprintMetadata,
  BlueprintState as CanonicalBlueprintState,
  BrickEntry,
  EntityDefinition as CanonicalEntityDefinition,
  InboxRisk,
  Op,
  ProposalRecord,
  ProposalStatus,
  ReadinessResult,
  SecretRef,
  SemanticDiff,
  SettingValue,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTrigger,
} from "@tangebricks/blueprint";
import { RETIRED_BRICKS, retiredManifest } from "./retired-brick.ts";
import catalogDataJson from "./catalog-data.json";
import presetsDataJson from "./presets-data.json";

export { validateStepExpression };
export function semanticHash(state: BlueprintState): string {
  return canonicalSemanticHash(normalizeBlueprintState(state as CanonicalBlueprintState));
}

export type EntityFieldType = "text" | "string" | "number" | "integer" | "boolean" | "enum" | "json" | "datetime" | "relation" | "date" | "money" | "longtext";

interface EntityFieldBase {
  name: string;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  relation?: string;
  default?: string | number | boolean;
}

export type EntityField =
  | (EntityFieldBase & {
      type: "text" | "string" | "json" | "datetime" | "relation";
      maxLength?: number;
    })
  | (EntityFieldBase & {
      type: "number" | "integer";
      min?: number;
      max?: number;
    })
  | (EntityFieldBase & {
      type: "boolean";
    })
  | (EntityFieldBase & {
      type: "enum";
      values: string[];
    })
  | (EntityFieldBase & {
      type: "date";
    })
  | (EntityFieldBase & {
      type: "money";
      currencies: string[];
    })
  | (EntityFieldBase & {
      type: "longtext";
      maxLength?: number;
    });

export interface EntityDefinition extends Omit<CanonicalEntityDefinition, "fields" | "workspaceScoped"> {
  workspaceScoped?: true;
  fields: EntityField[];
}

export interface BlueprintState extends Omit<CanonicalBlueprintState, "metadata" | "entities"> {
  entities: EntityDefinition[];
  metadata?: BlueprintMetadata;
}

export type { InboxRisk, ProposalRecord, ProposalStatus, ReadinessResult, SemanticDiff, WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowTrigger };

export type StudioOrgRole = "owner" | "admin" | "builder" | "viewer";

export type BrickMaturity = "production" | "beta" | "experimental";

type BrickCategory = "identity" | "billing" | "data" | "automation" | "communication" | "ai" | "developer" | "governance";

export type CatalogSettingDefinition =
  | {
      type: "integer";
      min: number;
      max: number;
      default: number;
    }
  | {
      type: "number";
      min?: number;
      max?: number;
      default: number;
    }
  | {
      type: "string";
      minLength?: number;
      maxLength?: number;
      default: string;
    }
  | {
      type: "enum";
      values: string[];
      default: string;
    }
  | {
      type: "boolean";
      default: boolean;
    };

export interface CatalogNodePort {
  id: string;
  label?: string;
  dataType: "string" | "number" | "boolean" | "object" | "array" | "any";
  required?: boolean;
}

export interface CatalogNodeDefinition {
  type: string;
  label: string;
  summary?: string;
  role: "trigger" | "action" | "logic";
  inputs: CatalogNodePort[];
  outputs: CatalogNodePort[];
  config: Record<string, CatalogSettingDefinition>;
  executor: string;
  durable: boolean;
  sideEffects: "none" | "read" | "write";
}

interface CatalogBrickUiSettingMeta {
  widget?: "slider" | "select" | "toggle" | "text" | "secret";
  label?: string;
  helpText?: string;
  help?: string;
}

interface CatalogBrickRoute {
  factory: string;
  mountAt: string;
  options?: Record<string, unknown>;
  guardPaths?: string[];
  guardWith?: string;
}

interface CatalogBrickTriggers {
  /** Story 1.20: `enabledWhen` wires a schedule only while a condition on the brick's settings holds. */
  schedules?: Array<{ id: string; cron: string; handler: string; enabledWhen?: ScheduleSettingCondition }>;
  queues?: Array<{ id: string; handler: string; maxBatch?: number; dlq?: boolean }>;
}

export interface CatalogBrickManifest {
  manifestVersion: 2;
  kind: "brick";
  id: string;
  version: string;
  provides: string[];
  requires: string[];
  migrations: string[];
  routePrefixes: string[];
  npmDependencies: Record<string, string>;
  settings: Record<string, CatalogSettingDefinition>;
  nodes?: CatalogNodeDefinition[];
  ui?: {
    displayName: string;
    category: BrickCategory;
    summary: string;
    maturity?: BrickMaturity;
    maturityReason?: string;
    behaviourTest?: string;
    /** Plain words people search with that the summary may not contain (manifest `ui.keywords`). */
    keywords?: string[];
    derivedTier?: BrickMaturity;
    blockers?: string[];
    evidence?: {
      gitSha?: string;
      runAt?: string;
      assertionCount?: number;
      liveVerifiedAt?: string | null;
      fidelity?: unknown;
    };
    settings?: Record<string, CatalogBrickUiSettingMeta>;
  };
  triggers?: CatalogBrickTriggers;
  conflicts?: Array<{ brick: string; reason: string }>;
  bindings?: string[] | Record<string, string>;
  /** A name, or { name, optional, generate } (story 1.19): see brickSecretNames. */
  secrets?: Array<string | { name: string; optional?: true; generate?: "random-32-bytes" }>;
  globalTables?: Array<{ table: string; reason: string }>;
  /** The tables the brick keeps per workspace (manifest `workspaceData`); the turn-on sheet lists them. */
  workspaceData?: { tables?: Array<{ table: string }> };
  worker: {
    package: string;
    guard?: { export: string; capability: string };
    routes: CatalogBrickRoute[];
  };
}

interface CatalogNodePackManifest {
  manifestVersion: 2;
  kind: "node-pack";
  id: string;
  version: string;
  package: string;
  ui: {
    displayName: string;
    category: BrickCategory;
    summary: string;
    maturity: BrickMaturity;
    maturityReason?: string;
    behaviourTest?: string;
    derivedTier?: BrickMaturity;
    blockers?: string[];
    evidence?: {
      gitSha?: string;
      runAt?: string;
      assertionCount?: number;
      liveVerifiedAt?: string | null;
      fidelity?: unknown;
    };
  };
  nodes: CatalogNodeDefinition[];
}

export interface AuthorAttribution {
  type: "human" | "agent";
  id: string;
  client?: string;
  onBehalfOf?: string;
}

export interface RevisionSummary {
  revision: number;
  parentRevision: number | null;
  author: AuthorAttribution;
  summary: string | null;
  semanticHash: string;
  createdAt: string;
  ops?: Array<Record<string, unknown>>;
  inverseOps?: Array<Record<string, unknown>>;
}

/** The terms of the people who run this Studio, where they set them. */
export interface StudioTerms {
  url: string;
  version: string;
  leastAge?: number;
  privacyUrl?: string;
}

export interface StudioUser {
  id: string;
  email: string;
  name: string;
  /** This Studio needs a confirmed address, and this one is not confirmed yet. */
  confirmEmail?: boolean;
  /** They have not accepted these terms yet, so the server refuses their changes. */
  acceptTerms?: StudioTerms;
  /** An operator suspended this person; `contact` says how to ask about it, if the Studio has that set. */
  suspended?: { contact: string | null };
  /** Their organizations that are suspended; `orgs` holds the others. */
  suspendedOrgs?: Array<{ id: string; name: string }>;
  suspendedOrgsContact?: string | null;
}

export interface StudioOrg {
  id: string;
  slug: string;
  name: string;
  role: StudioOrgRole;
  createdAt?: string;
}

export interface StudioProjectSummary {
  project: string;
  orgId: string;
  revision: number;
  semanticHash: string;
  updatedAt: string;
  /** Story 11.17: the name people read (plain text; null or absent: none, the slug is shown). */
  displayName?: string | null;
}

/**
 * Story 11.17: what a project is called on screen: its display name, else its slug. Story 12.15: between the two, the
 * name its blueprint carries (`metadata.displayName`, a template's name), when the caller has the loaded blueprint.
 */
export function projectLabel(project: Pick<StudioProjectSummary, "project" | "displayName">, blueprintName?: string | null): string {
  if (project.displayName?.trim()) return project.displayName;
  return blueprintName?.trim() ? blueprintName.trim() : project.project;
}

export type StudioNavTab =
  "overview" | "bricks" | "data" | "workflows" | "inbox" | "connections" | "history" | "deploys" | "monitor" | "agents" | "settings" | "connected" | "projects";
/** Story 7.9: what the environment chip and the offline banner say (sync-status.ts derives it). */
export type SyncStatus = "Saved" | "Saving" | "Offline";

export type StudioSecretKind = "api_key" | "webhook_secret" | "brick_secret" | "oauth2";
export type StudioSecretStatus = "valid" | "connected" | "expired" | "revoked" | "error" | "missing";

export interface StudioSecretUsedByTarget {
  targetKind: "brick" | "node" | "connection";
  targetId: string;
  secretName: string;
  /** The step's workflow, when known: two workflows can each have a step of the same id. */
  workflowId?: string;
}

export interface StudioSecretMetadata {
  id: string;
  ref: string;
  kind: StudioSecretKind;
  label: string;
  appOrBrick: string;
  /** The app a connection belongs to, as the connections API names it (the secrets API calls it `appOrBrick`). */
  app?: string;
  envScope: string;
  keyHint: string;
  status: StudioSecretStatus;
  usedBy: StudioSecretUsedByTarget[];
  authType?: string;
  scopes?: string[];
  expiresAt?: string | null;
  lastCheckedAt?: string | null;
  createdBy?: string;
  updatedAt: string;
  /** Why the key has to be saved again: the project's API now has another address than the one it was saved for. */
  saveAgain?: string | null;
  /** When a provider sign-in last completed (OAuth connections only; set by the OAuth callback alone). */
  authorizedAt?: string | null;
}

export interface StudioConnectionRequest {
  requestId: string;
  projectId?: string;
  app: string;
  reason: string;
  scopes: string[];
  suggestedRef: string;
  connectUrl: string;
  status: "pending" | "completed" | "dismissed";
  requestedBy: string;
  createdAt: string;
}

export interface CatalogIntegrationManifest {
  manifestVersion: 2;
  kind: "integration";
  app: string;
  version: string;
  ui: {
    displayName?: string;
    title?: string;
    category?: string;
    summary?: string;
    description?: string;
    icon?: string;
    docsUrl?: string;
    maturity: BrickMaturity;
    maturityReason?: string;
    derivedTier?: BrickMaturity;
    blockers?: string[];
    evidence?: {
      gitSha?: string;
      runAt?: string;
      assertionCount?: number;
      liveVerifiedAt?: string | null;
      fidelity?: unknown;
    };
  };
  auth: {
    type: "oauth2" | "apiKey" | "api_key" | "basic" | "bearer" | "hmac_webhook_only" | "none";
    authorizeUrl?: string;
    tokenUrl?: string;
    scopes?: string[];
    oauth2?: {
      authorizeUrl: string;
      tokenUrl: string;
      scopes: string[];
      pkce?: boolean;
      extraAuthorizeParams?: Record<string, string>;
    };
    apiKey?: {
      in: "header" | "query";
      name: string;
      prefix?: string;
    };
  };
  baseUrl: string;
  operations: Array<{
    operationId?: string;
    id?: string;
    label?: string;
    title?: string;
    category?: string;
    summary?: string;
    description?: string;
    method: string;
    path: string;
    inputs?: CatalogNodePort[];
    outputs?: CatalogNodePort[];
    config?: Record<string, CatalogSettingDefinition>;
    sideEffects?: "none" | "read" | "write";
    durable?: boolean;
  }>;
  triggers?: Array<{
    id: string;
    label?: string;
    title?: string;
    category?: string;
    summary?: string;
    description?: string;
    verifier?: string;
    verification?: {
      scheme: "hmac-sha256" | "stripe-signature" | "shared-secret";
      header: string;
      secretKey: string;
    };
    dedupIdPath?: string;
    outputs: CatalogNodePort[];
  }>;
}

export interface StudioSelection {
  kind: "brick" | "entity" | "workflow" | "node" | "revision";
  id: string;
  workflowId?: string;
}

export interface PresenceMember {
  id: string;
  label: string;
  kind: "human" | "agent";
  client?: string;
}

export interface AffectedObjectTarget {
  kind: "brick" | "entity" | "workflow" | "node";
  id: string;
  workflowId?: string;
  label: string;
}

export interface SemanticDiffPayload {
  project: string;
  fromRevision: number;
  toRevision: number;
  fromSemanticHash?: string;
  toSemanticHash?: string;
  diff: SemanticDiff;
}

/** The names of a brick's declared secrets, whether written as a name or as { name, optional, generate } (story 1.19). */
export function brickSecretNames(manifest: Pick<CatalogBrickManifest, "secrets"> | undefined | null): string[] {
  return (manifest?.secrets ?? []).map((s) => (typeof s === "string" ? s : s.name));
}

export const DEFAULT_CATALOG: Record<string, CatalogBrickManifest> = (catalogDataJson as unknown as { bricks: Record<string, CatalogBrickManifest> }).bricks;

const DEFAULT_NODE_PACKS: Record<string, { manifest: CatalogNodePackManifest }> =
  (
    catalogDataJson as unknown as {
      nodePacks?: Record<string, { manifest: CatalogNodePackManifest }>;
    }
  ).nodePacks ?? {};

export const DEFAULT_INTEGRATIONS: Record<string, { manifest: CatalogIntegrationManifest; nodes?: CatalogNodeDefinition[] }> =
  (
    catalogDataJson as unknown as {
      integrations?: Record<string, { manifest: CatalogIntegrationManifest; nodes?: CatalogNodeDefinition[] }>;
    }
  ).integrations ?? {};

/** Story 6.13: one project's imported integrations as BlueprintState holds them (`state.integrations`), by app. */
type ProjectIntegrationRecords = Readonly<Record<string, { manifest: unknown }>> | null | undefined;

type IntegrationSource = { manifest: CatalogIntegrationManifest; nodes?: CatalogNodeDefinition[]; imported?: boolean };

interface ImportedManifestShape {
  app: string;
  operations: Array<{
    operationId: string;
    label?: string;
    summary?: string;
    method: string;
    path: string;
    sideEffects?: "none" | "read" | "write";
    params?: Array<{ name: string; description?: string; dataType: CatalogNodePort["dataType"]; required?: boolean }>;
    body?: { fields?: Array<{ name: string; description?: string; dataType: CatalogNodePort["dataType"]; required?: boolean }>; root?: unknown };
    response?: { outputs?: Array<{ id: string; label?: string; dataType: CatalogNodePort["dataType"]; required?: boolean }> };
  }>;
}

/** The workflow nodes of an imported integration (`int:<app>.<operationId>`), with the ports the runtime projects. */
function projectImportedIntegrationNodes(manifest: unknown): CatalogNodeDefinition[] {
  const m = manifest as ImportedManifestShape;
  return (m.operations ?? []).map((op) => {
    const inputs: CatalogNodePort[] = [];
    const seen = new Set<string>();
    for (const f of [...(op.params ?? []), ...(op.body?.fields ?? [])]) {
      if (seen.has(f.name)) continue;
      seen.add(f.name);
      inputs.push({ id: f.name, label: f.description ?? f.name, dataType: f.dataType, ...(f.required !== undefined ? { required: f.required } : {}) });
    }
    if (!seen.has("in")) inputs.push({ id: "in", label: "Input", dataType: "any" });
    const outputs: CatalogNodePort[] = [...(op.response?.outputs ?? [])].map((o) => ({
      id: o.id,
      ...(o.label ? { label: o.label } : {}),
      dataType: o.dataType,
    }));
    for (const [id, label, dataType] of [
      ["out", "Output", "object"],
      ["status", "Status", "number"],
      ["body", "Body", "any"],
    ] as const) {
      if (!outputs.some((o) => o.id === id)) outputs.push({ id, label, dataType });
    }
    return {
      type: `int:${m.app}.${op.operationId}`,
      label: op.label ?? op.operationId,
      summary: op.summary ?? op.label ?? op.operationId,
      role: "action" as const,
      inputs,
      outputs,
      config: {},
      executor: "integration.operation",
      durable: true,
      sideEffects: op.sideEffects ?? (op.method === "GET" ? "read" : "write"),
    };
  });
}

/** The shipped integrations plus (story 6.13) the current project's imported ones, marked `imported`. */
function integrationSources(projectIntegrations?: ProjectIntegrationRecords): IntegrationSource[] {
  const sources: IntegrationSource[] = Object.values(DEFAULT_INTEGRATIONS);
  for (const [app, record] of Object.entries(projectIntegrations ?? {})) {
    if (DEFAULT_INTEGRATIONS[app] || !record?.manifest) continue;
    sources.push({ manifest: record.manifest as CatalogIntegrationManifest, nodes: projectImportedIntegrationNodes(record.manifest), imported: true });
  }
  return sources;
}

const DEFAULT_CATALOG_VERSION: string = (catalogDataJson as unknown as { catalogVersion?: string }).catalogVersion ?? "";

type BlueprintCatalogInput = Parameters<typeof computeReadiness>[1];
type BlueprintNodeRegistryInput = NonNullable<Parameters<typeof computeReadiness>[2]>;

export function toBlueprintCatalog(catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG): BlueprintCatalogInput {
  return {
    ...(DEFAULT_CATALOG_VERSION ? { catalogVersion: DEFAULT_CATALOG_VERSION } : {}),
    bricks: Object.fromEntries(
      Object.entries(catalog).map(([id, manifest]) => [
        id,
        {
          manifest: {
            ...manifest,
            provides: manifest.provides ?? [],
            requires: manifest.requires ?? [],
            migrations: manifest.migrations ?? [],
            routePrefixes: manifest.routePrefixes ?? [],
            npmDependencies: manifest.npmDependencies ?? {},
            settings: manifest.settings ?? {},
            nodes: manifest.nodes ?? [],
            worker: {
              ...manifest.worker,
              routes: (manifest.worker?.routes ?? []).map((route) => ({
                ...route,
                options: route.options ?? {},
                guardPaths: route.guardPaths ?? [],
              })),
            },
          } as unknown as BlueprintCatalogInput["bricks"][string]["manifest"],
          files: Object.fromEntries((manifest.migrations ?? []).map((m) => [m, "-- migration\n"])),
        },
      ]),
    ),
    nodePacks: DEFAULT_NODE_PACKS as unknown as BlueprintCatalogInput["nodePacks"],
    integrations: DEFAULT_INTEGRATIONS as unknown as BlueprintCatalogInput["integrations"],
    retired: RETIRED_BRICKS,
  } as BlueprintCatalogInput;
}

const permissiveConfigSchema = {
  safeParse: (data: unknown) => ({ success: true as const, data }),
};

const BASE_CATALOG_NODE_REGISTRY = buildCatalogNodeRegistry(toBlueprintCatalog(DEFAULT_CATALOG));

const STUDIO_NODE_REGISTRY: BlueprintNodeRegistryInput = {
  has: (type: string) => BASE_CATALOG_NODE_REGISTRY.has(type) || type.includes(".") || type === "trigger",
  get: (type: string) => {
    const catalogMatch = BASE_CATALOG_NODE_REGISTRY.get(type);
    if (catalogMatch) {
      return catalogMatch;
    }
    const isTrigger = type.startsWith("trigger.") || type.endsWith(".trigger") || type === "trigger";
    const isTransform = type.startsWith("transform.");
    return {
      type,
      category: isTrigger ? "trigger" : isTransform ? "transform" : "action",
      inputs: isTrigger ? [] : [{ id: "in", dataType: "any" }],
      outputs: [{ id: "out", dataType: "any" }],
      configSchema: permissiveConfigSchema,
      secrets: [],
    } as unknown as NonNullable<ReturnType<BlueprintNodeRegistryInput["get"]>>;
  },
  entries: () => BASE_CATALOG_NODE_REGISTRY.entries(),
  keys: () => BASE_CATALOG_NODE_REGISTRY.keys(),
  values: () => BASE_CATALOG_NODE_REGISTRY.values(),
  forEach: (cb, thisArg) => BASE_CATALOG_NODE_REGISTRY.forEach(cb, thisArg),
  size: BASE_CATALOG_NODE_REGISTRY.size,
  [Symbol.iterator]: () => BASE_CATALOG_NODE_REGISTRY[Symbol.iterator](),
};

export const createEmptyBlueprintState = createEmptyBlueprint;

export function computeStudioReadiness(state: BlueprintState, catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG): ReadinessResult {
  const canonical = normalizeBlueprintState(state as CanonicalBlueprintState);
  return computeReadiness(canonical, toBlueprintCatalog(catalog), STUDIO_NODE_REGISTRY);
}

interface StudioOpsOptions {
  /** The ops are stored history, so a brick retired since they were made is taken as it was (story 14.5). */
  replay?: boolean;
}

export function applyStudioOps(
  baseState: BlueprintState,
  ops: ReadonlyArray<Record<string, unknown>>,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  { replay = false }: StudioOpsOptions = {},
): BlueprintState {
  const bpCatalog = replay ? replayCatalog(toBlueprintCatalog(catalog)) : toBlueprintCatalog(catalog);
  const canonicalBase = normalizeBlueprintState(baseState as CanonicalBlueprintState);
  const normalizedOps: Array<Record<string, unknown> & { opId: string }> = ops.map((rawOp, idx) => ({
    ...rawOp,
    opId: typeof rawOp.opId === "string" && rawOp.opId.trim().length > 0 ? rawOp.opId : `studio-op-${idx + 1}`,
  }));

  const batchResult = applyOps(canonicalBase, normalizedOps, bpCatalog, STUDIO_NODE_REGISTRY);
  if (batchResult.ok) {
    return batchResult.state;
  }

  let current = canonicalBase;
  for (const op of normalizedOps) {
    if (op.type === "add_node" && typeof op.workflowId === "string" && op.workflowId.length > 0 && !current.workflows.some((w) => w.id === op.workflowId)) {
      const initWf = applyOp(
        current,
        {
          opId: `${op.opId}:init-wf`,
          type: "add_workflow",
          workflow: {
            id: op.workflowId,
            name: op.workflowId,
            nodes: [],
            edges: [],
          },
        },
        bpCatalog,
        STUDIO_NODE_REGISTRY,
      );
      if (initWf.ok) {
        current = initWf.state;
      }
    }
    const step = applyOp(current, op, bpCatalog, STUDIO_NODE_REGISTRY);
    if (step.ok) {
      current = step.state;
    }
  }
  return current;
}

interface RawPreset {
  project: string;
  identity?: string;
  bricks: Array<string | { id: string; config?: Record<string, SettingValue> }>;
  entities?: EntityDefinition[];
  workflows?: WorkflowDefinition[];
  secretRefs?: SecretRef[];
  metadata?: BlueprintMetadata;
}

function normalizePresetToBlueprint(raw: RawPreset): BlueprintState {
  const bricks: BrickEntry[] = raw.bricks.map((entry) =>
    typeof entry === "string" ? { id: entry, config: {} } : { id: entry.id, config: entry.config ?? {} },
  );
  const entities: EntityDefinition[] = (raw.entities ?? []).map((ent) => ({
    name: ent.name,
    workspaceScoped: true,
    fields: ent.fields.map((f) => {
      if (f.type === "text") {
        return {
          ...f,
          required: f.required ?? false,
          maxLength: f.maxLength ?? 500,
        };
      }
      return {
        ...f,
        required: f.required ?? false,
      };
    }),
  }));
  const layoutFromNodes: Record<string, { x: number; y: number }> = {};
  for (const wf of raw.workflows ?? []) {
    for (const node of wf.nodes ?? []) {
      if (node.position) {
        layoutFromNodes[node.id] = { x: node.position.x, y: node.position.y };
      }
    }
  }
  const mergedLayout = {
    ...layoutFromNodes,
    ...raw.metadata?.layout,
  };
  return {
    schemaVersion: 2,
    project: raw.project,
    identity: raw.identity ?? "stub",
    bricks,
    entities,
    workflows: raw.workflows ?? [],
    secretRefs: raw.secretRefs ?? [],
    ...(raw.metadata || Object.keys(mergedLayout).length > 0
      ? {
          metadata: {
            ...raw.metadata,
            ...(Object.keys(mergedLayout).length > 0 ? { layout: mergedLayout } : {}),
          },
        }
      : {}),
  };
}

export const PRESET_BLUEPRINTS: Record<string, BlueprintState> = Object.fromEntries(
  Object.entries(presetsDataJson as unknown as Record<string, RawPreset>).map(([name, raw]) => [name, normalizePresetToBlueprint(raw)]),
);

export function formatAuthorBadge(author: AuthorAttribution): {
  isAgent: boolean;
  agentTag: string | null;
  badgeText: string;
  displayName: string;
} {
  if (author.type === "agent") {
    const rawClient = (author.client ?? author.id).replace(/^agent:/, "");
    const agentTag = `agent:${rawClient}`;
    return {
      isAgent: true,
      agentTag,
      badgeText: `🤖 ${agentTag}`,
      displayName: agentTag,
    };
  }
  return {
    isAgent: false,
    agentTag: null,
    badgeText: `👤 human:${author.id}`,
    displayName: author.id,
  };
}

export function extractAffectedTargets(rev: RevisionSummary): AffectedObjectTarget[] {
  const targets: AffectedObjectTarget[] = [];
  const seen = new Set<string>();

  const pushTarget = (target: AffectedObjectTarget) => {
    const key = `${target.kind}:${target.workflowId ?? ""}:${target.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(target);
    }
  };

  for (const rawOp of rev.ops ?? []) {
    const type = String(rawOp.type ?? "");
    switch (type) {
      case "enable_brick":
      case "configure_brick":
      case "remove_brick": {
        const brickId = typeof rawOp.brickId === "string" ? rawOp.brickId : "";
        if (brickId) {
          pushTarget({ kind: "brick", id: brickId, label: brickId });
        }
        break;
      }
      case "set_identity": {
        const identity = typeof rawOp.identity === "string" ? rawOp.identity : "";
        if (identity && identity !== "stub") {
          pushTarget({ kind: "brick", id: identity, label: identity });
        }
        break;
      }
      case "add_entity":
      case "update_entity": {
        const ent = rawOp.entity as { name?: string } | undefined;
        if (ent?.name) {
          pushTarget({ kind: "entity", id: ent.name, label: ent.name });
        }
        break;
      }
      case "remove_entity": {
        const name = typeof rawOp.name === "string" ? rawOp.name : "";
        if (name) {
          pushTarget({ kind: "entity", id: name, label: name });
        }
        break;
      }
      case "add_workflow": {
        const wf = rawOp.workflow as { id?: string; nodes?: Array<{ id?: string; label?: string }> } | undefined;
        if (wf?.id) {
          pushTarget({ kind: "workflow", id: wf.id, label: wf.id });
          for (const node of wf.nodes ?? []) {
            if (node.id) {
              pushTarget({
                kind: "node",
                id: node.id,
                workflowId: wf.id,
                label: node.id,
              });
            }
          }
        }
        break;
      }
      case "remove_workflow":
      case "rename_workflow":
      case "set_workflow_trigger": {
        const workflowId = typeof rawOp.workflowId === "string" ? rawOp.workflowId : "";
        if (workflowId) {
          pushTarget({ kind: "workflow", id: workflowId, label: workflowId });
        }
        break;
      }
      case "add_node": {
        const workflowId = typeof rawOp.workflowId === "string" ? rawOp.workflowId : undefined;
        const node = rawOp.node as { id?: string; label?: string } | undefined;
        if (node?.id) {
          pushTarget({
            kind: "node",
            id: node.id,
            workflowId,
            label: node.id,
          });
        }
        break;
      }
      case "update_node":
      case "remove_node": {
        const workflowId = typeof rawOp.workflowId === "string" ? rawOp.workflowId : undefined;
        const nodeId = typeof rawOp.nodeId === "string" ? rawOp.nodeId : "";
        if (nodeId) {
          pushTarget({
            kind: "node",
            id: nodeId,
            workflowId,
            label: nodeId,
          });
        }
        break;
      }
      case "connect_edges": {
        const workflowId = typeof rawOp.workflowId === "string" ? rawOp.workflowId : undefined;
        const edges = Array.isArray(rawOp.edges) ? (rawOp.edges as Array<{ source?: string; target?: string }>) : [];
        for (const edge of edges) {
          if (edge.source) {
            pushTarget({
              kind: "node",
              id: edge.source,
              workflowId,
              label: edge.source,
            });
          }
          if (edge.target) {
            pushTarget({
              kind: "node",
              id: edge.target,
              workflowId,
              label: edge.target,
            });
          }
        }
        break;
      }
      case "disconnect_edge": {
        const workflowId = typeof rawOp.workflowId === "string" ? rawOp.workflowId : "";
        if (workflowId) {
          pushTarget({ kind: "workflow", id: workflowId, label: workflowId });
        }
        break;
      }
      case "bind_secret_ref": {
        if (rawOp.targetKind === "brick" && typeof rawOp.targetId === "string") {
          pushTarget({
            kind: "brick",
            id: rawOp.targetId,
            label: rawOp.targetId,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return targets;
}

export function formatRoleLabel(role: StudioOrgRole): "Owner" | "Admin" | "Builder" | "Viewer" {
  switch (role) {
    case "owner":
      return "Owner";
    case "admin":
      return "Admin";
    case "builder":
      return "Builder";
    case "viewer":
      return "Viewer";
  }
}

/** `config` is the brick's config in the blueprint; a schedule counts only if the assembler would wire it (story 1.20). */
export function hasSchedulingOrQueueTriggers(manifest: CatalogBrickManifest, config: Readonly<Record<string, unknown>> = {}): boolean {
  const hasSchedules = enabledSchedules(manifest, config).length > 0;
  const hasQueues = (manifest.triggers?.queues?.length ?? 0) > 0;
  if (hasSchedules || hasQueues) {
    return true;
  }
  return manifest.id === "cron-alarms" || manifest.id === "queue-jobs" || manifest.id === "workflow-dag";
}

export function takesEntitiesInManifest(manifest: CatalogBrickManifest): boolean {
  return manifest.worker.routes.some((route) =>
    Object.values(route.options ?? {}).some((val) => typeof val === "object" && val !== null && "$entities" in val),
  );
}

/** The route prefixes the catalog's bricks serve (`/api/<prefix>`), which a table's name can't take. */
export function getReservedEntityRoutePrefixes(catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG): Set<string> {
  const reserved = new Set<string>();
  for (const manifest of Object.values(catalog)) {
    for (const prefix of manifest.routePrefixes ?? []) {
      reserved.add(prefix);
    }
  }
  return reserved;
}

interface BrickEnableConflict {
  brickA: string;
  brickB: string;
  reason: string;
}

export interface BrickEnablePreview {
  brickId: string;
  manifest: CatalogBrickManifest;
  alreadyEnabled: boolean;
  missingProviders: Array<{
    brickId: string;
    displayName: string;
    providesCapability: string;
  }>;
  conflicts: BrickEnableConflict[];
  adds: {
    migrations: string[];
    routes: string[];
    nodes: Array<{ type: string; label: string; role: "trigger" | "action" | "logic" }>;
    /** Story 10.2: the tables the brick creates (its workspace tables, then its global ones). */
    tables: string[];
  };
  isExperimental: boolean;
  maturityReason?: string;
  /**
   * Story 10.2: the bricks this turn-on would turn on (needed bricks and the brick) that move money, by the one list in
   * packages/blueprint (AD-9). Studio only shows it; studio-api's AD-V8 gate decides what an agent may apply.
   */
  moneyBricks: string[];
  /** Story 10.2: the bricks this turn-on would turn on (needed bricks and the brick) that are experimental. */
  experimentalBricks: string[];
}

const PREFERRED_CAPABILITY_PROVIDER: Record<string, string> = {
  "workspace-context": "multi-workspace",
  "user-identity": "core-auth",
  "dynamic-entities": "dynamic-entities",
};

export function computeBrickEnablePreview(
  brickId: string,
  state: BlueprintState | null,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
): BrickEnablePreview | null {
  const manifest = catalog[brickId];
  if (!manifest) return null;

  const enabledIds = new Set((state?.bricks ?? []).map((b) => b.id));
  const alreadyEnabled = enabledIds.has(brickId);

  const providedCapabilities = new Map<string, string>();
  for (const enabledId of enabledIds) {
    const m = catalog[enabledId];
    if (!m) continue;
    for (const cap of m.provides ?? []) {
      if (!providedCapabilities.has(cap)) {
        providedCapabilities.set(cap, enabledId);
      }
    }
  }
  for (const cap of manifest.provides ?? []) {
    if (!providedCapabilities.has(cap)) {
      providedCapabilities.set(cap, brickId);
    }
  }

  const missingProviders: Array<{
    brickId: string;
    displayName: string;
    providesCapability: string;
  }> = [];
  const plannedIds = new Set<string>([...enabledIds, brickId]);

  const resolveRequirementsFor = (targetManifest: CatalogBrickManifest) => {
    for (const reqCap of targetManifest.requires ?? []) {
      if (providedCapabilities.has(reqCap)) continue;

      const preferredId = PREFERRED_CAPABILITY_PROVIDER[reqCap];
      let chosenProvider: CatalogBrickManifest | undefined = preferredId && catalog[preferredId]?.provides.includes(reqCap) ? catalog[preferredId] : undefined;

      if (!chosenProvider) {
        const candidates = Object.values(catalog)
          .filter((c) => c.provides.includes(reqCap))
          .sort((a, b) => a.id.localeCompare(b.id));
        chosenProvider = candidates.find((c) => (c.ui?.maturity ?? "production") === "production") ?? candidates[0];
      }

      if (chosenProvider && !plannedIds.has(chosenProvider.id)) {
        plannedIds.add(chosenProvider.id);
        for (const cap of chosenProvider.provides) {
          if (!providedCapabilities.has(cap)) {
            providedCapabilities.set(cap, chosenProvider.id);
          }
        }
        resolveRequirementsFor(chosenProvider);
        missingProviders.push({
          brickId: chosenProvider.id,
          displayName: chosenProvider.ui?.displayName ?? chosenProvider.id,
          providesCapability: reqCap,
        });
      }
    }
  };

  resolveRequirementsFor(manifest);

  const conflicts: BrickEnableConflict[] = [];
  const seenPairs = new Set<string>();
  const recordConflict = (a: string, b: string, reason: string) => {
    const [first, second] = [a, b].sort() as [string, string];
    const key = `${first}\0${second}`;
    if (!seenPairs.has(key)) {
      seenPairs.add(key);
      conflicts.push({ brickA: first, brickB: second, reason });
    }
  };

  const candidateBatchIds = [...missingProviders.map((p) => p.brickId), brickId];
  const allActiveAfterEnable = new Set<string>([...enabledIds, ...candidateBatchIds]);

  for (const candidateId of candidateBatchIds) {
    const candidateManifest = catalog[candidateId];
    if (!candidateManifest) continue;
    for (const c of candidateManifest.conflicts ?? []) {
      if (c.brick !== candidateId && allActiveAfterEnable.has(c.brick)) {
        recordConflict(candidateId, c.brick, c.reason);
      }
    }
    for (const otherId of allActiveAfterEnable) {
      if (otherId === candidateId) continue;
      const otherManifest = catalog[otherId];
      for (const c of otherManifest?.conflicts ?? []) {
        if (c.brick === candidateId) {
          recordConflict(candidateId, otherId, c.reason);
        }
      }
      // Also check duplicate capability providers (which readiness flags as DUPLICATE_CAPABILITY_PROVIDER)
      for (const cap of candidateManifest.provides ?? []) {
        if (otherManifest?.provides.includes(cap)) {
          recordConflict(candidateId, otherId, `Both bricks provide capability "${cap}" (enable only one)`);
        }
      }
    }
  }

  return {
    brickId,
    manifest,
    alreadyEnabled,
    missingProviders,
    conflicts,
    adds: {
      migrations: [...(manifest.migrations ?? [])],
      routes: brickRoutes(manifest),
      nodes: (manifest.nodes ?? []).map((n) => ({
        type: n.type,
        label: n.label,
        role: n.role,
      })),
      tables: brickTables(manifest),
    },
    isExperimental: (manifest.ui?.maturity ?? "production") === "experimental",
    maturityReason: manifest.ui?.maturityReason,
    moneyBricks: candidateBatchIds.filter((id) => (MONEY_AFFECTING_BRICKS as readonly string[]).includes(id)),
    experimentalBricks: candidateBatchIds.filter((id) => catalog[id]?.ui?.maturity === "experimental"),
  };
}

export interface BrickDisableImpact {
  brickId: string;
  manifest: CatalogBrickManifest;
  /**
   * Every brick on that stops working without this one: those that need one of its capabilities, then (story 10.3)
   * those that need a capability of a brick turned off with it. Each brick once, deepest first, so removing them in this
   * order and the brick last undoes in the reverse order, providers back before the bricks that need them.
   */
  dependentBricks: Array<{
    brickId: string;
    displayName: string;
    requiredCapability: string;
    /** 1 for a brick that needs this one directly, 2 for one that needs such a brick, and so on. */
    depth: number;
  }>;
  /** The workflows holding a step of any brick this turns off; the steps stay and stop working. */
  dependentWorkflows: Array<{
    workflowId: string;
    workflowName: string;
    nodeIds: string[];
    /** Story 10.3: those steps' labels (else their type), in the workflow's order. */
    steps: string[];
    /** Story 10.3: true when the workflow holds a money step. */
    movesMoney: boolean;
  }>;
  /** Story 10.3: what the bricks turned off take away: their routes, workflow steps and tables. */
  removes: {
    routes: string[];
    nodes: Array<{ type: string; label: string; role: "trigger" | "action" | "logic" }>;
    tables: string[];
  };
  /** Story 10.3: the bricks this turns off that move money, by the one list in packages/blueprint (AD-9). */
  moneyBricks: string[];
}

/** The routes a brick mounts and the tables it creates (the turn-on preview's "What it adds", the turn-off's "What is removed"). */
function brickRoutes(manifest: CatalogBrickManifest): string[] {
  return (manifest.routePrefixes ?? []).map((p) => `/api/${p}`);
}

function brickTables(manifest: CatalogBrickManifest): string[] {
  return [...new Set([...(manifest.workspaceData?.tables ?? []).map((t) => t.table), ...(manifest.globalTables ?? []).map((t) => t.table)])];
}

/**
 * A capability without its version ("oidc-verifier@^1.0.0" -> "oidc-verifier"). Story 10.3: the turn-off impact
 * matches requirements to providers by name and ignores versions on purpose, as readiness and the assembler compare
 * capability names, so a brick needing "oidc-verifier@^1.0.0" is a dependent of one providing "oidc-verifier@1.0.0".
 */
const capabilityName = (cap: string) => (cap.includes("@") ? cap.slice(0, cap.indexOf("@")) : cap);

export function computeBrickDisableImpact(
  brickId: string,
  state: BlueprintState | null,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
): BrickDisableImpact | null {
  // Story 14.5: a retired brick has no entry, but a project that still lists it can turn it off.
  const manifest = catalog[brickId] ?? retiredManifest(brickId);
  if (!manifest) return null;

  const enabledIds = [...new Set((state?.bricks ?? []).map((b) => b.id))];
  const removed = new Set<string>([brickId]);
  const dependentBricks: BrickDisableImpact["dependentBricks"] = [];

  // Story 10.3: rounds until nothing more breaks. A brick breaks when it needs a capability that no brick left on
  // provides; a brick turned off in one round can break more bricks in the next.
  for (let depth = 1; ; depth += 1) {
    const remainingCapabilities = new Set<string>();
    for (const id of enabledIds) {
      if (removed.has(id)) continue;
      for (const cap of catalog[id]?.provides ?? []) remainingCapabilities.add(capabilityName(cap));
    }
    const removedCapabilities = new Set<string>();
    for (const id of removed) for (const cap of catalog[id]?.provides ?? []) removedCapabilities.add(capabilityName(cap));

    const broken: BrickDisableImpact["dependentBricks"] = [];
    for (const id of enabledIds) {
      if (removed.has(id)) continue;
      const m = catalog[id];
      if (!m) continue;
      const need = (m.requires ?? []).map(capabilityName).find((req) => removedCapabilities.has(req) && !remainingCapabilities.has(req));
      if (need) broken.push({ brickId: id, displayName: m.ui?.displayName ?? id, requiredCapability: need, depth });
    }
    if (broken.length === 0) break;
    for (const b of broken) removed.add(b.brickId);
    dependentBricks.push(...broken);
  }
  dependentBricks.sort((a, b) => b.depth - a.depth);

  const removedManifests = [...removed].map((id) => catalog[id]).filter((m): m is CatalogBrickManifest => Boolean(m));
  const removedNodeTypes = new Set(removedManifests.flatMap((m) => (m.nodes ?? []).map((n) => n.type)));
  const usesRemoved = (type: string) => removedNodeTypes.has(type) || [...removed].some((id) => type.startsWith(`${id}.`));

  const dependentWorkflows: BrickDisableImpact["dependentWorkflows"] = [];
  for (const wf of state?.workflows ?? []) {
    const matchingNodes = wf.nodes.filter((n) => usesRemoved(n.type));
    if (matchingNodes.length > 0) {
      dependentWorkflows.push({
        workflowId: wf.id,
        workflowName: wf.name,
        nodeIds: matchingNodes.map((n) => n.id),
        steps: matchingNodes.map((n) => (typeof n.label === "string" && n.label.trim() ? n.label.trim() : n.type)),
        movesMoney: wf.nodes.some((n) => isMoneyNodeType(n.type)),
      });
    }
  }

  return {
    brickId,
    manifest,
    dependentBricks,
    dependentWorkflows,
    removes: {
      routes: [...new Set(removedManifests.flatMap(brickRoutes))],
      nodes: removedManifests.flatMap((m) => (m.nodes ?? []).map((n) => ({ type: n.type, label: n.label, role: n.role }))),
      tables: [...new Set(removedManifests.flatMap(brickTables))],
    },
    moneyBricks: [...removed].filter((id) => (MONEY_AFFECTING_BRICKS as readonly string[]).includes(id)),
  };
}

function validateBrickSettingValue(
  key: string,
  rawValue: unknown,
  def: CatalogSettingDefinition,
): { ok: true; value: SettingValue } | { ok: false; error: string } {
  switch (def.type) {
    case "integer": {
      if (rawValue === "" || rawValue === null || rawValue === undefined) {
        return { ok: false, error: `${key} is required (integer ${def.min}..${def.max})` };
      }
      const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        return { ok: false, error: `${key} must be a whole integer` };
      }
      if (num < def.min || num > def.max) {
        return {
          ok: false,
          error: `${key} must be between ${def.min} and ${def.max} (got ${num})`,
        };
      }
      return { ok: true, value: num };
    }
    case "number": {
      if (rawValue === "" || rawValue === null || rawValue === undefined) {
        return { ok: false, error: `${key} is required` };
      }
      const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
      if (!Number.isFinite(num)) {
        return { ok: false, error: `${key} must be a valid number` };
      }
      if (def.min !== undefined && num < def.min) {
        return { ok: false, error: `${key} must be >= ${def.min}` };
      }
      if (def.max !== undefined && num > def.max) {
        return { ok: false, error: `${key} must be <= ${def.max}` };
      }
      return { ok: true, value: num };
    }
    case "enum": {
      const str = String(rawValue ?? "");
      if (!def.values.includes(str)) {
        return {
          ok: false,
          error: `${key} must be one of [${def.values.join(", ")}]`,
        };
      }
      return { ok: true, value: str };
    }
    case "boolean": {
      if (typeof rawValue !== "boolean") {
        return { ok: false, error: `${key} must be true or false` };
      }
      return { ok: true, value: rawValue };
    }
    case "string": {
      const str = typeof rawValue === "string" ? rawValue : String(rawValue ?? "");
      if (def.minLength !== undefined && str.length < def.minLength) {
        return { ok: false, error: `${key} must be at least ${def.minLength} characters` };
      }
      if (def.maxLength !== undefined && str.length > def.maxLength) {
        return { ok: false, error: `${key} must be at most ${def.maxLength} characters` };
      }
      return { ok: true, value: str };
    }
  }
}

type PaletteCategory = "triggers" | "brick-actions" | "integrations" | "logic" | "data" | "http";

export interface PaletteNodeItem {
  type: string;
  label: string;
  summary: string;
  role: "trigger" | "logic" | "action";
  category: PaletteCategory;
  sourceKind: "core" | "brick" | "integration";
  brickId?: string;
  brickDisplayName?: string;
  app?: string;
  authType?: string;
  isBrickEnabled: boolean;
  maturity: BrickMaturity;
  maturityReason?: string;
  inputs: CatalogNodePort[];
  outputs: CatalogNodePort[];
  config: Record<string, CatalogSettingDefinition>;
  defaultData: Record<string, SettingValue>;
}

const DATA_CORE_NODE_TYPES = new Set(["core.field_map", "core.rename_keys", "core.format_template", "core.json_transform", "core.math", "core.date_time"]);

function extractDefaultNodeData(config: Record<string, CatalogSettingDefinition> | undefined): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const [k, def] of Object.entries(config ?? {})) {
    if (def.default !== undefined) {
      out[k] = def.default;
    }
  }
  return out;
}

export function getCatalogNodeDefinition(
  nodeType: string,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  projectIntegrations?: ProjectIntegrationRecords,
): CatalogNodeDefinition {
  for (const pack of Object.values(DEFAULT_NODE_PACKS)) {
    const found = pack.manifest.nodes.find((n) => n.type === nodeType);
    if (found) return found;
  }
  for (const manifest of Object.values(catalog)) {
    const found = (manifest.nodes ?? []).find((n) => n.type === nodeType);
    if (found) return found;
  }
  for (const entry of integrationSources(projectIntegrations)) {
    const projectedFound = (entry.nodes ?? []).find((n) => n.type === nodeType);
    if (projectedFound) return projectedFound;
    const intManifest = entry.manifest;
    for (const op of intManifest.operations ?? []) {
      const opId = op.operationId ?? op.id ?? "";
      const fullType = `int:${intManifest.app}.${opId}`;
      if (fullType === nodeType) {
        return {
          type: fullType,
          label: op.label ?? op.title ?? opId,
          summary: op.summary ?? op.description ?? "",
          role: "action",
          inputs: op.inputs ?? [],
          outputs: op.outputs ?? [],
          config: op.config ?? {},
          executor: "integration.operation",
          durable: op.durable ?? true,
          sideEffects: op.sideEffects ?? "write",
        };
      }
    }
    for (const trig of intManifest.triggers ?? []) {
      const fullType = `int:${intManifest.app}.trigger.${trig.id}`;
      if (fullType === nodeType) {
        return {
          type: fullType,
          label: trig.label ?? trig.title ?? trig.id,
          summary: trig.summary ?? trig.description ?? "",
          role: "trigger",
          inputs: [],
          outputs: trig.outputs ?? [],
          config: {},
          executor: "webhook-gateway.inbound_webhook",
          durable: false,
          sideEffects: "none",
        };
      }
    }
  }

  const isTrigger = nodeType.startsWith("trigger.") || nodeType.includes(".trigger.") || nodeType.endsWith(".trigger") || nodeType === "trigger";
  const isLogic = nodeType.startsWith("logic.") || nodeType.startsWith("transform.") || nodeType.startsWith("util.") || nodeType.startsWith("core.");

  return {
    type: nodeType,
    label: nodeType,
    summary: isTrigger ? "Workflow trigger node" : isLogic ? "Workflow logic / transform node" : "Workflow action node",
    role: isTrigger ? "trigger" : isLogic ? "logic" : "action",
    inputs: isTrigger ? [] : [{ id: "in", label: "Input", dataType: "any" }],
    outputs: [{ id: "out", label: "Output", dataType: "any" }],
    config: {},
    executor: nodeType,
    durable: false,
    sideEffects: isTrigger || isLogic ? "none" : "write",
  };
}

export function isTriggerNodeType(
  nodeType: string,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  projectIntegrations?: ProjectIntegrationRecords,
): boolean {
  // Story 9.5 review: the blueprint's one predicate, so Studio and set_workflow_trigger agree on the trigger step.
  return isTriggerStepType(nodeType, getCatalogNodeDefinition(nodeType, catalog, projectIntegrations).role === "trigger" ? "trigger" : undefined);
}

export function getPaletteCatalogItems(
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  enabledBrickIds: ReadonlyArray<string> = [],
  projectIntegrations?: ProjectIntegrationRecords,
): PaletteNodeItem[] {
  const enabledSet = new Set(enabledBrickIds);
  const items: PaletteNodeItem[] = [];

  for (const pack of Object.values(DEFAULT_NODE_PACKS)) {
    const packMaturity = pack.manifest.ui?.maturity ?? "production";
    const packReason = pack.manifest.ui?.maturityReason;
    for (const node of pack.manifest.nodes ?? []) {
      let category: PaletteCategory = "logic";
      if (node.role === "trigger") {
        category = "triggers";
      } else if (node.type === "core.http_request") {
        category = "http";
      } else if (DATA_CORE_NODE_TYPES.has(node.type)) {
        category = "data";
      } else {
        category = "logic";
      }

      items.push({
        type: node.type,
        label: node.label,
        summary: node.summary ?? "",
        role: node.role,
        category,
        sourceKind: "core",
        isBrickEnabled: true,
        maturity: packMaturity,
        maturityReason: packReason,
        inputs: node.inputs ?? [],
        outputs: node.outputs ?? [],
        config: node.config ?? {},
        defaultData: extractDefaultNodeData(node.config),
      });
    }
  }

  for (const manifest of Object.values(catalog)) {
    const isEnabled = enabledSet.has(manifest.id);
    const maturity = manifest.ui?.maturity ?? "production";
    const maturityReason = manifest.ui?.maturityReason;
    const brickDisplayName = manifest.ui?.displayName ?? manifest.id;

    for (const node of manifest.nodes ?? []) {
      const category: PaletteCategory = node.role === "trigger" ? "triggers" : "brick-actions";
      items.push({
        type: node.type,
        label: node.label,
        summary: node.summary ?? manifest.ui?.summary ?? "",
        role: node.role,
        category,
        sourceKind: "brick",
        brickId: manifest.id,
        brickDisplayName,
        isBrickEnabled: isEnabled,
        maturity,
        maturityReason,
        inputs: node.inputs ?? [],
        outputs: node.outputs ?? [],
        config: node.config ?? {},
        defaultData: extractDefaultNodeData(node.config),
      });
    }
  }

  for (const entry of integrationSources(projectIntegrations)) {
    const intManifest = entry.manifest;
    const maturity = intManifest.ui?.maturity ?? "production";
    const maturityReason = intManifest.ui?.maturityReason;
    const appTitle = intManifest.ui?.displayName ?? intManifest.ui?.title ?? intManifest.app;
    const projectedByType = new Map((entry.nodes ?? []).map((n) => [n.type, n]));

    for (const op of intManifest.operations ?? []) {
      const opId = op.operationId ?? op.id ?? "";
      if (!opId) continue;
      const fullType = `int:${intManifest.app}.${opId}`;
      const projected = projectedByType.get(fullType);
      const opLabel = op.label ?? op.title ?? projected?.label ?? opId;
      const opSummary = op.summary ?? op.description ?? projected?.summary ?? intManifest.ui?.summary ?? intManifest.ui?.description ?? "";
      const opConfig = op.config ?? projected?.config ?? {};
      items.push({
        type: fullType,
        label: `${appTitle}: ${opLabel}`,
        summary: opSummary,
        role: "action",
        category: "integrations",
        sourceKind: "integration",
        app: intManifest.app,
        authType: intManifest.auth?.type ?? "api_key",
        brickDisplayName: appTitle,
        isBrickEnabled: true,
        maturity,
        maturityReason,
        inputs: op.inputs ?? projected?.inputs ?? [],
        outputs: op.outputs ?? projected?.outputs ?? [],
        config: opConfig,
        defaultData: extractDefaultNodeData(opConfig),
      });
    }

    for (const trig of intManifest.triggers ?? []) {
      const fullType = `int:${intManifest.app}.trigger.${trig.id}`;
      const trigLabel = trig.label ?? trig.title ?? trig.id;
      const trigSummary = trig.summary ?? trig.description ?? intManifest.ui?.summary ?? intManifest.ui?.description ?? "";
      items.push({
        type: fullType,
        label: `${appTitle}: ${trigLabel}`,
        summary: trigSummary,
        role: "trigger",
        category: "triggers",
        sourceKind: "integration",
        app: intManifest.app,
        authType: intManifest.auth?.type ?? "hmac_webhook_only",
        brickDisplayName: appTitle,
        isBrickEnabled: true,
        maturity,
        maturityReason,
        inputs: [],
        outputs: trig.outputs ?? [],
        config: {},
        defaultData: {},
      });
    }
  }

  return items;
}

function entityFieldTypeToPortDataType(fieldType: EntityFieldType | string): CatalogNodePort["dataType"] {
  switch (fieldType) {
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "json":
    case "money":
      return "object";
    case "text":
    case "string":
    case "longtext":
    case "enum":
    case "datetime":
    case "date":
    case "relation":
      return "string";
    default:
      return "any";
  }
}

export type EntityLookupInput = ReadonlyArray<EntityDefinition> | Readonly<Record<string, EntityDefinition>>;

function toEntityMap(entities: EntityLookupInput = []): Record<string, EntityDefinition> {
  if (Array.isArray(entities)) {
    const map: Record<string, EntityDefinition> = {};
    for (const ent of entities) {
      if (ent && typeof ent.name === "string") {
        map[ent.name] = ent;
      }
    }
    return map;
  }
  return { ...(entities as Record<string, EntityDefinition>) };
}

function resolveNodeBoundEntity(node: WorkflowNode, entities: EntityLookupInput = []): EntityDefinition | null {
  const entityMap = toEntityMap(entities);
  const rawData = (node.data as Record<string, unknown> | undefined) ?? {};
  const explicitEntity = typeof rawData.entity === "string" && rawData.entity.trim() ? rawData.entity.trim() : "";
  if (explicitEntity && Object.hasOwn(entityMap, explicitEntity)) {
    return entityMap[explicitEntity] ?? null;
  }

  const eventVal = typeof rawData.event === "string" && rawData.event.trim() ? rawData.event.trim() : "";
  if (eventVal.includes(".")) {
    const prefix = eventVal.split(".")[0]!;
    if (prefix && Object.hasOwn(entityMap, prefix)) {
      return entityMap[prefix] ?? null;
    }
  }

  if (node.type.startsWith("dynamic-entities.") || node.type === "core.brick_event") {
    const entityKeys = Object.keys(entityMap);
    if (entityKeys.length === 1) {
      return entityMap[entityKeys[0]!] ?? null;
    }
  }

  return null;
}

export interface EffectiveNodePortsResult {
  inputs: CatalogNodePort[];
  outputs: CatalogNodePort[];
  boundEntity: EntityDefinition | null;
  placeholders: string[];
}

export function getEffectiveNodePorts(
  node: WorkflowNode,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  entities: EntityLookupInput = [],
  /** Story 6.13: the project's imported integrations, so an imported node gets its manifest's ports. */
  projectIntegrations?: ProjectIntegrationRecords,
): EffectiveNodePortsResult {
  const baseDef = getCatalogNodeDefinition(node.type, catalog, projectIntegrations);
  const inputs: CatalogNodePort[] = [...baseDef.inputs];
  const outputs: CatalogNodePort[] = [...baseDef.outputs];

  const boundEntity = resolveNodeBoundEntity(node, entities);
  if (boundEntity) {
    const isEntityInputAction =
      node.type === "dynamic-entities.create_record" ||
      node.type === "dynamic-entities.update_record" ||
      (baseDef.role === "action" && node.type.startsWith("dynamic-entities."));

    // Entity columns as dynamic outputs (`col-<fieldName>`) on triggers & record-producing nodes
    if (!outputs.some((p) => p.id === "col-id")) {
      outputs.push({ id: "col-id", label: "id", dataType: "string" });
    }
    for (const field of boundEntity.fields) {
      const portId = `col-${field.name}`;
      const portType = entityFieldTypeToPortDataType(field.type);
      if (!outputs.some((p) => p.id === portId)) {
        outputs.push({
          id: portId,
          label: field.name,
          dataType: portType,
        });
      }
      if (isEntityInputAction && !inputs.some((p) => p.id === portId)) {
        inputs.push({
          id: portId,
          label: field.name,
          dataType: portType,
        });
      }
    }
  }

  // Template placeholders (`ph-<placeholder>`) from template/body/subject/message strings
  const rawData = (node.data as Record<string, unknown> | undefined) ?? {};
  const templateCandidates = [rawData.template, rawData.body, rawData.subject, rawData.message, rawData.text].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );

  const placeholderSet = new Set<string>();
  for (const str of templateCandidates) {
    for (const ph of extractTemplatePlaceholders(str)) {
      placeholderSet.add(ph);
    }
  }
  const placeholders = [...placeholderSet];
  for (const ph of placeholders) {
    const portId = `ph-${ph}`;
    if (!inputs.some((p) => p.id === portId)) {
      inputs.push({
        id: portId,
        label: ph,
        dataType: "string",
      });
    }
  }

  return {
    inputs,
    outputs,
    boundEntity,
    placeholders,
  };
}

interface DataPillFieldOption {
  nodeId: string;
  nodeLabel: string;
  nodeType: string;
  fieldName: string;
  label: string;
  dataType: CatalogNodePort["dataType"];
  expression: string;
  sourceKind: "entity-column" | "node-output";
}

export interface UpstreamAncestorNodeInfo {
  node: WorkflowNode;
  label: string;
  type: string;
  role: CatalogNodeDefinition["role"];
  boundEntityName: string | null;
  fields: DataPillFieldOption[];
  /**
   * Story 9.13: the step's output also has fields nobody declared (a trigger that spreads its payload at the top), so an
   * expression naming another field is not an error here; the run says if it is missing.
   */
  acceptsAnyField?: boolean;
  /**
   * Story 9.13 review: field names an expression may use though the picker doesn't offer them. A trigger's output port
   * ids (`out`): earlier canvases offered them, and `{{steps.trigger.output.out}}` still resolves at run time.
   */
  hiddenFieldNames?: string[];
}

/** The field names an expression may use on an earlier step: those offered, hidden ones, and "*" for any. */
export function ancestorAcceptedFields(anc: UpstreamAncestorNodeInfo): string[] {
  return [...anc.fields.map((f) => f.fieldName), ...(anc.hiddenFieldNames ?? []), ...(anc.acceptsAnyField ? ["*"] : [])];
}

export function getUpstreamAncestorNodes(
  workflow: WorkflowDefinition,
  targetNodeId: string,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  entities: EntityLookupInput = [],
  projectIntegrations?: ProjectIntegrationRecords,
): UpstreamAncestorNodeInfo[] {
  const reverseAdj = new Map<string, string[]>();
  for (const n of workflow.nodes) {
    reverseAdj.set(n.id, []);
  }
  for (const e of workflow.edges) {
    if (reverseAdj.has(e.target) && reverseAdj.has(e.source)) {
      reverseAdj.get(e.target)!.push(e.source);
    }
  }

  const visited = new Set<string>();
  const queue = [...(reverseAdj.get(targetNodeId) ?? [])];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === targetNodeId || visited.has(curr)) continue;
    visited.add(curr);
    for (const parentId of reverseAdj.get(curr) ?? []) {
      if (!visited.has(parentId)) {
        queue.push(parentId);
      }
    }
  }

  const ancestors = workflow.nodes.filter((n) => visited.has(n.id));
  return ancestors.map((ancNode) => {
    const baseDef = getCatalogNodeDefinition(ancNode.type, catalog, projectIntegrations);
    const nodeLabel = ancNode.label ?? baseDef.label ?? ancNode.id;
    const boundEntity = resolveNodeBoundEntity(ancNode, entities);
    const fields: DataPillFieldOption[] = [];
    const seenFields = new Set<string>();

    const addField = (fieldName: string, label: string, dataType: CatalogNodePort["dataType"], sourceKind: "entity-column" | "node-output") => {
      if (seenFields.has(fieldName)) return;
      seenFields.add(fieldName);
      fields.push({
        nodeId: ancNode.id,
        nodeLabel,
        nodeType: ancNode.type,
        fieldName,
        label,
        dataType,
        expression: `{{steps.${ancNode.id}.output.${fieldName}}}`,
        sourceKind,
      });
    };

    // Story 9.13: a trigger offers exactly the paths its output has at run time (@tangebricks/sdk trigger-outputs, which
    // the runtime's trigger executors are tested against): Entity Record Created holds the record under `record`, so a
    // bound table's columns are `record.<column>`.
    const columns = boundEntity
      ? [{ name: "id", dataType: "string" as const }, ...boundEntity.fields.map((f) => ({ name: f.name, dataType: entityFieldTypeToPortDataType(f.type) }))]
      : [];
    const shape = triggerOutputShape(ancNode.type);
    const triggerFields = triggerOutputFields(ancNode.type, columns);
    if (shape && triggerFields) {
      const fixed = new Set(shape.fixed.map((f) => f.path));
      for (const f of triggerFields) addField(f.path, f.label, f.dataType, fixed.has(f.path) ? "node-output" : "entity-column");
      return {
        node: ancNode,
        label: nodeLabel,
        type: ancNode.type,
        role: baseDef.role,
        boundEntityName: boundEntity?.name ?? null,
        fields,
        // A payload spread at the top whose fields nobody declared (no bound table) may hold any field.
        acceptsAnyField: shape.payloadAt === "" && columns.length === 0,
        hiddenFieldNames: baseDef.outputs.map((p) => p.id),
      };
    }

    if (boundEntity) {
      addField("id", "id", "string", "entity-column");
      for (const f of boundEntity.fields) {
        addField(f.name, f.name, entityFieldTypeToPortDataType(f.type), "entity-column");
      }
    }

    for (const outPort of baseDef.outputs) {
      addField(outPort.id, outPort.label ?? outPort.id, outPort.dataType, "node-output");
    }

    if (ancNode.type === "core.if") {
      addField("matched", "matched", "boolean", "node-output");
      addField("branch", "branch", "string", "node-output");
      addField("value", "value", "any", "node-output");
    } else if (ancNode.type === "core.format_template") {
      addField("text", "text", "string", "node-output");
    }

    return {
      node: ancNode,
      label: nodeLabel,
      type: ancNode.type,
      role: baseDef.role,
      boundEntityName: boundEntity?.name ?? null,
      fields,
    };
  });
}

/** Story 9.10: why a wire can't be made, so a surface can say it in its own words (the step names, not ids). */
type WorkflowConnectionProblem = "missing" | "self" | "trigger" | "no-port" | "type" | "duplicate" | "cycle";

export interface WorkflowConnectionCheckResult {
  ok: boolean;
  reason?: string;
  problem?: WorkflowConnectionProblem;
  sourcePort?: CatalogNodePort;
  targetPort?: CatalogNodePort;
}

export function validateWorkflowConnection(
  workflow: WorkflowDefinition,
  sourceNodeId: string,
  sourceHandle: string | null | undefined,
  targetNodeId: string,
  targetHandle: string | null | undefined,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  entities: EntityLookupInput = [],
  projectIntegrations?: ProjectIntegrationRecords,
): WorkflowConnectionCheckResult {
  if (!sourceNodeId || !targetNodeId) {
    return { ok: false, reason: "Select both source and target nodes.", problem: "missing" };
  }
  if (sourceNodeId === targetNodeId) {
    return { ok: false, reason: "Cannot connect a node to itself.", problem: "self" };
  }

  const sourceNode = workflow.nodes.find((n) => n.id === sourceNodeId);
  const targetNode = workflow.nodes.find((n) => n.id === targetNodeId);
  if (!sourceNode) {
    return { ok: false, reason: `Source node "${sourceNodeId}" not found.`, problem: "missing" };
  }
  if (!targetNode) {
    return { ok: false, reason: `Target node "${targetNodeId}" not found.`, problem: "missing" };
  }

  const targetDef = getCatalogNodeDefinition(targetNode.type, catalog, projectIntegrations);
  const sourceEffective = getEffectiveNodePorts(sourceNode, catalog, entities, projectIntegrations);
  const targetEffective = getEffectiveNodePorts(targetNode, catalog, entities, projectIntegrations);

  if (targetDef.role === "trigger" || targetEffective.inputs.length === 0) {
    return {
      ok: false,
      reason: `Cannot connect to trigger node "${targetNode.label ?? targetNode.id}" (no input ports).`,
      problem: "trigger",
    };
  }

  const resolvedSourceHandle = sourceHandle ?? sourceEffective.outputs[0]?.id ?? "out";
  const resolvedTargetHandle = targetHandle ?? targetEffective.inputs[0]?.id ?? "in";

  const sourcePort = sourceEffective.outputs.find((p) => p.id === resolvedSourceHandle) ?? sourceEffective.outputs[0];
  const targetPort = targetEffective.inputs.find((p) => p.id === resolvedTargetHandle) ?? targetEffective.inputs[0];

  if (!sourcePort) {
    return {
      ok: false,
      reason: `Source node "${sourceNodeId}" has no output port "${resolvedSourceHandle}".`,
      problem: "no-port",
    };
  }
  if (!targetPort) {
    return {
      ok: false,
      reason: `Target node "${targetNodeId}" has no input port "${resolvedTargetHandle}".`,
      problem: "no-port",
    };
  }

  // Port dataType compatibility check
  const compatible = sourcePort.dataType === "any" || targetPort.dataType === "any" || sourcePort.dataType === targetPort.dataType;

  if (!compatible) {
    return {
      ok: false,
      reason: `Cannot connect ${sourcePort.dataType} output to ${targetPort.dataType} input`,
      problem: "type",
      sourcePort,
      targetPort,
    };
  }

  // Duplicate edge check
  const alreadyConnected = workflow.edges.some(
    (e) => e.source === sourceNodeId && e.target === targetNodeId && (e.sourceHandle ?? "out") === sourcePort.id && (e.targetHandle ?? "in") === targetPort.id,
  );
  if (alreadyConnected) {
    return {
      ok: false,
      reason: `Port ${sourceNodeId}.${sourcePort.id} is already connected to ${targetNodeId}.${targetPort.id}.`,
      problem: "duplicate",
      sourcePort,
      targetPort,
    };
  }

  // Cycle detection: check if targetNodeId can already reach sourceNodeId
  const adj = new Map<string, string[]>();
  for (const n of workflow.nodes) {
    adj.set(n.id, []);
  }
  for (const e of workflow.edges) {
    adj.get(e.source)?.push(e.target);
  }
  const visited = new Set<string>();
  const stack = [targetNodeId];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === sourceNodeId) {
      return {
        ok: false,
        reason: `Cannot connect ${sourceNodeId} → ${targetNodeId}: creates a cycle in the workflow DAG.`,
        problem: "cycle",
        sourcePort,
        targetPort,
      };
    }
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of adj.get(curr) ?? []) {
      if (!visited.has(next)) {
        stack.push(next);
      }
    }
  }

  return {
    ok: true,
    sourcePort,
    targetPort,
  };
}

export function computeStudioInverseOps(
  baseState: BlueprintState,
  ops: ReadonlyArray<Record<string, unknown>>,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  { replay = false }: StudioOpsOptions = {},
): Array<Record<string, unknown>> {
  const bpCatalog = replay ? replayCatalog(toBlueprintCatalog(catalog)) : toBlueprintCatalog(catalog);
  const canonicalBase = normalizeBlueprintState(baseState as CanonicalBlueprintState);
  const normalizedOps: Array<Record<string, unknown> & { opId: string }> = ops.map((rawOp, idx) => ({
    ...rawOp,
    opId: typeof rawOp.opId === "string" && rawOp.opId.trim().length > 0 ? rawOp.opId : `studio-op-${idx + 1}`,
  }));

  const batchResult = applyOps(canonicalBase, normalizedOps, bpCatalog, STUDIO_NODE_REGISTRY);
  if (batchResult.ok) {
    return batchResult.inverseOps as unknown as Array<Record<string, unknown>>;
  }

  let current = canonicalBase;
  const stepInverses: Array<Array<Record<string, unknown>>> = [];
  for (const op of normalizedOps) {
    const step = applyOp(current, op, bpCatalog, STUDIO_NODE_REGISTRY);
    if (step.ok) {
      current = step.state;
      stepInverses.push(step.inverseOps as unknown as Array<Record<string, unknown>>);
    }
  }
  return stepInverses.reverse().flat();
}

/** The undo of a change Studio is about to send. The server ends the keys of removed steps with it, so the undo binds them again. */
export function computeNewChangeInverseOps(
  baseState: BlueprintState,
  ops: ReadonlyArray<Record<string, unknown>>,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
): Array<Record<string, unknown>> {
  const base = normalizeBlueprintState(baseState as CanonicalBlueprintState);
  const all = withEndedStepKeys(base, ops as unknown as Op[], toBlueprintCatalog(catalog), { idPrefix: "end-key", nodeRegistry: STUDIO_NODE_REGISTRY });
  return computeStudioInverseOps(baseState, all as unknown as Array<Record<string, unknown>>, catalog);
}

export function reconstructBlueprintStateAtRevision(
  project: string,
  revisions: ReadonlyArray<RevisionSummary>,
  targetRev: number,
  currentState: BlueprintState | null,
  currentRev: number,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
): BlueprintState {
  if (targetRev === currentRev && currentState) {
    return currentState;
  }
  if (targetRev <= 0) {
    return createEmptyBlueprint(project);
  }
  const ascending = [...revisions].sort((a, b) => a.revision - b.revision);
  const minRev = ascending[0]?.revision ?? 1;

  if (minRev === 1) {
    let state: BlueprintState = createEmptyBlueprint(project);
    for (const rev of ascending) {
      if (rev.revision > targetRev) break;
      if (rev.ops && rev.ops.length > 0) {
        state = applyStudioOps(state, rev.ops, catalog, { replay: true });
      }
    }
    return state;
  }

  if (currentState && targetRev < currentRev) {
    const descending = [...revisions].sort((a, b) => b.revision - a.revision);
    let state: BlueprintState = currentState;
    for (const rev of descending) {
      if (rev.revision <= targetRev) break;
      if (rev.revision <= currentRev && rev.inverseOps && rev.inverseOps.length > 0) {
        state = applyStudioOps(state, rev.inverseOps, catalog, { replay: true });
      }
    }
    return state;
  }

  return currentState ?? createEmptyBlueprint(project);
}

export function reconstructRevisionInverseOps(
  project: string,
  revisions: ReadonlyArray<RevisionSummary>,
  targetRev: number,
  currentState: BlueprintState | null,
  currentRev: number,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
): Array<Record<string, unknown>> {
  const rev = revisions.find((r) => r.revision === targetRev);
  if (!rev) return [];
  if (rev.inverseOps && rev.inverseOps.length > 0) {
    return rev.inverseOps;
  }
  if (!rev.ops || rev.ops.length === 0) {
    return [];
  }
  const parentRev = rev.parentRevision ?? Math.max(0, targetRev - 1);
  const parentState = reconstructBlueprintStateAtRevision(project, revisions, parentRev, currentState, currentRev, catalog);
  return computeStudioInverseOps(parentState, rev.ops, catalog, { replay: true });
}

export interface StudioValidationIssue {
  id: string;
  code: string;
  severity: "error" | "warning";
  category: "capability" | "secret" | "expression" | "graph" | "entity" | "brick";
  message: string;
  suggestedFix?: string;
  nav: StudioNavTab;
  selection: StudioSelection | null;
  fieldKey?: string;
  nodeId?: string;
  edgeId?: string;
  brickId?: string;
  entityName?: string;
  workflowId?: string;
}

export function computeStudioValidationIssues(
  state: BlueprintState | null,
  catalog: Record<string, CatalogBrickManifest> = DEFAULT_CATALOG,
  secrets: ReadonlyArray<StudioSecretMetadata> = [],
  readiness?: ReadinessResult,
): StudioValidationIssue[] {
  if (!state) return [];
  const effectiveReadiness = readiness ?? computeStudioReadiness(state, catalog);
  const issues: StudioValidationIssue[] = [];
  const seenIds = new Set<string>();

  const pushIssue = (issue: StudioValidationIssue) => {
    if (!seenIds.has(issue.id)) {
      seenIds.add(issue.id);
      issues.push(issue);
    }
  };

  // 1. Convert @tangebricks/blueprint readiness.needs into navigable StudioValidationIssues
  for (const need of effectiveReadiness.needs) {
    const pathParts = (need.path ?? "").split(".");
    const parsedBrickId = pathParts[0] === "bricks" ? pathParts[1] : undefined;
    const parsedSecretName = pathParts[0] === "bricks" && pathParts[2] === "secrets" ? pathParts[3] : undefined;
    const parsedCapability = pathParts[0] === "bricks" && pathParts[2] === "requires" ? pathParts[3] : undefined;
    const parsedWorkflowId = pathParts[0] === "workflows" ? pathParts[1] : undefined;
    const parsedNodeId = pathParts[0] === "workflows" && pathParts[2] === "nodes" ? pathParts[3] : undefined;

    if (need.code === "MISSING_CAPABILITY_PROVIDER") {
      const id = `need:cap:${parsedBrickId ?? "unknown"}:${parsedCapability ?? need.path}`;
      pushIssue({
        id,
        code: need.code,
        severity: "error",
        category: "capability",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "bricks",
        selection: parsedBrickId ? { kind: "brick", id: parsedBrickId } : null,
        fieldKey: "requires",
        brickId: parsedBrickId,
      });
    } else if (need.code === "UNBOUND_BRICK_SECRET") {
      const id = `need:secret:brick:${parsedBrickId ?? "unknown"}:${parsedSecretName ?? need.path}`;
      pushIssue({
        id,
        code: need.code,
        severity: "error",
        category: "secret",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "bricks",
        selection: parsedBrickId ? { kind: "brick", id: parsedBrickId } : null,
        fieldKey: parsedSecretName ?? "secrets",
        brickId: parsedBrickId,
      });
    } else if (need.code === "STEP_BRICK_OFF") {
      // Story 10.3 review: `bricks.<brick>.steps.<workflow>.<step>`; the fix opens the brick on Bricks.
      pushIssue({
        id: `need:step-brick-off:${need.path}`,
        code: need.code,
        severity: "error",
        category: "brick",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "bricks",
        selection: parsedBrickId ? { kind: "brick", id: parsedBrickId } : null,
        brickId: parsedBrickId,
        workflowId: pathParts[3],
        nodeId: pathParts[4],
      });
    } else if (
      need.code === "BRICK_CONFLICT" ||
      need.code === "DUPLICATE_CAPABILITY_PROVIDER" ||
      need.code === "UNKNOWN_BRICK" ||
      need.code === "INVALID_BRICK_CONFIG"
    ) {
      const id = `need:brick:${need.code}:${parsedBrickId ?? "unknown"}:${need.path}`;
      pushIssue({
        id,
        code: need.code,
        severity: "error",
        category: "brick",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "bricks",
        selection: parsedBrickId ? { kind: "brick", id: parsedBrickId } : null,
        fieldKey: need.code === "INVALID_BRICK_CONFIG" ? "config" : "conflicts",
        brickId: parsedBrickId,
      });
    } else if (parsedWorkflowId || need.code.startsWith("WORKFLOW_")) {
      const wf = state.workflows.find((w) => w.id === parsedWorkflowId);
      let matchedNodeId = parsedNodeId;
      if (!matchedNodeId && wf) {
        const foundNode = wf.nodes.find(
          (n) => need.message.includes(`"${n.id}"`) || need.message.includes(`node ${n.id}`) || need.message.includes(`(${n.id})`),
        );
        matchedNodeId = foundNode?.id;
      }
      const id = `need:wf:${need.code}:${parsedWorkflowId ?? "wf"}:${matchedNodeId ?? "graph"}`;
      pushIssue({
        id,
        code: need.code,
        severity: "error",
        category: "graph",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "workflows",
        workflowId: parsedWorkflowId,
        nodeId: matchedNodeId,
        selection: matchedNodeId
          ? { kind: "node", id: matchedNodeId, workflowId: parsedWorkflowId }
          : parsedWorkflowId
            ? { kind: "workflow", id: parsedWorkflowId }
            : null,
      });
    } else {
      const id = `need:${need.code}:${need.message}`;
      pushIssue({
        id,
        code: need.code,
        severity: "error",
        category: "brick",
        message: need.message,
        suggestedFix: need.suggestedFix,
        nav: "overview",
        selection: null,
      });
    }
  }

  // 2. Check bound SecretRefs for missing / revoked / expired status in Secrets Vault
  const secretByRef = new Map(secrets.map((s) => [s.ref, s]));
  const hasLoadedVaultSecrets = secrets.some((s) => !s.id.startsWith("missing:"));
  for (const sr of state.secretRefs ?? []) {
    const meta = secretByRef.get(sr.ref);
    const isInvalidVaultStatus =
      meta &&
      (meta.status === "revoked" || meta.status === "expired" || (meta.status === "missing" && (!meta.id.startsWith("missing:") || hasLoadedVaultSecrets)));
    if (isInvalidVaultStatus) {
      if (sr.targetKind === "brick") {
        pushIssue({
          id: `secret:status:brick:${sr.targetId}:${sr.secretName}`,
          code: `SECRET_${meta.status.toUpperCase()}`,
          severity: "error",
          category: "secret",
          message: `Brick "${sr.targetId}" secret "${sr.secretName}" (${sr.ref}) is ${meta.status} in the project vault.`,
          suggestedFix: `Open Connections & Secrets or the Brick Inspector to rotate "${sr.secretName}".`,
          nav: "bricks",
          selection: { kind: "brick", id: sr.targetId },
          fieldKey: sr.secretName,
          brickId: sr.targetId,
        });
      } else {
        const wf = state.workflows.find((w) => (sr.workflowId ?? w.id) === w.id && w.nodes.some((n) => n.id === sr.targetId));
        pushIssue({
          id: `secret:status:node:${sr.workflowId ? `${sr.workflowId}:` : ""}${sr.targetId}:${sr.secretName}`,
          code: `SECRET_${meta.status.toUpperCase()}`,
          severity: "error",
          category: "secret",
          message: `Node "${sr.targetId}" secret "${sr.secretName}" (${sr.ref}) is ${meta.status} in the project vault.`,
          suggestedFix: `Select node "${sr.targetId}" and bind or rotate "${sr.secretName}".`,
          nav: "workflows",
          workflowId: wf?.id,
          nodeId: sr.targetId,
          selection: { kind: "node", id: sr.targetId, workflowId: wf?.id },
          fieldKey: sr.secretName,
        });
      }
    }
  }

  // 3. Workflow node & graph validation:
  //    - Broken data-pill expressions ({{steps.<deletedOrNonAncestorNodeId>.output.<field>}})
  //    - Unbound or missing secret on HTTP / external action nodes
  //    - Invalid node config values
  //    - Port type mismatches on existing edges
  //    - Unreachable non-trigger nodes
  for (const wf of state.workflows ?? []) {
    const nodeById = new Map(wf.nodes.map((n) => [n.id, n]));

    // Edge port compatibility checks
    for (const edge of wf.edges ?? []) {
      const sourceNode = nodeById.get(edge.source);
      const targetNode = nodeById.get(edge.target);
      if (!sourceNode || !targetNode) {
        pushIssue({
          id: `graph:dangling-edge:${wf.id}:${edge.id}`,
          code: "DANGLING_WORKFLOW_EDGE",
          severity: "error",
          category: "graph",
          message: `Edge "${edge.id}" connects missing node "${!sourceNode ? edge.source : edge.target}".`,
          suggestedFix: `Disconnect dangling edge "${edge.id}".`,
          nav: "workflows",
          workflowId: wf.id,
          edgeId: edge.id,
          nodeId: targetNode?.id ?? sourceNode?.id,
          selection: { kind: "workflow", id: wf.id },
        });
        continue;
      }

      const sourceEffective = getEffectiveNodePorts(sourceNode, catalog, state.entities, state.integrations);
      const targetEffective = getEffectiveNodePorts(targetNode, catalog, state.entities, state.integrations);
      const resolvedSourceHandle = edge.sourceHandle ?? sourceEffective.outputs[0]?.id ?? "out";
      const resolvedTargetHandle = edge.targetHandle ?? targetEffective.inputs[0]?.id ?? "in";

      const sourcePort = sourceEffective.outputs.find((p) => p.id === resolvedSourceHandle) ?? sourceEffective.outputs[0];
      const targetPort = targetEffective.inputs.find((p) => p.id === resolvedTargetHandle) ?? targetEffective.inputs[0];

      if (sourcePort && targetPort) {
        const compatible = sourcePort.dataType === "any" || targetPort.dataType === "any" || sourcePort.dataType === targetPort.dataType;
        if (!compatible) {
          pushIssue({
            id: `graph:port-mismatch:${wf.id}:${edge.id}`,
            code: "PORT_TYPE_MISMATCH",
            severity: "error",
            category: "graph",
            message: `Cannot connect ${sourcePort.dataType} output (${sourceNode.id}.${sourcePort.id}) to ${targetPort.dataType} input (${targetNode.id}.${targetPort.id}).`,
            suggestedFix: `Disconnect edge "${edge.id}" or insert a transform node.`,
            nav: "workflows",
            workflowId: wf.id,
            edgeId: edge.id,
            nodeId: targetNode.id,
            selection: { kind: "node", id: targetNode.id, workflowId: wf.id },
          });
        }
      }
    }

    // Node-level validation
    for (const node of wf.nodes ?? []) {
      const nodeDef = getCatalogNodeDefinition(node.type, catalog, state.integrations);
      const rawData = (node.data as Record<string, unknown> | undefined) ?? {};

      // Check unreachable non-trigger node
      if (nodeDef.role !== "trigger" && wf.nodes.length > 1) {
        const hasIncoming = wf.edges.some((e) => e.target === node.id);
        if (!hasIncoming) {
          const alreadyHasUnreachable = issues.some(
            (iss) =>
              iss.workflowId === wf.id && iss.nodeId === node.id && (iss.code.includes("UNREACHABLE") || iss.message.toLowerCase().includes("unreachable")),
          );
          if (!alreadyHasUnreachable) {
            pushIssue({
              id: `graph:unreachable:${wf.id}:${node.id}`,
              code: "WORKFLOW_UNREACHABLE_NODE",
              severity: "error",
              category: "graph",
              message: `Node "${node.label ?? node.id}" (${node.id}) is unreachable (no incoming wire from a trigger).`,
              suggestedFix: `Connect an upstream output port to "${node.id}".`,
              nav: "workflows",
              workflowId: wf.id,
              nodeId: node.id,
              selection: { kind: "node", id: node.id, workflowId: wf.id },
            });
          }
        }
      }

      // Check unbound or missing secret on HTTP / secret-using node
      const explicitSecretRef = typeof rawData.secretRef === "string" ? rawData.secretRef.trim() : "";
      const requiresNodeSecret =
        rawData.requireSecret === true || rawData.authType === "secret" || rawData.authType === "bearer" || explicitSecretRef.length > 0;
      const boundNodeRefs = (state.secretRefs ?? []).filter(
        (sr) => (sr.targetKind === "connection" || (sr.targetKind as string) === "node") && sr.targetId === node.id && (sr.workflowId ?? wf.id) === wf.id,
      );
      if (requiresNodeSecret && boundNodeRefs.length === 0 && !explicitSecretRef) {
        pushIssue({
          id: `secret:unbound-node:${wf.id}:${node.id}`,
          code: "UNBOUND_NODE_SECRET",
          severity: "error",
          category: "secret",
          message: `Node "${node.label ?? node.id}" (${node.id}) requires an API key or secret binding, but none is bound.`,
          suggestedFix: `Select "${node.id}" and bind a secret in the Inspector.`,
          nav: "workflows",
          workflowId: wf.id,
          nodeId: node.id,
          fieldKey: "secretRef",
          selection: { kind: "node", id: node.id, workflowId: wf.id },
        });
      } else if (explicitSecretRef) {
        const isBoundInBlueprint = boundNodeRefs.some((sr) => sr.ref === explicitSecretRef);
        const vaultEntry = secretByRef.get(explicitSecretRef);
        if ((!isBoundInBlueprint && !vaultEntry) || (vaultEntry && vaultEntry.status !== "valid")) {
          pushIssue({
            id: `secret:missing-node-ref:${wf.id}:${node.id}:${explicitSecretRef}`,
            code: "UNBOUND_NODE_SECRET",
            severity: "error",
            category: "secret",
            message: `Node "${node.label ?? node.id}" (${node.id}) references secret "${explicitSecretRef}" which is ${vaultEntry?.status ?? "not bound"}.`,
            suggestedFix: `Bind a valid secret to "${node.id}" in the Inspector.`,
            nav: "workflows",
            workflowId: wf.id,
            nodeId: node.id,
            fieldKey: "secretRef",
            selection: { kind: "node", id: node.id, workflowId: wf.id },
          });
        }
      }

      // Check step expression pills ({{steps.<nodeId>.output.<field>}})
      const ancestors = getUpstreamAncestorNodes(wf, node.id, catalog, state.entities, state.integrations);
      const ancestorById = new Map(ancestors.map((a) => [a.node.id, a]));
      const ancestorNodeOutputs: Record<string, string[]> = {};
      for (const anc of ancestors) {
        // Story 9.13: as the inspector checks it (ancestorFieldMap).
        ancestorNodeOutputs[anc.node.id] = ancestorAcceptedFields(anc);
      }

      for (const [fieldKey, rawVal] of Object.entries(rawData)) {
        if (typeof rawVal === "string" && rawVal.includes("{{")) {
          const pills = extractStepExpressionPills(rawVal);
          for (const pill of pills) {
            const check = validateStepExpression(pill.raw, ancestorNodeOutputs);
            const refNodeId = pill.nodeId ?? "";
            if (!check.ok) {
              const targetExistsInWf = refNodeId ? nodeById.has(refNodeId) : false;
              const reasonMsg = !refNodeId
                ? (check.reason ?? `Invalid step expression ${pill.raw}.`)
                : !targetExistsInWf
                  ? `Broken reference ${pill.raw} in "${fieldKey}": step "${refNodeId}" was deleted or does not exist in workflow "${wf.name}".`
                  : `Broken reference ${pill.raw} in "${fieldKey}": step "${refNodeId}" is not an upstream ancestor of "${node.label ?? node.id}".`;
              pushIssue({
                id: `expr:${wf.id}:${node.id}:${fieldKey}:${pill.raw}`,
                code: "BROKEN_DATA_PILL",
                severity: "error",
                category: "expression",
                message: reasonMsg,
                suggestedFix: `Update "${fieldKey}" on "${node.id}" to reference an upstream step output.`,
                nav: "workflows",
                workflowId: wf.id,
                nodeId: node.id,
                fieldKey,
                selection: { kind: "node", id: node.id, workflowId: wf.id },
              });
              continue;
            }

            // Also verify top-level output field exists on upstream ancestor if known
            const ancInfo = refNodeId ? ancestorById.get(refNodeId) : undefined;
            const outputField = pill.fieldPath.split(".")[0];
            if (ancInfo && outputField && ancInfo.fields.length > 0 && !ancInfo.fields.some((f) => f.fieldName === outputField)) {
              pushIssue({
                id: `expr:field:${wf.id}:${node.id}:${fieldKey}:${pill.raw}`,
                code: "BROKEN_DATA_PILL_FIELD",
                severity: "error",
                category: "expression",
                message: `Broken reference ${pill.raw} in "${fieldKey}": upstream step "${refNodeId}" has no output field "${outputField}".`,
                suggestedFix: `Pick one of the available output fields from "${refNodeId}" (${ancInfo.fields.map((f) => f.fieldName).join(", ")}).`,
                nav: "workflows",
                workflowId: wf.id,
                nodeId: node.id,
                fieldKey,
                selection: { kind: "node", id: node.id, workflowId: wf.id },
              });
            }
          }
        }
      }

      // Check node config settings against CatalogSettingDefinition (when not a template expression)
      for (const [settingKey, settingDef] of Object.entries(nodeDef.config ?? {})) {
        if (!(settingKey in rawData)) continue;
        const val = rawData[settingKey];
        if (typeof val === "string" && val.includes("{{")) continue;
        const vCheck = validateBrickSettingValue(settingKey, val, settingDef);
        if (!vCheck.ok) {
          pushIssue({
            id: `node:config:${wf.id}:${node.id}:${settingKey}`,
            code: "INVALID_NODE_CONFIG",
            severity: "error",
            category: "expression",
            message: `Node "${node.label ?? node.id}" (${node.id}): ${vCheck.error}`,
            suggestedFix: `Fix "${settingKey}" in the Node Inspector.`,
            nav: "workflows",
            workflowId: wf.id,
            nodeId: node.id,
            fieldKey: settingKey,
            selection: { kind: "node", id: node.id, workflowId: wf.id },
          });
        }
      }
    }
  }

  // 4. Entity relation integrity check
  const entityNames = new Set((state.entities ?? []).map((e) => e.name));
  for (const ent of state.entities ?? []) {
    for (const field of ent.fields ?? []) {
      if (field.type === "relation" || field.relation) {
        const relTarget = (field.relation ?? "").split(".")[0]?.trim();
        if (relTarget && !entityNames.has(relTarget)) {
          pushIssue({
            id: `entity:relation:${ent.name}:${field.name}`,
            code: "BROKEN_ENTITY_RELATION",
            severity: "error",
            category: "entity",
            message: `Entity "${ent.name}" field "${field.name}" references missing entity "${relTarget}".`,
            suggestedFix: `Update "${ent.name}.${field.name}" or create entity "${relTarget}".`,
            nav: "data",
            entityName: ent.name,
            fieldKey: field.name,
            selection: { kind: "entity", id: ent.name },
          });
        }
      }
    }
  }

  return issues;
}
