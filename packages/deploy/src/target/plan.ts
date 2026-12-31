import { checkGraphBudget, splitStatements, toyRegistry } from "@tangebricks/sdk";
import type { GraphEdge, GraphNode } from "@tangebricks/sdk";
import { AppliedMigrationSet } from "../migration-key.ts";
import { cleanSqlIdentifier, lintMigration, parseCreateTableColumns } from "../migration-lint.ts";
import type { DestructiveMigrationWarning } from "../migration-lint.ts";
import { planLockChanges, planMigrations } from "../provisioner/plan-core.ts";
import { unsignedWebhooksBlocker } from "../unsigned-webhooks.ts";
import { normalizeArtifactToPlanInput } from "./call-arguments.ts";
import type { CloudflareWorkerScriptState } from "./control-plane.ts";
import { DeployTargetSchema } from "./deploy-target.ts";
import type { DeployTarget } from "./deploy-target.ts";
import type {
  DeployBuildArtifactInput,
  DeployPlan,
  DeployPlanAction,
  DeployPlanBlocker,
  DeployPlanEnvironmentState,
  DeployPlanSecretCheck,
  DeployPlanSecretRequirement,
  ProvisionerMigrationItem,
  ProvisionerPlanInput,
  ProvisionerPlanResult,
  ProvisionerResourceAction,
} from "./provisioner-types.ts";
import { deriveEnvironmentResourceNames } from "./resource-names.ts";

export type AnalyzeMigrationsInput =
  | ReadonlyArray<{
      name?: string;
      migrationName?: string;
      sql: string;
      sha256?: string;
    }>
  | Record<string, string>;

export interface AnalyzeMigrationsOptions {
  previousSchemas?: Record<string, Record<string, string>>;
  previousSql?: string[];
}

export function analyzeSqlMigrations(migrations: AnalyzeMigrationsInput, options?: AnalyzeMigrationsOptions): DestructiveMigrationWarning[] {
  const normalizedList: Array<{ migrationName: string; sql: string }> = [];
  if (Array.isArray(migrations)) {
    for (const item of migrations) {
      normalizedList.push({
        migrationName: item.migrationName ?? item.name ?? "0001_migration.sql",
        sql: item.sql,
      });
    }
  } else if (migrations && typeof migrations === "object") {
    for (const [migrationName, sql] of Object.entries(migrations)) {
      normalizedList.push({ migrationName, sql });
    }
  }

  const knownTables: Record<string, Record<string, string>> = {};
  if (options?.previousSchemas) {
    for (const [tbl, cols] of Object.entries(options.previousSchemas)) {
      knownTables[tbl] = { ...cols };
    }
  }
  if (options?.previousSql) {
    for (const prevSql of options.previousSql) {
      for (const stmt of splitStatements(prevSql)) {
        const parsedTbl = parseCreateTableColumns(stmt);
        if (parsedTbl) {
          knownTables[parsedTbl.tableName] = {
            ...knownTables[parsedTbl.tableName],
            ...parsedTbl.columns,
          };
        }
        // A column that was added since has a type too.
        const added = stmt.match(/^ALTER\s+TABLE\s+(\S+)\s+ADD\s+(?:COLUMN\s+)?(\S+)\s+(\w+)/i);
        if (added) {
          const table = cleanSqlIdentifier(added[1]!);
          knownTables[table] = { ...knownTables[table], [cleanSqlIdentifier(added[2]!)]: added[3]!.toUpperCase() };
        }
      }
    }
  }

  const warnings: DestructiveMigrationWarning[] = [];
  for (const { migrationName, sql } of normalizedList) {
    const res = lintMigration(migrationName, sql, knownTables);
    warnings.push(...res.findings);
  }
  return warnings;
}

/** Each secret the app declares, and whether the environment has it. */
function planSecrets(target: DeployTarget, input: ProvisionerPlanInput, existingScript: CloudflareWorkerScriptState | null): DeployPlanSecretCheck[] {
  const envState = input.envState;
  const configuredSet = new Set([
    ...(input.configuredSecrets ?? []),
    ...(envState?.configuredSecrets ?? []),
    ...(envState?.presentSecrets ?? []),
    ...(existingScript?.secrets ?? []),
  ]);

  const secretReqs: DeployPlanSecretRequirement[] =
    input.secretRequirements && input.secretRequirements.length > 0
      ? input.secretRequirements
      : (input.requiredSecrets ?? []).map((name) => ({
          name,
          requiredByBrick: "blueprint",
        }));

  // Story 1.19: an optional secret never blocks; a `generate` secret is made by Studio on an approved preview deploy, while
  // production never generates one (the owner binds a value or promotes from preview).
  const secrets: DeployPlanSecretCheck[] = secretReqs.map((req) => ({
    name: req.name,
    ...(req.ref ? { ref: req.ref } : {}),
    requiredByBrick: req.requiredByBrick,
    ...(req.optional ? { optional: true } : {}),
    ...(req.generate ? { generate: req.generate } : {}),
    status: configuredSet.has(req.name)
      ? "present"
      : req.optional
        ? "optional_missing"
        : req.generate && target.envName === "preview"
          ? "will_generate"
          : "missing",
  }));
  return secrets;
}

/** What stops this deploy before the lock and the graphs are looked at: stub identity, unsigned webhooks, readiness, secrets. */
function preflightBlockers(target: DeployTarget, input: ProvisionerPlanInput, secrets: DeployPlanSecretCheck[], missingSecrets: string[]): DeployPlanBlocker[] {
  const envState = input.envState;
  const blockers: DeployPlanBlocker[] = [];
  const effectiveIdentity = input.blueprintIdentity ?? input.identity;

  if (target.envName === "production" && effectiveIdentity === "stub") {
    blockers.push({
      code: "PRODUCTION_IDENTITY_STUB_FORBIDDEN",
      message:
        'Production deployments cannot use stub identity (identity: "stub"). Enable Better Auth (core-auth) or another user-identity provider before deploying to production.',
      remediation: 'Switch blueprint identity from "stub" to "core-auth" (Better Auth).',
    });
  }

  const unsignedWebhooks = unsignedWebhooksBlocker(target.envName, input, [...(input.configuredSecrets ?? []), ...(envState?.configuredSecrets ?? [])]);
  if (unsignedWebhooks) blockers.push(unsignedWebhooks);

  const readinessIssues = (input.readinessIssues ?? []).filter((issue) => issue.code !== "UNBOUND_BRICK_SECRET");
  if (readinessIssues.length > 0) {
    blockers.push({
      code: "READINESS_NOT_READY",
      message: readinessIssues.map((i) => i.message).join("; "),
      remediation: "Resolve all blueprint readiness errors in Studio before deploying.",
    });
  }

  if (missingSecrets.length > 0) {
    blockers.push({
      code: "MISSING_REQUIRED_SECRETS",
      message: `Missing required secrets: ${missingSecrets.join(", ")}`,
      remediation: secrets.some((s) => s.status === "missing" && s.generate)
        ? "Production never generates a secret: bind a value in Studio (Connections/secrets) or promote from preview, where Studio generates it on an approved deploy."
        : "Provide values for all missing required secrets in the preflight checklist or Connections view.",
    });
  }
  return blockers;
}

/** The lock, migration classes and brick moves come from the shared planner, the same one the provisioner's planDeploy uses. */
function planLock(
  input: ProvisionerPlanInput,
  appliedMigrationNames: AppliedMigrationSet,
): { lockPlan: ProvisionerPlanResult["lockPlan"]; blockers: DeployPlanBlocker[] } {
  const envState = input.envState;
  const blockers: DeployPlanBlocker[] = [];
  let lockPlan: ProvisionerPlanResult["lockPlan"];
  if (input.lock) {
    const applied = new Map<string, string | null>([...appliedMigrationNames].map((name) => [name, null]));
    const migrationPlan = planMigrations(input.migrations ?? [], applied, { allowDestructive: true }); // destructive migrations are Studio's own warning and confirmation, not a second blocker here
    const changes = planLockChanges(envState?.previousLock, input.lock, {
      ...(input.allowMajor !== undefined ? { allowMajor: input.allowMajor } : {}),
      ...(input.acknowledgeUpgrades !== undefined ? { acknowledgeUpgrades: input.acknowledgeUpgrades } : {}),
      ...(input.catalog ? { catalog: input.catalog } : {}),
    });
    lockPlan = {
      migrations: migrationPlan.migrations,
      bricks: changes.bricks,
      settings: changes.settings,
      ...(changes.settingsUpgrade ? { settingsUpgrade: changes.settingsUpgrade } : {}),
    };
    for (const block of changes.blocks) {
      blockers.push({
        code: block.code,
        message: block.message,
        remediation:
          block.code === "BRICK_MAJOR_UNACKNOWLEDGED"
            ? "Review the brick's changelog, then plan again acknowledging the major (acknowledgeUpgrades)."
            : "Fix the saved setting named in the message, then plan again.",
      });
    }
  }
  return { lockPlan, blockers };
}

/** Graph static budget check (UC7.4) */
function graphBudgetBlockers(target: DeployTarget, input: ProvisionerPlanInput): DeployPlanBlocker[] {
  const blockers: DeployPlanBlocker[] = [];
  const accountPlan: "free" | "paid" = (target as { accountPlan?: "free" | "paid" }).accountPlan ?? input.accountPlan ?? "free";

  const targetRegistry = input.registry ?? toyRegistry;
  const graphsToCheck: Array<{ nodes: GraphNode[]; edges: GraphEdge[] }> = [];

  if (input.graph) {
    graphsToCheck.push(input.graph);
  }
  if (input.graphs) {
    for (const g of Object.values(input.graphs)) {
      if (typeof g === "string") {
        try {
          const parsed = JSON.parse(g);
          if (parsed && Array.isArray(parsed.nodes) && Array.isArray(parsed.edges)) {
            graphsToCheck.push(parsed);
          }
        } catch {
          // ignore unparseable here; graph-run will reject
        }
      }
    }
  }

  for (const g of graphsToCheck) {
    const budgetIssues = checkGraphBudget(g, targetRegistry, accountPlan);
    for (const issue of budgetIssues) {
      if (issue.severity === "error") {
        blockers.push({
          code: issue.code,
          message: `Graph budget exceeded [${issue.code}]: ${issue.message}`,
          remediation: issue.fix,
        });
      }
    }
  }
  return blockers;
}

export function computeDeployPlanFromResolvedState(params: {
  target: DeployTarget;
  scriptName: string;
  databaseName: string;
  input: ProvisionerPlanInput;
  existingScript: CloudflareWorkerScriptState | null;
  dbExists: boolean;
  /** Keyed by migrationKey (a renumbered migration has run). */
  appliedMigrationNames: AppliedMigrationSet;
}): ProvisionerPlanResult {
  const { target, scriptName, databaseName, input, existingScript, dbExists, appliedMigrationNames } = params;

  const envState = input.envState;
  const actions: ProvisionerResourceAction[] = [];

  const createDatabase = !dbExists;
  if (createDatabase) {
    actions.push({
      kind: "d1_database",
      name: databaseName,
      action: "create",
      summary: `Create D1 database ${databaseName}`,
    });
  } else {
    actions.push({
      kind: "d1_database",
      name: databaseName,
      action: "unchanged",
      summary: `D1 database ${databaseName} already provisioned`,
    });
  }

  const pendingMigrations: string[] = [];
  const pendingMigrationSql: Record<string, string> = {};
  const pendingMigrationItems: ProvisionerMigrationItem[] = [];
  // What ran is on record. This build's migration of the same name can say something else (an entity that changed since).
  const previouslyAppliedSql: string[] = [];

  for (const mig of input.migrations ?? []) {
    const alreadyApplied = appliedMigrationNames.has(mig.name);
    if (alreadyApplied) {
      previouslyAppliedSql.push(mig.sql);
    } else {
      pendingMigrations.push(mig.name);
      pendingMigrationSql[mig.name] = mig.sql;
      pendingMigrationItems.push(mig);
    }
    actions.push({
      kind: "d1_migration",
      name: mig.name,
      action: alreadyApplied ? "unchanged" : "create",
      summary: alreadyApplied ? `D1 migration ${mig.name} already applied` : `Apply D1 migration ${mig.name}`,
    });
  }

  const destructiveWarnings = analyzeSqlMigrations(pendingMigrationItems, {
    previousSchemas: envState?.previousTableSchemas,
    previousSql: [...previouslyAppliedSql, ...(envState?.previousSchemaSql ?? [])],
  });

  const currentBuildHash =
    envState?.currentBuildHash !== undefined
      ? envState.currentBuildHash
      : envState?.buildHash !== undefined
        ? envState.buildHash
        : (existingScript?.buildHash ?? existingScript?.sha256 ?? null);

  const nextBuildHash = input.buildHash;
  const currentCodeHash = envState?.currentCodeHash ?? envState?.codeHash ?? existingScript?.codeHash ?? existingScript?.sha256 ?? null;
  const nextCodeHash = input.codeHash ?? input.bundle.sha256;
  const currentGraphHash = envState?.currentGraphHash ?? envState?.graphHash ?? existingScript?.graphHash ?? null;
  const nextGraphHash = input.graphHash ?? input.bundle.sha256.slice(0, 12);

  const isFirstDeploy = !existingScript && currentBuildHash === null && createDatabase;

  const codeOnlyUnchanged = Boolean(existingScript || currentBuildHash !== null) && currentCodeHash !== null && currentCodeHash === nextCodeHash;

  const graphOnlyChanged =
    !isFirstDeploy && codeOnlyUnchanged && currentGraphHash !== null && currentGraphHash !== nextGraphHash && pendingMigrations.length === 0;

  const fullBuildUnchanged =
    Boolean(existingScript || currentBuildHash !== null) &&
    !graphOnlyChanged &&
    (currentBuildHash === nextBuildHash || (existingScript !== null && (existingScript.codeHash ?? existingScript.sha256) === nextCodeHash));

  const workerChanged = !isFirstDeploy ? !fullBuildUnchanged && !graphOnlyChanged : true;

  if (!existingScript && currentBuildHash === null) {
    actions.push({
      kind: "worker_script",
      name: scriptName,
      action: "create",
      summary: `Create Worker script ${scriptName} (${input.bundle.sha256.slice(0, 12)})`,
    });
  } else if (workerChanged) {
    actions.push({
      kind: "worker_script",
      name: scriptName,
      action: "update",
      summary: `Update Worker script ${scriptName} (${(currentBuildHash ?? existingScript?.sha256 ?? "none").slice(0, 8)} -> ${nextBuildHash.slice(0, 8)})`,
    });
  } else {
    actions.push({
      kind: "worker_script",
      name: scriptName,
      action: "unchanged",
      summary: `Worker script ${scriptName} unchanged (${nextBuildHash.slice(0, 12)})`,
    });
  }

  if (graphOnlyChanged) {
    actions.push({
      kind: "graph",
      name: databaseName,
      action: "update",
      summary: `Hot-apply workflow graphs & schedules to D1 ${databaseName} (${(currentGraphHash ?? "none").slice(0, 8)} -> ${nextGraphHash.slice(0, 8)}) — Live without redeploy`,
    });
  }

  const existingQueueSet = new Set<string>(envState?.existingQueues ?? envState?.queues ?? (fullBuildUnchanged ? (input.queues ?? []) : []));
  const queueDiffs: DeployPlan["queues"] = [];
  for (const q of input.queues ?? []) {
    const qAction: "create" | "update" | "unchanged" = existingQueueSet.has(q) ? "unchanged" : "create";
    queueDiffs.push({
      queueName: q,
      action: qAction,
    });
    actions.push({
      kind: "queue",
      name: q,
      action: qAction,
      summary: qAction === "unchanged" ? `Cloudflare Queue ${q} unchanged` : `Ensure Cloudflare Queue ${q}`,
    });
  }

  const currentCrons = [...(envState?.currentCrons ?? envState?.cronTriggers ?? existingScript?.cronTriggers ?? [])];
  const nextCrons = [...(input.cronTriggers ?? [])];
  const existingCronSet = new Set(currentCrons);
  const cronsChanged = currentCrons.length !== nextCrons.length || nextCrons.some((c) => !existingCronSet.has(c));

  for (const cron of nextCrons) {
    const cronUnchanged = existingCronSet.has(cron);
    actions.push({
      kind: "cron_trigger",
      name: cron,
      action: cronUnchanged ? "unchanged" : "update",
      summary: cronUnchanged ? `Cron Trigger "${cron}" unchanged on ${scriptName}` : `Configure Cron Trigger "${cron}" on ${scriptName}`,
    });
  }

  const existingWorkflowMap = new Map<string, string>();
  for (const wf of envState?.existingWorkflows ?? envState?.workflows ?? []) {
    const wfName = wf.workflowName ?? wf.name ?? "";
    if (wfName) {
      existingWorkflowMap.set(wfName, wf.className);
    }
  }
  if (fullBuildUnchanged && existingWorkflowMap.size === 0) {
    for (const wf of input.workflows ?? []) {
      existingWorkflowMap.set(wf.name, wf.className);
    }
  }

  const workflowDiffs: DeployPlan["workflows"] = [];
  for (const wf of input.workflows ?? []) {
    const prevClass = existingWorkflowMap.get(wf.name);
    const wfAction: "create" | "update" | "unchanged" =
      prevClass === undefined ? "create" : prevClass === wf.className && !workerChanged ? "unchanged" : "update";
    workflowDiffs.push({
      workflowName: wf.name,
      className: wf.className,
      action: wfAction,
    });
    actions.push({
      kind: "workflow",
      name: wf.name,
      action: wfAction,
      summary: wfAction === "unchanged" ? `Workflow ${wf.name} (${wf.className}) unchanged` : `Register Workflow ${wf.name} (${wf.className})`,
    });
  }

  const secrets = planSecrets(target, input, existingScript);
  const missingSecrets = secrets.filter((s) => s.status === "missing").map((s) => s.name);

  const blockers = preflightBlockers(target, input, secrets, missingSecrets);
  const { lockPlan, blockers: lockBlockers } = planLock(input, appliedMigrationNames);
  blockers.push(...lockBlockers, ...graphBudgetBlockers(target, input));

  const changes = actions.filter((a) => a.action !== "unchanged").length;
  const noChanges = !graphOnlyChanged && changes === 0;

  let planAction: DeployPlanAction;
  if (isFirstDeploy) {
    planAction = "create";
  } else if (graphOnlyChanged) {
    planAction = "hot_apply_graphs";
  } else if (noChanges) {
    planAction = "noop";
  } else {
    planAction = "update";
  }

  return {
    target,
    scriptName,
    databaseName,
    buildHash: nextBuildHash,
    ...(input.codeHash ? { codeHash: input.codeHash } : {}),
    graphHash: nextGraphHash,
    noChanges,
    changes,
    actions,
    missingSecrets,
    action: planAction,
    worker: {
      scriptName,
      currentBuildHash,
      nextBuildHash,
      changed: workerChanged,
    },
    d1: {
      databaseName,
      createDatabase,
      pendingMigrations,
      pendingMigrationSql,
      destructiveWarnings,
    },
    queues: queueDiffs,
    cronTriggers: {
      currentCrons,
      nextCrons,
      schedulesCount: nextCrons.length,
      changed: cronsChanged,
    },
    workflows: workflowDiffs,
    secrets,
    blockers,
    ...(lockPlan ? { lockPlan } : {}),
  };
}

export function computeDeployPlan(
  rawTarget: DeployTarget,
  buildArtifact: DeployBuildArtifactInput,
  envState?: DeployPlanEnvironmentState,
): ProvisionerPlanResult {
  const target = DeployTargetSchema.parse(rawTarget);
  const input = normalizeArtifactToPlanInput(target, buildArtifact, envState);
  const { scriptName, databaseName } = deriveEnvironmentResourceNames(input.project, target);

  const dbExists =
    envState?.databaseExists !== undefined
      ? envState.databaseExists
      : Boolean(
          envState?.deployedRev || envState?.currentBuildHash || envState?.buildHash || (envState?.appliedMigrations && envState.appliedMigrations.length > 0),
        );

  const existingBuildHash = envState?.currentBuildHash ?? envState?.buildHash ?? null;
  const existingCodeHash = envState?.currentCodeHash ?? envState?.codeHash ?? existingBuildHash;

  const syntheticExistingScript: CloudflareWorkerScriptState | null = existingBuildHash
    ? {
        scriptName,
        versionId: `ver_${existingBuildHash.slice(0, 8)}`,
        sha256: existingCodeHash ?? existingBuildHash,
        code: "export default {};",
        bindings: [],
        cronTriggers: envState?.currentCrons ?? envState?.cronTriggers ?? [],
        secrets: envState?.configuredSecrets ?? envState?.presentSecrets ?? [],
        updatedAt: new Date(0).toISOString(),
      }
    : null;

  return computeDeployPlanFromResolvedState({
    target,
    scriptName,
    databaseName,
    input,
    existingScript: syntheticExistingScript,
    dbExists,
    appliedMigrationNames: new AppliedMigrationSet(envState?.appliedMigrations ?? []),
  });
}

export function validateDeployPlan(plan: DeployPlan): {
  valid: boolean;
  blockers: DeployPlanBlocker[];
} {
  const unsignedBlocker = plan.blockers?.find((b) => b.code.startsWith("DEPLOY_UNSIGNED_WEBHOOKS_"));
  if (unsignedBlocker) {
    const error = new Error(`Deployment plan blocked [${unsignedBlocker.code}]: ${unsignedBlocker.message}`);
    (error as any).code = unsignedBlocker.code;
    throw error;
  }
  if (plan.blockers && plan.blockers.length > 0) {
    const error = new Error(`Deployment plan blocked [${plan.blockers[0]!.code}]: ${plan.blockers.map((b) => b.message).join("; ")}`);
    (error as any).code = plan.blockers[0]!.code;
    throw error;
  }
  return { valid: true, blockers: [] };
}
