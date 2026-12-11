// Story 12.13: the phone Deploys' words (EXPERIENCE.md Deploys; Form factor: the phone is read-only, so every place the
// desktop page offers deploy, roll back, promote or upgrade says where to do it instead). The cards and the history reuse
// DEPLOYS_COPY, so an environment reads the same on both.

export const PHONE_DEPLOYS_COPY = {
  showHistory: (env: string) => `Show ${env} deploys`,
  /** Story 13.5 (audit P2-9): the card whose deploys the list below shows. */
  shown: "History below",
  historyLabel: (env: string) => `${env} deploys`,
  emptyTitle: (env: string) => `Nothing has been deployed to ${env} yet.`,
  emptyBody: "Deploying sends the project's latest revision to an environment. It is done on a computer.",
  sandboxEmptyBody: "The sandbox is a free copy of your app on Studio's account. Try your app from Overview on a computer to start one.",
  /**
   * Story 13.5 (audit P2-8): the sandbox lines. The desktop says "Try your app from Overview", which the phone's Overview
   * doesn't offer, so the phone says where it is.
   */
  sandboxNone: "No sandbox yet. Start one with Try your app on a computer.",
  sandboxExpired: "Its 7 days are over. Start a new one with Try your app on a computer.",
  sandboxDeleted: "It was deleted. Start a new one with Try your app on a computer.",
  nothingDeployed: "Your app isn't deployed anywhere yet. Deploying is done on a computer.",
  error: "Studio couldn't load where your app runs.",
  historyError: (env: string) => `Studio couldn't load the ${env} deploys.`,
  desktop: {
    title: "Open on desktop",
    body: "Deploying, rolling back, promoting and upgrading bricks are done on a computer. Open this link there.",
    linkLabel: "This page's link",
  },
} as const;
