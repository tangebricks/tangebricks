// Story 11.10: the drift check's words, on the Deploys page's Preview and Production cards (moved from the legacy
// Connections view). Plain words; error codes stay in a failure's Details (AD-10).
export const DRIFT_COPY = {
  check: "Check drift",
  notDeployed: "Not deployed yet",
  notChecked: "Not checked yet",
  unread: "Studio couldn't read the Cloudflare account, so changes made there are not checked. Try again in a few minutes.",
  inSync: "In sync",
  driftFound: "Drift found",
  revisions: (deployed: number | null, current: number | null) =>
    `Deployed ${deployed === null ? "nothing" : `r${deployed}`}, latest ${current === null ? "none" : `r${current}`}`,
  codeDrift: "Code changed since this deploy",
  graphDrift: "Workflows or schedules changed since this deploy",
  outOfBandTitle: (count: number) => (count === 1 ? "1 change made outside Studio" : `${count} changes made outside Studio`),
  checkFailed: "Drift wasn't checked",
};
