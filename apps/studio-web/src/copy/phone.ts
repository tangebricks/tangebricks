// Story 12.1: the phone frame's words (EXPERIENCE.md Form factor: the phone is read-only; a page made for a larger screen
// says so and gives its link).

import { changeCount } from "./changes.ts";

export const PHONE_COPY = {
  tabsLabel: "Project pages",
  signOut: "Sign out",
  /** Story 12.15: the account menu's org switch. */
  switchOrg: "Switch org",
  openOnDesktopTitle: "Open on desktop",
  /** A page made for a larger screen. */
  openOnDesktopBody: (page: string) => `${page} is made for a larger screen. Open this link on a computer to use it.`,
  /** One of the four phone tabs whose phone page has not landed yet (review of #230, M1). */
  comingToPhoneTitle: (page: string) => `${page} is coming to the phone`,
  comingToPhoneBody: (page: string) => `You can use ${page} on a computer now. Open this link there.`,
  linkLabel: "Link to this page",
  noProject: "No project yet",
  noProjectBody: "Creating a project is made for a larger screen. Open Studio on a computer to start your first project.",
  useDesktop: "Use desktop view",
  phoneView: "Phone view",
  /** Story 13.5 (audit P1-13): the project could not be loaded (offline, no access, removed). */
  loadFailed: (project: string) => `Studio couldn't load ${project}. Check your connection, then try again.`,
  loadingProject: "Loading the project",
} as const;

/** Story 12.11: turning push on from the phone (the Inbox header and the account menu). */
export const PHONE_PUSH_COPY = {
  entry: "Notify me on this phone",
  close: "Done",
  /**
   * Story 12.15: some Android phones hold back a browser's notifications to save battery until it is allowed to run in
   * the background (found on a Poco phone running HyperOS during the real-phone run).
   */
  androidHelp:
    "Notifications late or missing on Android? Some phones, such as Xiaomi, Redmi and Poco on HyperOS or MIUI, hold them back to save battery. In your phone's Settings, open Apps, then your browser: set Battery saver to No restrictions and turn on Autostart.",
} as const;

/** Story 12.4: the phone Inbox (a list, then each item as its own screen); story 12.5: its decisions. */
export const PHONE_INBOX_COPY = {
  title: "Inbox",
  showLabel: "Show",
  pending: "To review",
  done: "Done",
  pendingList: "Items to review",
  doneList: "Done items",
  loading: "Loading the Inbox",
  loadingItem: "Loading the item",
  back: "Back to Inbox",
  suggestion: "Suggested change",
  approval: "Approval request",
  riskTitle: "Review this one with care.",
  changesTitle: "What it changes",
  missingTitle: "This item no longer exists.",
  missingBody: "It may have been removed. Go back to the Inbox for the others.",
  /** Story 12.5: the decision bar. */
  decideLabel: "Your decision",
  /** The whole suggestion; choosing only some of its changes is done on a computer. */
  acceptAll: (count: number) => `Accept ${changeCount(count)}`,
  approve: "Approve",
  reject: "Reject",
  saving: "Saving your decision.",
  partialOnDesktop: "To accept only some of the changes, open this item on a computer.",
  /** A risky item (the server's risk): only Reject here, and why. */
  reviewOnDesktopTitle: "Review on desktop",
  riskyOnlyReject: "This one is risky, so on the phone you can only reject it. To accept or approve it, open this link on a computer and review it in full.",
  itemLinkLabel: "Link to this item",
  /** A viewer: what their role can't do, from the permission's reason. */
  viewerTitle: "You can read this item.",
  emptyPendingTitle: "Nothing to review.",
  emptyPendingBody: "Your coding agent's suggested changes and approval requests wait here for you.",
  emptyDoneTitle: "Nothing decided yet.",
  emptyDoneBody: "Items you accept, reject, approve or that expire move here.",
} as const;

/** Story 12.10: the phone's workflow pages (a list, then one workflow's steps, read-only). */
export const PHONE_WORKFLOWS_COPY = {
  title: "Workflows",
  listLabel: "Workflows in this project",
  loading: "Loading the workflows",
  emptyTitle: "No workflows yet.",
  emptyBody: "Workflows are built on a computer. Once one exists, its steps show here.",
  stepCount: (n: number) => (n === 1 ? "1 step" : `${n} steps`),
  back: "Back to Workflows",
  stepsLabel: (name: string) => `Steps of ${name}`,
  trigger: "Trigger",
  joins: (name: string) => `Continues at ${name}, listed above`,
  unconnected: "Not connected to the trigger",
  noSteps: "This workflow has no steps yet.",
  missingTitle: "This workflow no longer exists.",
  missingBody: "It may have been deleted or renamed. Go back to Workflows for the others.",
  builtIn: "Built-in",
  readOnly: "To change or test this workflow, open this link on a computer.",
  lastRun: (env: string, status: string, age: string) => `Last run in ${env}: ${status}, ${age}`,
  noRuns: (env: string) => `No runs in ${env} yet.`,
  runsFailed: "The last run couldn't be checked.",
  stepStatus: { queued: "Queued", running: "Running", succeeded: "Ran", failed: "Failed", skipped: "Skipped" } as Record<string, string>,
} as const;
