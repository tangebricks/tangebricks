import type { ApprovalRequestRecord } from "../api.ts";
import { approvalTitle } from "../copy/approvals.ts";
import type { ArrivalKind } from "../copy/notifications.ts";
import { effectiveStatus } from "../data/approvals.ts";
import { requesterName } from "../pages/inbox/approvals.ts";
import { proposalTitle, proposerName } from "../pages/inbox/items.ts";
import type { ProposalRecord } from "../types.ts";

// Story 8.6 (AD-8 phase 1): which Inbox items are new to this tab. The proposals and approvals hooks change only when an
// `inbox` frame (or the socket's reconnect) makes them load again: nothing polls. Each time one of them answers, the
// tracker compares the pending items with those it has already seen. The first answer for a project is the baseline:
// items already waiting at load raise nothing. After that, an item seen for the first time is an arrival, exactly once:
// a refetch, a reconnect or the item leaving and coming back never repeats it. An item the signed-in person made
// themselves is seen but never an arrival.

/** One new Inbox item, as the pop-up, the live region and the browser notification describe it. */
export interface Arrival {
  kind: ArrivalKind;
  /** The item's raw server id (the Inbox's `/p/$project/inbox/$itemId`). */
  id: string;
  /** Who asked: the agent's name ("claude-code"), or "Coding agent". */
  agent: string;
  /** The item's plain title, as its Inbox row shows it. */
  title: string;
  /** An approval request's action ("deploy"), for the wording a viewer reads. */
  action?: string;
}

/** Remembers, for one project, which pending items this tab has seen. */
export class ArrivalTracker {
  private readonly baselined = new Set<ArrivalKind>();
  private readonly seen = new Set<string>();

  /**
   * Takes the pending ids of one kind from a fresh answer and returns those never seen before. The first answer of each
   * kind sets the baseline and returns nothing.
   */
  observe(kind: ArrivalKind, pendingIds: readonly string[]): string[] {
    const fresh: string[] = [];
    const first = !this.baselined.has(kind);
    this.baselined.add(kind);
    for (const id of pendingIds) {
      const key = `${kind}:${id}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (!first) fresh.push(id);
    }
    return fresh;
  }
}

/** The pending suggested changes' ids. */
export function pendingProposalIds(proposals: readonly ProposalRecord[]): string[] {
  return proposals.filter((p) => p.status === "pending").map((p) => p.proposalId);
}

/** The ids of the approval requests still waiting now (an expired one no longer waits). */
export function pendingApprovalIds(approvals: readonly ApprovalRequestRecord[], now: number): string[] {
  return approvals.filter((a) => effectiveStatus(a, now) === "pending").map((a) => a.approvalId);
}

/** A suggested change as an arrival; null for one the signed-in person made (it is theirs, not news). */
export function proposalArrival(proposal: ProposalRecord, userId: string | null): Arrival | null {
  if (proposal.actor.type !== "agent" && userId !== null && proposal.actor.id === userId) return null;
  return { kind: "proposal", id: proposal.proposalId, agent: proposerName(proposal, userId), title: proposalTitle(proposal) };
}

/** An approval request as an arrival. */
export function approvalArrival(approval: ApprovalRequestRecord): Arrival {
  return {
    kind: "approval",
    id: approval.approvalId,
    agent: requesterName(approval),
    title: approvalTitle(approval.action, approval.env, approval.target),
    action: approval.action,
  };
}

/** What the browser allows: its Notification permission, or "unsupported" where there is no Notification API. */
export type BrowserPermission = NotificationPermission | "unsupported";

/** The browser's notification permission now. */
export function browserPermission(): BrowserPermission {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return "unsupported";
  return window.Notification.permission;
}

/** A browser notification fires only while the tab is hidden and the person has granted permission. */
export function shouldNotifyBrowser(hidden: boolean, permission: BrowserPermission): boolean {
  return hidden && permission === "granted";
}

/** The permission ask shows with a pop-up only while the browser has not been answered and the person never said Not now. */
export function shouldAsk(permission: BrowserPermission, declined: boolean): boolean {
  return permission === "default" && !declined;
}

const DECLINED_KEY = "studio:notifications:declined";

/** Whether the person said Not now to the ask in this browser. */
export function readAskDeclined(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(DECLINED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remembers Not now, so the ask does not come back. */
export function writeAskDeclined(): void {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(DECLINED_KEY, "1");
  } catch {
    // Storage may be unavailable; the ask then stays away only for this page.
  }
}

const CONNECTION_ASKED_KEY = "studio:notifications:connection-asked";

/** Whether the Connect an agent sheet's ask already asked the browser in this browser (story 11.14: at most once). */
export function readConnectionAsked(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(CONNECTION_ASKED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remembers that the browser was asked, so a prompt dismissed without an answer is not asked again after a reload. */
export function writeConnectionAsked(): void {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(CONNECTION_ASKED_KEY, "1");
  } catch {
    // Storage may be unavailable; the ask then stays away only for this page.
  }
}

/**
 * Asks the browser for permission. Call it only from a click (the ask's button): browsers ignore or penalise a request
 * made without a user gesture. Older browsers answer through a callback instead of a promise; both are handled.
 */
export function requestBrowserPermission(): Promise<BrowserPermission> {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return Promise.resolve("unsupported");
  const api = window.Notification;
  return new Promise((resolve) => {
    try {
      const answer = api.requestPermission((result) => resolve(result));
      if (answer && typeof answer.then === "function") answer.then(resolve, () => resolve(api.permission));
    } catch {
      resolve(api.permission);
    }
  });
}

/**
 * Shows one browser notification: the headline as its title, the item's plain title as its body, tagged per item so
 * two Studio tabs replace each other's rather than stacking. A click brings the tab forward and opens the item. Returns
 * null when the browser refused to show it (some browsers throw from the constructor).
 */
export function showBrowserNotification(project: string, arrival: Arrival, headline: string, onClick: () => void): Notification | null {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") return null;
  try {
    const notification = new window.Notification(headline, { body: arrival.title, tag: `tangebricks:${project}:${arrival.id}` });
    notification.onclick = () => {
      window.focus();
      onClick();
      notification.close();
    };
    return notification;
  } catch {
    return null;
  }
}

/** How many frames focusInboxList waits for the Inbox's list to render. */
const FOCUS_FRAMES = 30;

/**
 * After Review opens the item, focus goes to the Inbox's list (where the item is selected, and the arrow keys move on),
 * so it is not left on the page body where the pressed card was. The page may still be rendering: it tries again on
 * each frame for a while, then settles for the Inbox's heading (made focusable for this).
 */
export function focusInboxList(frames: number = FOCUS_FRAMES): void {
  if (typeof window === "undefined") return;
  let left = frames;
  const attempt = () => {
    const list = document.querySelector<HTMLElement>('[data-testid="view-inbox"] [role="listbox"]');
    if (list) {
      list.focus();
      return;
    }
    left -= 1;
    if (left > 0) {
      window.requestAnimationFrame(attempt);
      return;
    }
    const heading = document.querySelector<HTMLElement>('[data-testid="view-inbox"] h1');
    if (!heading) return;
    if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
    heading.focus();
  };
  window.requestAnimationFrame(attempt);
}

/** Where focus goes when the pop-up stack gives it back and the element it came from is gone: the sidebar's Inbox. */
export function sidebarInboxLink(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.querySelector<HTMLElement>('[data-testid="sidebar-item-inbox"]');
}
