// Story 12.8: the phone Overview's words (EXPERIENCE.md Overview; Form factor: the phone is read-only, so every place a
// desktop action would be says where to do it instead).

import { countOf, itOrThem } from "./count.ts";

export const PHONE_OVERVIEW_COPY = {
  title: "Overview",
  loading: "Loading the project",
  status: {
    title: "Where your app runs",
    loading: "Loading where your app runs",
    error: "Studio couldn't check where your app runs.",
    nothingDeployed: "Your app isn't deployed anywhere yet. Deploying is done on a computer.",
    environmentNames: { production: "Production", preview: "Preview", sandbox: "Sandbox" },
    revision: (n: number) => `Revision ${n}`,
    revisionUnknown: "Revision unknown",
    notDeployed: "Not deployed",
    nothingLive: "Nothing is live yet.",
    notLive: (n: number) => `${countOf(n, "change is", "changes are")} not live yet. Deploy ${itOrThem(n)} from a computer.`,
  },
  contents: {
    title: "What's in your app",
    bricks: "Bricks",
    workflows: "Workflows",
    noBricks: "No bricks turned on.",
    noWorkflows: "No workflows yet.",
  },
  attention: {
    title: "Needs attention",
    none: "Nothing needs attention.",
    openOnDesktop: "Open on desktop",
    openOnDesktopLabel: (what: string) => `Open on desktop: ${what}`,
  },
  activity: {
    title: "Recent activity",
    loading: "Loading recent activity",
    error: "Studio couldn't load recent activity.",
    empty: "Changes and deploys show here as they happen. Nothing has changed in this project yet.",
    viewAll: "View all in History",
  },
  empty: {
    title: "Your app has nothing in it yet.",
    body: "Building it is done on a computer: open this project there to pick a template or turn on a brick.",
  },
} as const;
