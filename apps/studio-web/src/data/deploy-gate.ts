import { DEPLOYS_COPY } from "../copy/deploys.ts";
import { isEmptyProject } from "../pages/_shared/overview-state.ts";
import { useStudioStore } from "../store.ts";
import { useCan } from "./permissions.ts";
import type { Permission } from "./permissions.ts";

// Story 13.7 (audit P2-21): whether Deploy can run, everywhere it is offered (the top bar, the Deploys page, the deploy
// plan sheet). The role decides first (AD-13); then a project with nothing built yet (no brick, data table or workflow)
// has nothing to deploy, and says what to do instead (EXPERIENCE.md: a disabled action gives its reason in text).
export function useDeployGate(): Permission {
  const roleGate = useCan("deploy");
  const empty = useStudioStore((s) => isEmptyProject(s.projectState));
  if (!roleGate.allowed) return roleGate;
  return empty ? { allowed: false, reason: DEPLOYS_COPY.emptyProjectReason } : roleGate;
}
