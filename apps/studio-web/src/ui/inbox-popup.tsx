import { BellSimpleIcon, RobotIcon } from "@phosphor-icons/react";
import { useId, useLayoutEffect, useRef } from "react";
import { Button } from "./button.tsx";
import { useBottomEdge } from "./lib/hooks.ts";
import { ENTER_MOTION, cn } from "./lib/utils.ts";

// Inbox pop-up (component-specs 13; DESIGN.md Elevation e3): a card at the top right for agent activity, apart from
// toasts (which answer the user's own actions). Each card names the agent and the change, with Review and Dismiss. It
// stays until one of them is pressed: there is no timer. The 3 newest show, the newest on top: a new arrival takes the
// top and pushes the oldest shown card out of the stack. Cards pushed out are not lost: as shown cards are acted on,
// the next newest comes back in, and the "n more waiting in Inbox" line under the stack counts the older arrivals not
// shown. The cards never take focus: the stack is a polite live region, so a new card is announced without moving the
// user.
//
// The page owns the list (props and callbacks only): Review and Dismiss call back, and the page removes the item.
//
// Story 8.6: after Review or Dismiss pressed from the keyboard inside the stack, focus moves to the card that took the
// acted-on card's place (or the last one), so it is never dropped onto the page. A page with a live region of its own
// turns the stack's off (`announce={false}`), so an arrival is read once. The optional `ask` is a last card under the
// stack that asks, in context, to turn on browser notifications: its buttons call back, and the page asks the browser
// only from that click.
//
// Story 8.6 review: the stack sits under the top bar (`inbox-popup-top`), and also under the suggested-change preview
// strip while one is shown (`under`), so it never covers their controls; the Toaster keeps the bottom right. Story 8.13:
// the strip's bottom edge is measured (`useBottomEdge`), not assumed one line tall, so a strip that wraps in a narrow
// window, or sits under a banner, is not covered either. The measured edge is a position, not a design value: it goes
// in `style`, and the gap under it is the spacing scale's `mt-3` (the 12px `inbox-popup-top` leaves under the top bar).
// When the last card is acted on from the keyboard, or an ask button is pressed, focus goes back to where it was before
// it entered the stack (or to `fallbackFocus`), never to the page body.

/** How many cards show at once (component-specs 13). */
const INBOX_POPUP_LIMIT = 3;

export interface InboxArrival {
  id: string;
  /** Who did it ("Coding agent"). */
  agent: string;
  /** What arrived, in a sentence ("Suggested a new data table: refunds"). */
  title: string;
}

/** An in-context ask under the stack: a sentence, a button that allows, and one that declines. */
interface InboxPopupAsk {
  text: string;
  allowLabel: string;
  declineLabel: string;
  onAllow: () => void;
  onDecline: () => void;
}

export interface InboxPopupsProps {
  /** Arrivals not yet acted on, oldest first. */
  items: InboxArrival[];
  onReview: (id: string) => void;
  onDismiss: (id: string) => void;
  /** The stack is a polite live region (default); false when the page announces arrivals itself. */
  announce?: boolean;
  /** An ask shown as the last card, such as turning on browser notifications. */
  ask?: InboxPopupAsk | null;
  /** A bar shown under the top bar, such as the suggested-change preview strip: the stack sits 12px under its measured bottom edge. */
  under?: HTMLElement | null;
  /** Where focus goes when the stack gives it back and the element it came from is gone. */
  fallbackFocus?: () => HTMLElement | null;
}

function InboxPopupCard({ item, onReview, onDismiss }: { item: InboxArrival; onReview: (id: string) => void; onDismiss: (id: string) => void }) {
  const titleId = useId();
  const agentId = useId();
  return (
    <li
      data-slot="inbox-popup"
      aria-labelledby={titleId}
      aria-describedby={agentId}
      className={cn("flex min-w-0 flex-col gap-3 rounded-md p-3 elev-3", ENTER_MOTION)}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span aria-hidden="true" className="flex size-control-height-dense shrink-0 items-center justify-center rounded elev-sunk text-status-info">
          <RobotIcon size={16} />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span id={agentId} className="truncate type-caption text-text-secondary">
            {item.agent}
          </span>
          <p id={titleId} className="type-body text-text-primary">
            {item.title}
          </p>
        </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="dense" onClick={() => onDismiss(item.id)} aria-label={`Dismiss: ${item.title}`}>
          Dismiss
        </Button>
        <Button variant="secondary" size="dense" onClick={() => onReview(item.id)} aria-label={`Review: ${item.title}`}>
          Review
        </Button>
      </div>
    </li>
  );
}

function InboxPopupAskCard({ ask, onAct }: { ask: InboxPopupAsk; onAct: () => void }) {
  const textId = useId();
  return (
    <div data-slot="inbox-popup-ask" role="group" aria-labelledby={textId} className={cn("flex min-w-0 flex-col gap-3 rounded-md p-3 elev-3", ENTER_MOTION)}>
      <div className="flex min-w-0 items-start gap-3">
        <span aria-hidden="true" className="flex size-control-height-dense shrink-0 items-center justify-center rounded elev-sunk text-text-secondary">
          <BellSimpleIcon size={16} />
        </span>
        <p id={textId} className="type-body text-text-primary">
          {ask.text}
        </p>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="dense"
          onClick={() => {
            onAct();
            ask.onDecline();
          }}
        >
          {ask.declineLabel}
        </Button>
        <Button
          variant="secondary"
          size="dense"
          onClick={() => {
            onAct();
            ask.onAllow();
          }}
        >
          {ask.allowLabel}
        </Button>
      </div>
    </div>
  );
}

export function InboxPopups({ items, onReview, onDismiss, announce = true, ask = null, under = null, fallbackFocus }: InboxPopupsProps) {
  const shown = items.slice(-INBOX_POPUP_LIMIT).reverse();
  const waiting = items.length - shown.length;
  const underBottom = useBottomEdge(under);
  const stackRef = useRef<HTMLElement>(null);
  // The position of a card acted on from inside the stack, whose place gets the focus once the page removes it.
  const refocusAt = useRef<number | null>(null);
  // The element focus came from when it entered the stack.
  const cameFrom = useRef<HTMLElement | null>(null);
  const focusInside = () => Boolean(stackRef.current && stackRef.current.contains(document.activeElement));
  const giveFocusBack = () => {
    const from = cameFrom.current;
    cameFrom.current = null;
    const target = from && from.isConnected && from !== document.body ? from : (fallbackFocus?.() ?? null);
    target?.focus();
  };
  const acted = (callback: (id: string) => void) => (id: string) => {
    if (focusInside()) {
      // The last card leaves with the stack: focus goes back before it unmounts.
      if (items.length <= 1) giveFocusBack();
      else refocusAt.current = shown.findIndex((item) => item.id === id);
    }
    callback(id);
  };
  const askActed = () => {
    if (focusInside()) giveFocusBack();
  };
  useLayoutEffect(() => {
    const at = refocusAt.current;
    const stack = stackRef.current;
    if (at === null || !stack) return;
    refocusAt.current = null;
    const cards = stack.querySelectorAll<HTMLElement>("[data-slot=inbox-popup]");
    const next = cards[Math.min(Math.max(at, 0), cards.length - 1)] ?? stack;
    next.querySelector<HTMLButtonElement>("button")?.focus();
  }, [items]);
  return (
    <section
      ref={stackRef}
      aria-label="Agent activity"
      aria-live={announce ? "polite" : undefined}
      aria-relevant={announce ? "additions" : undefined}
      data-slot="inbox-popups"
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) cameFrom.current = from;
      }}
      className={cn("fixed right-5 z-40 flex w-inbox-popup-width max-w-full flex-col gap-2", underBottom === null ? "top-inbox-popup-top" : "mt-3")}
      style={underBottom === null ? undefined : { top: `${underBottom}px` }}
    >
      <ol className="flex flex-col gap-2">
        {shown.map((item) => (
          <InboxPopupCard key={item.id} item={item} onReview={acted(onReview)} onDismiss={acted(onDismiss)} />
        ))}
      </ol>
      {waiting > 0 ? (
        <p data-slot="inbox-popup-queue" className="self-end rounded-sm bg-surface-2 px-2 py-0.5 type-caption text-text-secondary tabular-nums">
          {waiting === 1 ? "1 more waiting in Inbox" : `${waiting} more waiting in Inbox`}
        </p>
      ) : null}
      {ask ? <InboxPopupAskCard ask={ask} onAct={askActed} /> : null}
    </section>
  );
}
