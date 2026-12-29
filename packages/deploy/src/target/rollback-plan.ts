import { reviewRollbackSchema } from "../rollback-review.ts";
import type { RollbackSchemaReview } from "../rollback-review.ts";
import type { DeployTarget } from "./deploy-target.ts";
import { computeDeployPlan } from "./plan.ts";
import type { ProvisionerPlanResult } from "./provisioner-types.ts";

export interface RollbackPlanSnapshot {
  deployId?: string;
  revision: number;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  appliedMigrations: string[];
  appliedMigrationSql?: Record<string, string>;
  queues?: string[];
  cronTriggers?: string[];
  workflows?: Array<{ name?: string; workflowName?: string; className: string }>;
  graphs?: Record<string, string>;
  entities?: Array<{
    name: string;
    fields: Array<{ name: string; type: string; required?: boolean }>;
  }>;
  identity?: string;
}

/**
 * Story 6.4: the plan of a code rollback. The target build goes back; no migration runs and no SQL is generated (a rollback
 * never runs "down" SQL), so the database keeps every migration it has. `rollbackSchema` says whether the older code can
 * run on that schema: a migration since the target that is not purely additive makes the code-only rollback refused.
 */
export function computeRollbackPlan(
  paramsOrTarget:
    | {
        target: DeployTarget;
        project: string;
        currentDeployment: RollbackPlanSnapshot;
        targetDeployment: RollbackPlanSnapshot;
        configuredSecrets?: string[];
      }
    | DeployTarget,
  maybeCurrentDeployment?: RollbackPlanSnapshot,
  maybeTargetDeployment?: RollbackPlanSnapshot,
  maybeProject?: string,
): ProvisionerPlanResult & { rollbackSchema: RollbackSchemaReview } {
  const params =
    "target" in paramsOrTarget
      ? paramsOrTarget
      : {
          target: paramsOrTarget,
          project: maybeProject ?? "project",
          currentDeployment: maybeCurrentDeployment!,
          targetDeployment: maybeTargetDeployment!,
        };
  const { target, project, currentDeployment, targetDeployment } = params;

  const plan = computeDeployPlan(
    target,
    {
      project,
      buildHash: targetDeployment.buildHash,
      codeHash: targetDeployment.codeHash,
      graphHash: targetDeployment.graphHash,
      bundle: {
        code: "export default {};",
        sha256: targetDeployment.codeHash,
      },
      // a rollback runs no migration: the database keeps what it has
      migrations: [],
      queues: targetDeployment.queues ?? [],
      cronTriggers: targetDeployment.cronTriggers ?? [],
      workflows: (targetDeployment.workflows ?? []).map((w) => ({
        workflowName: w.workflowName ?? w.name ?? "workflow",
        className: w.className,
      })),
      identity: targetDeployment.identity ?? "core-auth",
      configuredSecrets: params.configuredSecrets ?? [],
    },
    {
      deployedRev: currentDeployment.revision,
      currentBuildHash: currentDeployment.buildHash,
      currentCodeHash: currentDeployment.codeHash,
      currentGraphHash: currentDeployment.graphHash,
      databaseExists: true,
      appliedMigrations: currentDeployment.appliedMigrations,
      existingQueues: currentDeployment.queues ?? [],
      currentCrons: currentDeployment.cronTriggers ?? [],
      existingWorkflows: (currentDeployment.workflows ?? []).map((w) => ({
        workflowName: w.workflowName ?? w.name ?? "workflow",
        className: w.className,
      })),
    },
  );

  return { ...plan, rollbackSchema: reviewRollbackSchema(currentDeployment, targetDeployment) };
}
