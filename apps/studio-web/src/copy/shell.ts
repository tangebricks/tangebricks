import type { SidebarItemId } from "../shell/sidebar-items.ts";

// Story 13.7 (audit P2-3): what each page is for, one line, as the top bar's search shows it under the page's name.
// The pages, their order and their names are the sidebar's (shell/sidebar-items.ts).
export const PAGE_HINTS: Record<SidebarItemId, string> = {
  overview: "Where things stand and what to do next",
  bricks: "Turn on bricks and set them up",
  data: "Data tables, their fields and records",
  workflows: "Workflows and their steps",
  inbox: "Suggested changes and approval requests",
  history: "Every change and deploy, over time",
  deploys: "Environments and deploy history",
  monitor: "Health, runs and logs",
  connections: "Your Cloudflare account, keys and app connections",
  agents: "Coding agents and what they may do",
  "connected-apps": "Your existing apps that use bricks",
  settings: "Project name, members and data retention",
};
