import { ClockCounterClockwiseIcon, RocketLaunchIcon, SquaresFourIcon, TrayIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { RegisteredRouter, RouteIds } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { PHONE_COPY } from "../copy/phone.ts";
import { PhoneDeploys } from "./deploys/index.tsx";
import { PhoneHistory } from "./history/index.tsx";
import { PhoneInboxItem } from "./inbox/item.tsx";
import { PhoneInboxList } from "./inbox/list.tsx";
import { PhoneOverview } from "./overview/index.tsx";
import { PhoneWorkflow } from "./workflows/workflow.tsx";
import { PhoneWorkflowsList } from "./workflows/list.tsx";

// Story 12.1 (AD-12; epic 12 Notes, 2026-12-10): the phone frame never renders the router Outlet's desktop page. It maps
// the matched route to a phone page here; every route without one shows "Open on desktop". So no canvas, inspector or
// state-changing sheet can mount on the phone by construction, and each phone tab lands with its own story (12.4 Inbox,
// 12.8 Overview, 12.9 History, 12.13 Deploys) by adding its page to PHONE_PAGES.

/** Every route id of the registered route tree (src/router.tsx), so the maps below stay typed without importing it. */
export type StudioRouteId = RouteIds<RegisteredRouter["routeTree"]>;

export type PhoneTabId = "overview" | "inbox" | "history" | "deploys";

export interface PhoneTab {
  id: PhoneTabId;
  label: string;
  icon: Icon;
  /** The tab's own page. */
  to: "/p/$project/overview" | "/p/$project/inbox" | "/p/$project/history" | "/p/$project/deploys";
  /** The routes that mark this tab current (the page and its item screens). */
  routes: readonly StudioRouteId[];
}

/** The bottom tab bar, in order (EXPERIENCE.md Responsive & Platform). */
export const PHONE_TABS: readonly PhoneTab[] = [
  { id: "overview", label: "Overview", icon: SquaresFourIcon, to: "/p/$project/overview", routes: ["/p/$project/overview", "/p/$project/"] },
  { id: "inbox", label: "Inbox", icon: TrayIcon, to: "/p/$project/inbox", routes: ["/p/$project/inbox", "/p/$project/inbox/$itemId"] },
  {
    id: "history",
    label: "History",
    icon: ClockCounterClockwiseIcon,
    to: "/p/$project/history",
    routes: ["/p/$project/history", "/p/$project/history/$revision"],
  },
  { id: "deploys", label: "Deploys", icon: RocketLaunchIcon, to: "/p/$project/deploys", routes: ["/p/$project/deploys"] },
];

/** A phone page: rendered in the frame's page area for its route, with the project the URL names. */
export type PhonePage = ComponentType<{ project: string }>;

/** The phone pages, by route. Every other route shows "Open on desktop" until its phone story lands. */
const PHONE_PAGES: Partial<Record<StudioRouteId, PhonePage>> = {
  "/p/$project/overview": PhoneOverview, // story 12.8
  "/p/$project/inbox": PhoneInboxList,
  "/p/$project/inbox/$itemId": PhoneInboxItem,
  "/p/$project/history": PhoneHistory, // story 12.9
  "/p/$project/history/$revision": PhoneHistory, // story 12.9
  "/p/$project/workflows": PhoneWorkflowsList, // story 12.10
  "/p/$project/workflows/$workflowId": PhoneWorkflow, // story 12.10
  "/p/$project/deploys": PhoneDeploys, // story 12.13
};

/** What each routed page is, in the words of the sidebar, for "Open on desktop". */
const ROUTE_NAMES: Partial<Record<StudioRouteId, string>> = {
  "/p/$project/overview": "Overview",
  "/p/$project/": "Overview",
  "/p/$project/bricks": "Bricks",
  "/p/$project/bricks/$brickId": "Bricks",
  "/p/$project/data": "Data",
  "/p/$project/data/$table": "Data",
  "/p/$project/workflows": "Workflows",
  "/p/$project/workflows/$workflowId": "Workflows",
  "/p/$project/inbox": "Inbox",
  "/p/$project/inbox/$itemId": "Inbox",
  "/p/$project/history": "History",
  "/p/$project/history/$revision": "History",
  "/p/$project/deploys": "Deploys",
  "/p/$project/monitor": "Monitor",
  "/p/$project/connections": "Connections",
  "/p/$project/agents": "Agents",
  "/p/$project/settings": "Settings",
  "/o/$org": "Organization",
  "/o/$org/connected": "Connected apps",
  "/o/$org/projects": "Projects",
};

/** The phone page for a route, or null ("Open on desktop"). */
export function phonePageFor(routeId: StudioRouteId | undefined): PhonePage | null {
  return (routeId && PHONE_PAGES[routeId]) || null;
}

/** The plain name of a routed page ("This page" for one without a name; the guard test fails on that). */
function routeName(routeId: StudioRouteId | undefined): string {
  return (routeId && ROUTE_NAMES[routeId]) || "This page";
}

/** What "Open on desktop" says for a route: a tab whose phone page is still coming says so; any other page is desktop work. */
export function openOnDesktopCopy(routeId: StudioRouteId | undefined): { page: string; title: string; body: string } {
  const page = routeName(routeId);
  return phoneTabOf(routeId)
    ? { page, title: PHONE_COPY.comingToPhoneTitle(page), body: PHONE_COPY.comingToPhoneBody(page) }
    : { page, title: PHONE_COPY.openOnDesktopTitle, body: PHONE_COPY.openOnDesktopBody(page) };
}

/** The tab a route belongs to, or null. */
export function phoneTabOf(routeId: StudioRouteId | undefined): PhoneTabId | null {
  return PHONE_TABS.find((tab) => routeId !== undefined && tab.routes.includes(routeId))?.id ?? null;
}
