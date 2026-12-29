import type { DeployTarget } from "./deploy-target.ts";
import type {
  DeployBuildArtifactInput,
  DeployPlan,
  DeployPlanEnvironmentState,
  DeployPlanSecretRequirement,
  ProvisionerApplyInput,
  ProvisionerDeploymentStep,
  ProvisionerDestroyInput,
  ProvisionerMigrationItem,
  ProvisionerPlanInput,
  ProvisionerPutGraphInput,
  ProvisionerPutSecretInput,
  ProvisionerStepStartListener,
} from "./provisioner-types.ts";

function isDeployTargetLike(value: unknown): value is DeployTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    ((value as { type?: unknown }).type === "byoc" || (value as { type?: unknown }).type === "platform-sandbox")
  );
}

export function normalizeArtifactToPlanInput(
  rawTarget: DeployTarget,
  artifact: DeployBuildArtifactInput,
  envStateArg?: DeployPlanEnvironmentState,
  actor = "studio_plan",
  deployId = "dep_plan",
): ProvisionerPlanInput {
  const defaultProject = rawTarget.type === "platform-sandbox" ? (rawTarget.projectId ?? "project") : "project";
  const project = artifact.project ?? artifact.blueprint?.project ?? defaultProject;
  const normalizedMigrations: ProvisionerMigrationItem[] = [];
  if (Array.isArray(artifact.migrations)) {
    for (const m of artifact.migrations) {
      const name = m.name ?? m.migrationName ?? "0001_migration.sql";
      normalizedMigrations.push({
        name,
        sql: m.sql,
        sha256: m.sha256 ?? `sha256_${name}`,
      });
    }
  } else if (artifact.migrations && typeof artifact.migrations === "object") {
    for (const [name, sql] of Object.entries(artifact.migrations)) {
      normalizedMigrations.push({
        name,
        sql,
        sha256: `sha256_${name}`,
      });
    }
  }
  const secretRequirements: DeployPlanSecretRequirement[] = [];
  const requiredSecretNames: string[] = [];
  for (const req of artifact.requiredSecrets ?? []) {
    if (typeof req === "string") {
      requiredSecretNames.push(req);
      secretRequirements.push({
        name: req,
        requiredByBrick: "blueprint",
      });
    } else {
      requiredSecretNames.push(req.name);
      secretRequirements.push(req);
    }
  }
  return {
    target: rawTarget,
    project,
    actor,
    deployId,
    buildHash: artifact.buildHash,
    codeHash: artifact.codeHash,
    graphHash: artifact.graphHash,
    bundle: {
      code: artifact.bundle?.code ?? "export default {};",
      sha256: artifact.bundle?.sha256 ?? artifact.codeHash ?? artifact.buildHash,
    },
    migrations: normalizedMigrations,
    queues: artifact.queues ?? [],
    cronTriggers: artifact.cronTriggers ?? [],
    workflows: (artifact.workflows ?? []).map((wf) => ({
      name: wf.workflowName ?? wf.name ?? "workflow",
      className: wf.className,
    })),
    requiredSecrets: requiredSecretNames,
    secretRequirements,
    configuredSecrets: envStateArg?.configuredSecrets ?? envStateArg?.presentSecrets ?? artifact.configuredSecrets ?? [],
    identity: artifact.identity ?? artifact.blueprint?.identity,
    blueprintIdentity: artifact.blueprint?.identity ?? artifact.identity,
    readinessIssues: artifact.readinessIssues ?? artifact.readiness?.needs ?? [],
    envState: envStateArg,
    ...(artifact.vars ? { vars: artifact.vars } : {}),
    ...(artifact.envVars ? { envVars: artifact.envVars } : {}),
    ...(artifact.graphs ? { graphs: artifact.graphs } : {}),
    ...(artifact.graph ? { graph: artifact.graph } : {}),
    ...(artifact.accountPlan ? { accountPlan: artifact.accountPlan } : {}),
    ...(artifact.registry ? { registry: artifact.registry } : {}),
    ...(artifact.lock ? { lock: artifact.lock } : {}),
    ...(artifact.catalog ? { catalog: artifact.catalog } : {}),
    ...(artifact.allowMajor !== undefined ? { allowMajor: artifact.allowMajor } : {}),
    ...(artifact.acknowledgeUpgrades !== undefined ? { acknowledgeUpgrades: artifact.acknowledgeUpgrades } : {}),
  };
}

export function normalizePlanCallArguments(
  inputOrTargetOrArtifact: ProvisionerPlanInput | DeployTarget | DeployBuildArtifactInput,
  buildArtifactOrTarget?: DeployBuildArtifactInput | DeployTarget,
  envStateArg?: DeployPlanEnvironmentState,
): ProvisionerPlanInput {
  if (
    typeof inputOrTargetOrArtifact === "object" &&
    inputOrTargetOrArtifact !== null &&
    "target" in inputOrTargetOrArtifact &&
    ("bundle" in inputOrTargetOrArtifact || "buildHash" in inputOrTargetOrArtifact)
  ) {
    const planIn = inputOrTargetOrArtifact as ProvisionerPlanInput;
    return {
      ...planIn,
      bundle: planIn.bundle ?? {
        code: "export default {};",
        sha256: planIn.codeHash ?? planIn.buildHash,
      },
    };
  }
  if (isDeployTargetLike(inputOrTargetOrArtifact)) {
    const artifact = buildArtifactOrTarget && !isDeployTargetLike(buildArtifactOrTarget) ? buildArtifactOrTarget : { buildHash: "sha256_empty" };
    return normalizeArtifactToPlanInput(inputOrTargetOrArtifact, artifact, envStateArg);
  }
  if (isDeployTargetLike(buildArtifactOrTarget)) {
    const artifact = inputOrTargetOrArtifact as DeployBuildArtifactInput;
    return normalizeArtifactToPlanInput(buildArtifactOrTarget, artifact, envStateArg);
  }
  throw new Error("Invalid arguments passed to DeployProvisioner.plan()");
}

export function normalizeApplyCallArguments(
  inputOrTargetOrArtifact: ProvisionerApplyInput | DeployTarget | DeployBuildArtifactInput,
  planOrArtifactOrTarget?: DeployPlan | DeployBuildArtifactInput | DeployTarget,
  artifactArg?: DeployBuildArtifactInput,
  options?: {
    actor?: string;
    deployId?: string;
    onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
    onStepStart?: ProvisionerStepStartListener;
  },
): ProvisionerApplyInput {
  if (
    typeof inputOrTargetOrArtifact === "object" &&
    inputOrTargetOrArtifact !== null &&
    "target" in inputOrTargetOrArtifact &&
    ("bundle" in inputOrTargetOrArtifact || "buildHash" in inputOrTargetOrArtifact)
  ) {
    const applyIn = inputOrTargetOrArtifact as ProvisionerApplyInput;
    return {
      ...applyIn,
      bundle: applyIn.bundle ?? {
        code: "export default {};",
        sha256: applyIn.codeHash ?? applyIn.buildHash,
      },
    };
  }

  let rawTarget: DeployTarget;
  let artifact: DeployBuildArtifactInput;
  if (isDeployTargetLike(inputOrTargetOrArtifact)) {
    rawTarget = inputOrTargetOrArtifact;
    artifact =
      artifactArg ??
      (planOrArtifactOrTarget && !isDeployTargetLike(planOrArtifactOrTarget) && "buildHash" in planOrArtifactOrTarget
        ? (planOrArtifactOrTarget as DeployBuildArtifactInput)
        : { buildHash: "sha256_empty" });
  } else if (isDeployTargetLike(planOrArtifactOrTarget)) {
    rawTarget = planOrArtifactOrTarget;
    artifact = inputOrTargetOrArtifact as DeployBuildArtifactInput;
  } else {
    throw new Error("Invalid arguments passed to DeployProvisioner.apply()");
  }

  const artifactWithMeta = artifact as DeployBuildArtifactInput & {
    actor?: string;
    deployId?: string;
    onStep?: (step: ProvisionerDeploymentStep) => void | Promise<void>;
  };
  const base = normalizeArtifactToPlanInput(
    rawTarget,
    artifact,
    undefined,
    options?.actor ?? artifactWithMeta.actor ?? "studio_apply",
    options?.deployId ?? artifactWithMeta.deployId ?? "dep_apply",
  );
  return {
    ...base,
    graphs: artifact.graphs,
    schedules: artifact.schedules,
    secrets: artifact.secrets,
    onStep: options?.onStep ?? artifactWithMeta.onStep,
    onStepStart: options?.onStepStart ?? artifactWithMeta.onStepStart,
  };
}

export function normalizePutGraphCallArguments(
  inputOrTargetOrGraphs: ProvisionerPutGraphInput | DeployTarget | Record<string, string> | Array<{ id: string; [key: string]: unknown }>,
  graphsOrTarget?: Record<string, string> | Array<{ id: string; [key: string]: unknown }> | DeployTarget,
  schedulesArg?: Array<Record<string, unknown> | string>,
  options?: {
    project?: string;
    actor?: string;
    deployId?: string;
    graphHash?: string;
    cronTriggers?: string[];
  },
): ProvisionerPutGraphInput {
  if (
    typeof inputOrTargetOrGraphs === "object" &&
    inputOrTargetOrGraphs !== null &&
    !Array.isArray(inputOrTargetOrGraphs) &&
    "target" in inputOrTargetOrGraphs &&
    isDeployTargetLike((inputOrTargetOrGraphs as { target?: unknown }).target)
  ) {
    return inputOrTargetOrGraphs as ProvisionerPutGraphInput;
  }

  let rawTarget: DeployTarget;
  let graphsSource: Record<string, string> | Array<{ id: string; [key: string]: unknown }> | undefined;
  if (isDeployTargetLike(inputOrTargetOrGraphs)) {
    rawTarget = inputOrTargetOrGraphs;
    graphsSource = !isDeployTargetLike(graphsOrTarget) ? graphsOrTarget : undefined;
  } else if (isDeployTargetLike(graphsOrTarget)) {
    rawTarget = graphsOrTarget;
    graphsSource = inputOrTargetOrGraphs as Record<string, string> | Array<{ id: string; [key: string]: unknown }>;
  } else {
    throw new Error("Invalid arguments passed to DeployProvisioner.putGraph()");
  }

  const graphsRecord: Record<string, string> = {};
  if (Array.isArray(graphsSource)) {
    for (const wf of graphsSource) {
      graphsRecord[wf.id] = JSON.stringify(wf);
    }
  } else if (graphsSource && typeof graphsSource === "object") {
    if (
      "id" in graphsSource &&
      typeof (graphsSource as { id?: unknown }).id === "string" &&
      ("nodes" in graphsSource || "edges" in graphsSource || "trigger" in graphsSource)
    ) {
      const singleWf = graphsSource as { id: string; [key: string]: unknown };
      graphsRecord[singleWf.id] = JSON.stringify(singleWf);
    } else {
      for (const [k, v] of Object.entries(graphsSource)) {
        graphsRecord[k] = typeof v === "string" ? v : JSON.stringify(v);
      }
    }
  }
  const firstGraphId = Object.keys(graphsRecord)[0] ?? "wf_default";
  const defaultProject = rawTarget.type === "platform-sandbox" ? (rawTarget.projectId ?? "project") : "project";
  return {
    target: rawTarget,
    project: options?.project ?? defaultProject,
    actor: options?.actor ?? "studio_hot_apply",
    deployId: options?.deployId ?? "dep_hot_apply",
    graphId: firstGraphId,
    graphJson: graphsRecord[firstGraphId] ?? "{}",
    graphs: graphsRecord,
    schedules: schedulesArg,
    graphHash: options?.graphHash ?? `sha256_graph_${Object.keys(graphsRecord).join("_")}_${(graphsRecord[firstGraphId] ?? "").length}`,
    cronTriggers: options?.cronTriggers,
  };
}

export function normalizePutSecretCallArguments(
  inputOrTarget: ProvisionerPutSecretInput | DeployTarget,
  secretName?: string,
  secretValue?: string,
  options?: {
    project?: string;
    actor?: string;
    deployId?: string;
  },
): ProvisionerPutSecretInput {
  if ("target" in inputOrTarget) {
    return inputOrTarget;
  }
  const defaultProject = inputOrTarget.type === "platform-sandbox" ? (inputOrTarget.projectId ?? "project") : "project";
  return {
    target: inputOrTarget,
    project: options?.project ?? defaultProject,
    actor: options?.actor ?? "studio_secret",
    deployId: options?.deployId ?? "dep_secret",
    secretName: secretName ?? "SECRET",
    secretValue: secretValue ?? "",
  };
}

export function normalizeDestroyCallArguments(
  inputOrTarget: ProvisionerDestroyInput | DeployTarget,
  options?: {
    project?: string;
    actor?: string;
    deployId?: string;
  },
): ProvisionerDestroyInput {
  if ("target" in inputOrTarget) {
    return inputOrTarget;
  }
  const defaultProject = inputOrTarget.type === "platform-sandbox" ? (inputOrTarget.projectId ?? "project") : "project";
  return {
    target: inputOrTarget,
    project: options?.project ?? defaultProject,
    actor: options?.actor ?? "studio_destroy",
    deployId: options?.deployId ?? "dep_destroy",
  };
}
