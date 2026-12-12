import { useStudioStore } from "../store.ts";

// Story 11.23: the environment chip's Upgrades line and the brick inspector's Upgrades link open the Deploys page at its
// Upgrades section (`/p/$project/deploys?section=upgrades`), which scrolls to the list and focuses it. Reading the list
// needs no role; its Review (the deploy plan sheet at its Upgrades) asks for `deploy` there.

export function openDeploysUpgrades(): void {
  const store = useStudioStore.getState();
  // Already on Deploys: no new history entry (the page focuses the section and drops the param with a replace too).
  if (store.activeNav === "deploys") {
    store.setView({ deploysSection: "upgrades" }, { replace: true });
    return;
  }
  // A page with unsaved edits asks first. The section is set only once leaving goes ahead (the guard calls this again),
  // so a cancelled leave leaves nothing behind for a later visit to Deploys.
  if (store.leaveGuard?.(openDeploysUpgrades)) return;
  // The section first (no navigation of its own), then the page: one history entry.
  useStudioStore.setState((state) => ({ view: { ...state.view, deploysSection: "upgrades" } }));
  store.setActiveNav("deploys");
}
