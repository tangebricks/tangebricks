import { BellIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { NOTIFICATION_ASK } from "../copy/notifications.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { PushControl } from "./push-control.tsx";
import { pushSupported } from "./push-subscribe.ts";
import {
  browserPermission,
  readAskDeclined,
  readConnectionAsked,
  requestBrowserPermission,
  shouldAsk,
  writeAskDeclined,
  writeConnectionAsked,
} from "./arrivals.ts";
import type { BrowserPermission } from "./arrivals.ts";

// Story 11.14 (EXPERIENCE.md Agents, Notifications): the notification centre's ask, at an agent's first connection. An
// agent that just connected is when notifications start to matter (its suggested changes and approval requests are on
// their way), so the Connect an agent sheet shows this ask the moment its agent connects, never before and never on
// load. It shows only while the browser has not been answered and the person never said Not now (the pop-up ask's
// rule, arrivals.ts), and its button is what asks the browser: browsers ignore or block a request made without a
// click. The browser is asked at most once in this browser (remembered in localStorage beside Not now, and for the page
// when storage is unavailable): a second connection, or a prompt dismissed without an answer that left the permission
// at "default", shows no second ask, after a reload too.

let askedThisPage = false;

/** Forgets that the browser was asked on this page (tests; they clear localStorage themselves). */
export function forgetConnectionAsk(): void {
  askedThisPage = false;
}

const alreadyAsked = () => askedThisPage || readConnectionAsked();

/**
 * Story 12.6: once the browser allows notifications, the ask becomes the "Push notifications on this device" control
 * (when this browser can get push and the Studio has it set up), so push is offered in the same place.
 */
export function ConnectionNotificationAsk({ orgId }: { orgId?: string | null }) {
  const [permission, setPermission] = useState<BrowserPermission>(() => browserPermission());
  const [declined, setDeclined] = useState(() => readAskDeclined());
  const [asked, setAsked] = useState(alreadyAsked);
  const asking = useRef(false);
  if (permission === "granted" && orgId && pushSupported()) return <PushControl orgId={orgId} hideWhenUnavailable />;
  if (asked || !shouldAsk(permission, declined)) return null;
  const allow = () => {
    if (asking.current || alreadyAsked()) return;
    asking.current = true;
    askedThisPage = true;
    writeConnectionAsked();
    setAsked(true);
    void requestBrowserPermission().then(setPermission);
  };
  const decline = () => {
    writeAskDeclined();
    setDeclined(true);
  };
  return (
    <div data-testid="connection-notification-ask">
      <Callout variant="info" title={NOTIFICATION_ASK.text}>
        <div className="mt-2 flex min-w-0 flex-wrap gap-2">
          <Button size="dense" icon={BellIcon} data-testid="connection-notification-allow" onClick={allow}>
            {NOTIFICATION_ASK.allow}
          </Button>
          <Button size="dense" variant="ghost" data-testid="connection-notification-decline" onClick={decline}>
            {NOTIFICATION_ASK.decline}
          </Button>
        </div>
      </Callout>
    </div>
  );
}
