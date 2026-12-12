import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { StudioApiError, checkProjectEnvironmentDrift } from "../../api.ts";
import type { ProjectDeployEnvironmentRecord } from "../../api.ts";
import { DRIFT_COPY as copy } from "../../copy/drift.ts";
import { describeError } from "../../copy/errors.ts";
import { ENVIRONMENTS_UPDATED_EVENT, environmentsKey } from "../../data/environments.ts";
import { activeRoleOf, can, useCan } from "../../data/permissions.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Tag } from "../../ui/tag.tsx";

// Story 11.10: the drift check of one environment, moved from the legacy Connections view to the Deploys page's Preview
// and Production cards. "Check drift" asks Cloudflare whether the environment still matches what Studio deployed, and
// the card shows that answer (in sync or drift, the code and graph flags, the changes made outside Studio). The check
// records nothing: the environments answer works drift out again each time it loads, so after a check the environments
// query and the shell's deploy state (the environment chip's drift line) load again to match. Before a check the card
// shows the environments answer's report if it has one, else "Not checked yet"; it never says "In sync" without one. Checking only reads, but it is offered to roles that may deploy, on
// purpose: it calls Cloudflare with the deploy token, and only those roles can act on drift (redeploy or roll back).

export interface DriftCheckProps {
  env: "preview" | "production";
  record: ProjectDeployEnvironmentRecord | undefined;
}

export function DriftCheck({ env, record }: DriftCheckProps) {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const gate = useCan("deploy");
  const client = useQueryClient();
  const check = useMutation({
    mutationFn: async () => {
      try {
        return await checkProjectEnvironmentDrift(projectId ?? "", env, orgId ? { orgId } : {});
      } catch (error) {
        throw error instanceof StudioApiError ? error : new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : copy.checkFailed);
      }
    },
    onSuccess: () => {
      if (projectId) void client.invalidateQueries({ queryKey: environmentsKey(projectId) });
      window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
    },
  });
  if (!record) return null;

  const deployed = record.deployedRev !== null && record.deployedRev !== undefined;
  // The last check's answer for this project, else what the environments answer carries.
  const checked = check.data && check.data.project === projectId ? check.data.driftReport : undefined;
  const drift = checked ?? record.driftReport ?? null;
  const blueprint = drift?.blueprintDrift;
  const outOfBand = drift?.outOfBandDrift ?? [];
  const failure = check.isError ? describeError(check.error) : null;
  const run = () => {
    if (!can("deploy", activeRoleOf(useStudioStore.getState())).allowed) return;
    check.mutate();
  };

  return (
    <div data-testid={`env-drift-${env}`} className="flex min-w-0 flex-col gap-2 pt-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span data-testid={`env-drift-status-${env}`} className="flex shrink-0">
          {!deployed ? (
            <Tag status="neutral">{copy.notDeployed}</Tag>
          ) : !drift ? (
            <Tag status="neutral">{copy.notChecked}</Tag>
          ) : (
            <Tag status={drift.inSync ? "ok" : "warn"}>{drift.inSync ? copy.inSync : copy.driftFound}</Tag>
          )}
        </span>
        {gate.allowed ? (
          <Button size="dense" variant="ghost" icon={ArrowsClockwiseIcon} loading={check.isPending} data-testid={`check-drift-button-${env}`} onClick={run}>
            {copy.check}
          </Button>
        ) : null}
      </div>
      {deployed && blueprint ? (
        <div data-testid={`blueprint-drift-summary-${env}`} className="flex min-w-0 flex-col gap-1">
          <p className="type-micro text-text-secondary">{copy.revisions(blueprint.deployedRev, blueprint.currentRev)}</p>
          {blueprint.hasCodeDrift || blueprint.hasGraphDrift ? (
            <div data-testid={`blueprint-drift-flags-${env}`} className="flex min-w-0 flex-wrap gap-2">
              {blueprint.hasCodeDrift ? (
                <span data-testid={`blueprint-code-drift-badge-${env}`} className="flex min-w-0">
                  <Tag status="warn">{copy.codeDrift}</Tag>
                </span>
              ) : null}
              {blueprint.hasGraphDrift ? (
                <span data-testid={`blueprint-graph-drift-badge-${env}`} className="flex min-w-0">
                  <Tag status="info">{copy.graphDrift}</Tag>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {outOfBand.length > 0 ? (
        <div data-testid={`out-of-band-drift-list-${env}`}>
          <Callout variant="warn" title={copy.outOfBandTitle(outOfBand.length)}>
            <ul className="flex min-w-0 flex-col gap-1">
              {outOfBand.map((item, index) => (
                <li key={`${item.resource}:${index}`} data-testid={`out-of-band-drift-item-${env}-${index}`} className="break-words">
                  {item.message}
                </li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}
      {failure ? (
        <div role="alert" data-testid={`check-drift-error-${env}`}>
          <Callout variant="danger" title={copy.checkFailed} {...(failure.details ? { details: failure.details } : {})}>
            {failure.text}
          </Callout>
        </div>
      ) : null}
    </div>
  );
}
