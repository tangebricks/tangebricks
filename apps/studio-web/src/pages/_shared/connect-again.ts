import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { CLOUDFLARE_SIGN_IN_COPY, needsConnectAgain } from "../../copy/cloudflare-sign-in.ts";
import { connectCloudflareHere } from "../../data/cloudflare-sign-in.ts";
import { environmentsKey, fetchEnvironments } from "../../data/environments.ts";
import type { EnvironmentsPayload } from "../../data/environments.ts";
import { activeRoleOf, can, useCan } from "../../data/permissions.ts";
import { useStudioStore } from "../../store.ts";

/**
 * Story 16.6: "Connect again", where a deploy, a plan, a rollback or a drift check says that Studio's access to the
 * account ended. The connect sheet opens over the page the person is on, for the connection this environment deploys
 * with; connecting replaces it for every project of the organization. Null for any other code.
 */
export function useConnectAgain(env: string) {
  const client = useQueryClient();
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const gate = useCan("manage_connections");
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  return (code: string | null | undefined, before?: () => void) => {
    if (!needsConnectAgain(code)) return null;
    return {
      label: CLOUDFLARE_SIGN_IN_COPY.again,
      disabledReason: gate.allowed ? null : (gate.reason ?? ""),
      onClick: () => {
        if (!can("manage_connections", activeRoleOf(useStudioStore.getState())).allowed) return;
        // The sheet this was asked from closes first: one sheet at a time.
        before?.();
        const open = (known: EnvironmentsPayload | undefined) => {
          const record = known?.environments.find((e) => e.envName === env);
          connectCloudflareHere({
            projectId,
            orgId,
            replacing: record?.target.tokenRef ? { tokenRef: record.target.tokenRef, accountName: record.accountName || null, ended: true } : null,
          });
        };
        const known = client.getQueryData<EnvironmentsPayload>(environmentsKey(projectId ?? ""));
        if (known || !projectId) return open(known);
        // Not loaded on this page: without the old connection, the new one would stand beside it instead of replacing it.
        const page = router?.state.location.pathname;
        // Someone who went on to another page meanwhile is not interrupted there.
        const openHere = (loaded?: EnvironmentsPayload) => (router?.state.location.pathname === page ? open(loaded) : undefined);
        void fetchEnvironments(client, projectId, orgId).then(openHere, () => openHere());
      },
    };
  };
}
