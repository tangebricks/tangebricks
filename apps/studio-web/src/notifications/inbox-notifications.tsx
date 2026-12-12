import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalRequestRecord } from "../api.ts";
import { NOTIFICATION_ASK, arrivalAnnouncement, arrivalHeadline } from "../copy/notifications.ts";
import { PUSH_COPY } from "../copy/push.ts";
import { failureToast } from "../shell/error-toast.ts";
import type { ProposalRecord } from "../types.ts";
import { InboxPopups } from "../ui/inbox-popup.tsx";
import type { InboxArrival } from "../ui/inbox-popup.tsx";
import {
  ArrivalTracker,
  approvalArrival,
  browserPermission,
  pendingApprovalIds,
  pendingProposalIds,
  proposalArrival,
  readAskDeclined,
  requestBrowserPermission,
  shouldAsk,
  shouldNotifyBrowser,
  showBrowserNotification,
  sidebarInboxLink,
  writeAskDeclined,
} from "./arrivals.ts";
import type { Arrival, BrowserPermission } from "./arrivals.ts";
import { fetchPushPublicKey, pushSupported, readPushOfferDeclined, thisDeviceId, turnOnPush, writePushOfferDeclined } from "./push-subscribe.ts";

// Story 8.6 (AD-8 phase 1; EXPERIENCE.md Interaction Primitives, Notifications): the notification centre the shell
// mounts once per project. It reads the same proposals and approvals listings as the sidebar count and the Inbox (the
// `inbox` frames refresh them; nothing polls) and turns each new pending item (arrivals.ts) into:
//   - an Inbox pop-up (src/ui/inbox-popup.tsx: at most 3, newest on top, staying until Review or Dismiss). Its card
//     also leaves once the item stops waiting (decided or expired, here or in another tab): it was acted on. Opening
//     the Inbox page clears the cards, and while it is shown no card is added: the list shows the item;
//   - a polite live-region announcement (the stack's own live region is off, so an arrival is read once);
//   - a browser notification while the tab is hidden and permission is granted (its click opens the item);
//   - with the first pop-up, while the browser has not been asked, the in-context ask to turn notifications on. Only
//     its button asks the browser: nothing asks on load.

export interface InboxNotificationsProps {
  project: string | null;
  /** The project's org: story 12.6's push offer turns push on for it. */
  orgId?: string | null;
  /** The project's suggested changes (any status), or undefined until they load. */
  proposals: readonly ProposalRecord[] | undefined;
  /** The project's pending approval requests, or undefined until they load. */
  approvals: readonly ApprovalRequestRecord[] | undefined;
  /** The approval clock (`useApprovalClock`), so an expired request stops waiting. */
  now: number;
  userId: string | null;
  /** The Inbox page is shown: arrivals are announced but raise no pop-up. */
  onInboxPage: boolean;
  /** Opens the item in Inbox (`/p/$project/inbox/$itemId`). */
  onReview: (itemId: string) => void;
  /** The signed-in person can approve requests (`can("approve_requests")`); a viewer's approval arrivals promise nothing. */
  canApprove?: boolean;
  /** The suggested-change preview strip while one is shown under the top bar: the stack sits under its measured bottom edge. */
  previewStrip?: HTMLElement | null;
  /** Where focus goes when a pop-up it was in closes (default: the sidebar's Inbox; story 12.1: the phone's Inbox tab). */
  fallbackFocus?: () => HTMLElement | null;
}

/** How many past announcements stay in the live region (only additions are read; older lines drop off). */
const ANNOUNCEMENTS_KEPT = 5;

export function InboxNotifications({
  project,
  orgId = null,
  proposals,
  approvals,
  now,
  userId,
  onInboxPage,
  onReview,
  canApprove = true,
  previewStrip = null,
  fallbackFocus = sidebarInboxLink,
}: InboxNotificationsProps) {
  const [cards, setCards] = useState<Arrival[]>([]);
  // Review fix 4: each announcement is its own line, added to the region, so two in one batch or two with the same
  // words are each read.
  const [announcements, setAnnouncements] = useState<Array<{ key: number; text: string }>>([]);
  const announceSeq = useRef(0);
  // Review fix 5: the browser notification shown for each item, closed when its card leaves or the tab is seen again.
  const notices = useRef(new Map<string, { kind: Arrival["kind"]; notice: Notification }>());
  const closeNotice = useCallback((id: string) => {
    const shown = notices.current.get(id);
    if (!shown) return;
    notices.current.delete(id);
    try {
      shown.notice.close();
    } catch {
      // Already gone.
    }
  }, []);
  const [permission, setPermission] = useState<BrowserPermission>(() => browserPermission());
  const [declined, setDeclined] = useState(() => readAskDeclined());
  // Story 12.6: once notifications are allowed, the ask offers push on this device instead (when this browser can get
  // push, the Studio has it set up, it is not on here for the org yet, and the person never said Not now to it).
  const [pushOffer, setPushOffer] = useState(false);
  useEffect(() => {
    if (!orgId || permission !== "granted" || !pushSupported() || readPushOfferDeclined() || thisDeviceId(orgId)) {
      setPushOffer(false);
      return;
    }
    let live = true;
    fetchPushPublicKey()
      .then((key) => {
        if (live) setPushOffer(key !== null);
      })
      .catch(() => {
        if (live) setPushOffer(false);
      });
    return () => {
      live = false;
    };
  }, [orgId, permission]);
  const trackerRef = useRef<{ project: string | null; tracker: ArrivalTracker }>({ project, tracker: new ArrivalTracker() });
  const latest = useRef({ onInboxPage, onReview, userId, project, canApprove });
  latest.current = { onInboxPage, onReview, userId, project, canApprove };

  // A new project starts a new baseline and drops the last project's cards.
  if (trackerRef.current.project !== project) trackerRef.current = { project, tracker: new ArrivalTracker() };
  useEffect(() => {
    setCards([]);
    setAnnouncements([]);
  }, [project]);
  // Seen again: the tab's own pop-ups take over from the browser notifications.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      for (const id of notices.current.keys()) closeNotice(id);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [closeNotice]);
  // Opening the Inbox is acting on what the cards pointed to: they are cleared, not brought back on leaving.
  useEffect(() => {
    if (onInboxPage) setCards([]);
  }, [onInboxPage]);

  const arrive = useCallback((fresh: Arrival[]) => {
    if (fresh.length === 0) return;
    const { onInboxPage: inInbox, project: current, canApprove: approver } = latest.current;
    const lines = fresh.map((a) => ({
      key: ++announceSeq.current,
      text: arrivalAnnouncement(a.kind, a.agent, a.title, { canApprove: approver, action: a.action }),
    }));
    setAnnouncements((list) => [...list, ...lines].slice(-ANNOUNCEMENTS_KEPT));
    if (!inInbox) setCards((list) => [...list.filter((c) => !fresh.some((a) => a.id === c.id)), ...fresh]);
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    // Read the permission now: it may have changed in the browser's settings since the page loaded.
    const allowed = browserPermission();
    if (current && shouldNotifyBrowser(hidden, allowed)) {
      for (const a of fresh) {
        const notice = showBrowserNotification(current, a, arrivalHeadline(a.kind, a.agent, { canApprove: approver, action: a.action }), () => {
          notices.current.delete(a.id);
          setCards((list) => list.filter((c) => c.id !== a.id));
          latest.current.onReview(a.id);
        });
        if (notice) notices.current.set(a.id, { kind: a.kind, notice });
      }
    }
  }, []);

  useEffect(() => {
    if (!project || !proposals) return;
    const fresh = trackerRef.current.tracker.observe("proposal", pendingProposalIds(proposals));
    const arrivals = fresh
      .map((id) => proposals.find((p) => p.proposalId === id))
      .flatMap((p) => (p ? [proposalArrival(p, latest.current.userId)] : []))
      .filter((a): a is Arrival => a !== null);
    arrive(arrivals);
  }, [project, proposals, arrive]);

  useEffect(() => {
    if (!project || !approvals) return;
    const fresh = trackerRef.current.tracker.observe("approval", pendingApprovalIds(approvals, Date.now()));
    const arrivals = fresh.flatMap((id) => {
      const a = approvals.find((x) => x.approvalId === id);
      return a ? [approvalArrival(a)] : [];
    });
    arrive(arrivals);
  }, [project, approvals, arrive]);

  // A card whose item no longer waits (decided or expired anywhere) was acted on: it leaves.
  const waiting = useMemo(() => {
    const ids = new Set<string>();
    if (proposals) for (const id of pendingProposalIds(proposals)) ids.add(`proposal:${id}`);
    if (approvals) for (const id of pendingApprovalIds(approvals, now)) ids.add(`approval:${id}`);
    return { ids, proposalsKnown: proposals !== undefined, approvalsKnown: approvals !== undefined };
  }, [proposals, approvals, now]);
  const shown = cards.filter((c) => {
    const known = c.kind === "proposal" ? waiting.proposalsKnown : waiting.approvalsKnown;
    return !known || waiting.ids.has(`${c.kind}:${c.id}`);
  });

  // A browser notification whose item no longer waits (decided or expired anywhere) is closed.
  useEffect(() => {
    for (const [id, { kind }] of notices.current) {
      const known = kind === "proposal" ? waiting.proposalsKnown : waiting.approvalsKnown;
      if (known && !waiting.ids.has(`${kind}:${id}`)) closeNotice(id);
    }
  }, [waiting, closeNotice]);

  const remove = useCallback(
    (id: string) => {
      closeNotice(id);
      setCards((list) => list.filter((c) => c.id !== id));
    },
    [closeNotice],
  );
  const review = useCallback(
    (id: string) => {
      remove(id);
      latest.current.onReview(id);
    },
    [remove],
  );

  const items: InboxArrival[] = onInboxPage
    ? []
    : shown.map((c) => ({ id: c.id, agent: arrivalHeadline(c.kind, c.agent, { canApprove, action: c.action }), title: c.title }));
  const ask =
    items.length > 0 && shouldAsk(permission, declined)
      ? {
          text: NOTIFICATION_ASK.text,
          allowLabel: NOTIFICATION_ASK.allow,
          declineLabel: NOTIFICATION_ASK.decline,
          onAllow: () => {
            void requestBrowserPermission().then(setPermission);
          },
          onDecline: () => {
            writeAskDeclined();
            setDeclined(true);
          },
        }
      : items.length > 0 && pushOffer && orgId
        ? {
            text: PUSH_COPY.offer,
            allowLabel: PUSH_COPY.offerAllow,
            declineLabel: PUSH_COPY.offerDecline,
            onAllow: () => {
              const allow = (): void => {
                turnOnPush(orgId).then(
                  () => setPushOffer(false),
                  // The offer stays, so the person can try again; the toast says what went wrong, with Retry (story 13.6).
                  (error: unknown) => void failureToast(error, { retry: allow }),
                );
              };
              allow();
            },
            onDecline: () => {
              writePushOfferDeclined();
              setPushOffer(false);
            },
          }
        : null;

  return (
    <>
      {items.length > 0 ? (
        <InboxPopups items={items} onReview={review} onDismiss={remove} announce={false} ask={ask} under={previewStrip} fallbackFocus={fallbackFocus} />
      ) : null}
      <div role="status" aria-live="polite" aria-relevant="additions" aria-atomic="false" data-testid="inbox-announcer" className="sr-only">
        {announcements.map((line) => (
          <p key={line.key}>{line.text}</p>
        ))}
      </div>
    </>
  );
}
