import { ArrowCounterClockwiseIcon, FlaskIcon, GlobeIcon, RocketLaunchIcon, TestTubeIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { EnvironmentDeploymentRecordPayload, EnvironmentHealthPayload, ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../../api.ts";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import type { Permission } from "../../data/permissions.ts";
import { EnvironmentCard } from "../../ui/environment-card.tsx";
import type { EnvironmentCardAction } from "../../ui/environment-card.tsx";
import {
  DEPLOY_ENVIRONMENTS,
  environmentHealth,
  environmentMeta,
  isDeployed,
  liveDeployment,
  previousDeployment,
  sandboxHealth,
  sandboxMeta,
  sandboxRevision,
} from "./deploy-face.ts";
import type { DeployEnvironment } from "./deploy-face.ts";
import { DriftCheck } from "./drift-check.tsx";

// Story 11.1 (EXPERIENCE.md Deploys; component-specs 9): the three environment cards. A card shows its environment (the
// whole card) and carries Deploy and Roll back. Deploy opens the deploy plan sheet through the shell (story 11.3; the
// Sandbox card's too); Roll back opens the rollback sheet (story 11.5) on the deploy before the live one.

const ICONS: Record<DeployEnvironment, Icon> = { production: GlobeIcon, preview: TestTubeIcon, sandbox: FlaskIcon };

interface HealthRead {
  data?: EnvironmentHealthPayload;
  isError: boolean;
  isPending: boolean;
}

export interface EnvironmentCardsProps {
  selected: DeployEnvironment;
  onSelect: (env: DeployEnvironment) => void;
  records: Partial<Record<"preview" | "production", ProjectDeployEnvironmentRecord>>;
  sandbox: StudioSandboxSummaryPayload | null;
  health: Record<"preview" | "production", HealthRead>;
  /** The project's latest revision, to count what is not live yet. */
  currentRevision: number | null;
  deployGate: Permission;
  rollbackGate: Permission;
  onDeploy: (env: DeployEnvironment) => void;
  onRollback: (env: "preview" | "production", target: EnvironmentDeploymentRecordPayload, current: EnvironmentDeploymentRecordPayload | null) => void;
  now: number;
}

export function EnvironmentCards({
  selected,
  onSelect,
  records,
  sandbox,
  health,
  currentRevision,
  deployGate,
  rollbackGate,
  onDeploy,
  onRollback,
  now,
}: EnvironmentCardsProps) {
  return (
    <ul aria-label={DEPLOYS_COPY.environmentsLabel} className="grid min-w-0 grid-cols-3 gap-3">
      {DEPLOY_ENVIRONMENTS.map((env) => {
        const name = environmentName(env);
        if (env === "sandbox") {
          const rev = sandboxRevision(sandbox);
          // Story 11.3: the sandbox's Deploy opens the deploy plan sheet on it (not once the app moved to the user's account).
          const sandboxActions: EnvironmentCardAction[] =
            deployGate.allowed && sandbox?.status !== "promoted"
              ? [{ label: DEPLOYS_COPY.deploy(name), icon: RocketLaunchIcon, onClick: () => onDeploy("sandbox"), testId: "deploys-env-deploy-sandbox" }]
              : [];
          return (
            <li key={env} className="min-w-0">
              <EnvironmentCard
                name={name}
                purpose={DEPLOYS_COPY.purpose.sandbox}
                icon={ICONS.sandbox}
                health={sandboxHealth(sandbox)}
                revision={rev !== null ? DEPLOYS_COPY.revision(rev) : DEPLOYS_COPY.noRevision}
                live={rev !== null && sandbox?.status === "active"}
                revisionLabel={DEPLOYS_COPY.revisionLabel}
                meta={sandboxMeta(sandbox)}
                selected={selected === "sandbox"}
                onOpen={() => onSelect("sandbox")}
                actions={sandboxActions}
                testId="deploys-env-card-sandbox"
                revisionTestId="deploys-env-revision-sandbox"
                healthTestId="deploys-env-health-sandbox"
              />
            </li>
          );
        }
        const record = records[env];
        const deployments = record?.deployments ?? [];
        const target = previousDeployment(deployments);
        const actions: EnvironmentCardAction[] = [];
        if (deployGate.allowed) {
          actions.push({ label: DEPLOYS_COPY.deploy(name), icon: RocketLaunchIcon, onClick: () => onDeploy(env), testId: `deploys-env-deploy-${env}` });
        }
        // Story 11.5: Roll back opens the rollback sheet on the deploy before the live one (the sheet asks the role again).
        // Story 13.4: the live one is the newest that succeeded and the target the last success before it.
        if (rollbackGate.allowed && target) {
          actions.push({
            label: DEPLOYS_COPY.rollBack,
            icon: ArrowCounterClockwiseIcon,
            onClick: () => onRollback(env, target, liveDeployment(deployments)),
            testId: `deploys-env-rollback-${env}`,
          });
        }
        return (
          <li key={env} className="min-w-0">
            <EnvironmentCard
              name={name}
              purpose={DEPLOYS_COPY.purpose[env]}
              icon={ICONS[env]}
              health={environmentHealth(record, health[env])}
              revision={isDeployed(record) ? DEPLOYS_COPY.revision(record.deployedRev) : DEPLOYS_COPY.noRevision}
              live={isDeployed(record)}
              revisionLabel={DEPLOYS_COPY.revisionLabel}
              meta={environmentMeta(record, currentRevision, now)}
              selected={selected === env}
              onOpen={() => onSelect(env)}
              actions={actions}
              testId={`deploys-env-card-${env}`}
              revisionTestId={`deploys-env-revision-${env}`}
              healthTestId={`deploys-env-health-${env}`}
            />
            <DriftCheck env={env} record={record} />
          </li>
        );
      })}
    </ul>
  );
}
