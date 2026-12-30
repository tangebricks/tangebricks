import type { QueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { UseNavigateResult } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { openConnectCloudflare } from "../data/cloudflare-account.ts";
import { ENVIRONMENTS_UPDATED_EVENT, fetchEnvironments } from "../data/environments.ts";
import { activeRoleOf, can, useCan } from "../data/permissions.ts";
import { DeployPlanSheet } from "../pages/deploys/plan-sheet.tsx";
import type { SheetEnvironment } from "../pages/deploys/plan-sheet.tsx";
import { useStudioStore } from "../store.ts";
import { navigateToTarget } from "./navigate-target.ts";
import { useOpenDeployListener } from "./open-deploy.ts";

// Story 11.3: every open site of the deploy plan sheet (the top bar, Overview's next action, the Deploys cards) comes
// here, and the role is asked again before it opens. Story 13.2 (audit P0-1, P2-20): moved out of StudioShell. Deploy
// first reads the project's environments (Deploy shows it is working meanwhile). With no Cloudflare account connected,
// the redesigned sandbox sheet opens, saying so, with Connect Cloudflare: that goes to Connections and opens the
// Connect Cloudflare sheet (story 11.11). The hand-built "Deploy Your Backend" modal that did this before is gone.

export interface DeploySheetState {
  open: boolean;
  env: SheetEnvironment;
  /** Each opening gets a fresh sheet (its plan loads again, its deploy state starts empty). */
  id: number;
  /** Story 11.4: open at the Upgrades section. */
  section?: "upgrades";
  /** Story 11.23: where focus goes back when the sheet closes. */
  returnFocus?: () => HTMLElement | null;
  /** Story 13.2: the sandbox sheet opened because no Cloudflare account is connected. */
  noAccount?: boolean;
}

type OpenOptions = Pick<DeploySheetState, "section" | "returnFocus" | "noAccount">;

export function useDeployEntry(project: string, orgId: string | null, queryClient: QueryClient | null) {
  const deployGate = useCan("deploy");
  const [sheet, setSheet] = useState<DeploySheetState>({ open: false, env: "preview", id: 0 });
  const [reading, setReading] = useState(false);
  const projectNow = useRef(project);
  projectNow.current = project;

  const openSheet = useCallback((env: SheetEnvironment, options: OpenOptions = {}) => {
    if (!can("deploy", activeRoleOf(useStudioStore.getState())).allowed) return;
    const extra = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as OpenOptions;
    setSheet((prev) => ({ open: true, env, id: prev.id + 1, ...extra }));
  }, []);

  const close = useCallback(() => {
    setSheet((prev) => ({ ...prev, open: false }));
    // Whatever the sheet did, the deploy-state hooks load again.
    window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
  }, []);

  const openDeploy = (env: SheetEnvironment = "preview", section?: "upgrades", returnFocus?: () => HTMLElement | null) => {
    if (!deployGate.allowed || reading || !project) return;
    if (env === "sandbox") {
      openSheet("sandbox", { returnFocus });
      return;
    }
    setReading(true);
    const asked = project;
    fetchEnvironments(queryClient, project, orgId)
      .then(
        (environments) => {
          if (projectNow.current !== asked) return;
          if (environments.activeToken) openSheet(env, { section, returnFocus });
          else openSheet("sandbox", { returnFocus, noAccount: true });
        },
        () => {
          // Story 11.22 (live): Studio couldn't read the environments just now. That is not "no Cloudflare account", so
          // the plan sheet opens, and its own load shows the error and a retry.
          if (projectNow.current === asked) openSheet(env, { section, returnFocus });
        },
      )
      .finally(() => setReading(false));
  };

  // A sheet opened for one project never stays open on another.
  useEffect(() => {
    setSheet((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, [project]);

  // Story 8.8: Overview's next action ("Try your app", "Deploy n changes") opens this same entry point, for this project.
  useOpenDeployListener(project, (detail) => openDeploy(detail.envName, detail.section, detail.returnFocus));

  return { sheet, reading, openDeploy, close };
}

export type DeployEntry = ReturnType<typeof useDeployEntry>;

/** The deploy plan sheet the entry opened; mounted only while open, so a closed sheet holds no queries. */
export function DeployEntrySheet({ entry, project, orgId }: { entry: DeployEntry; project: string; orgId: string | null }) {
  const deployGate = useCan("deploy");
  const setActiveNav = useStudioStore((s) => s.setActiveNav);
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const { sheet, close } = entry;
  if (!sheet.open) return null;
  return (
    <DeployPlanSheet
      key={sheet.id}
      open={deployGate.allowed}
      project={project}
      orgId={orgId}
      envName={sheet.env}
      {...(sheet.section ? { section: sheet.section } : {})}
      {...(sheet.returnFocus ? { returnFocus: sheet.returnFocus } : {})}
      {...(sheet.noAccount
        ? {
            onConnectCloudflare: () => {
              const here = router?.state.location.href ?? null;
              close();
              setActiveNav("connections");
              openConnectCloudflare(project, here);
            },
          }
        : {})}
      onClose={close}
      onFix={(target) => {
        close();
        if (router) navigateToTarget(router.navigate as unknown as UseNavigateResult<string>, target);
      }}
    />
  );
}
