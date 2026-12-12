import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestRecord } from "../src/api.ts";
import { describeError } from "../src/copy/errors.ts";
import { arrivalAnnouncement, arrivalHeadline } from "../src/copy/notifications.ts";
import { PUSH_COPY } from "../src/copy/push.ts";
import { useProposalList } from "../src/data/proposals.ts";
import { ArrivalTracker, approvalArrival, focusInboxList, proposalArrival, shouldAsk, shouldNotifyBrowser } from "../src/notifications/arrivals.ts";
import { InboxNotifications } from "../src/notifications/inbox-notifications.tsx";
import type { InboxNotificationsProps } from "../src/notifications/inbox-notifications.tsx";
import { inboxCount } from "../src/shell/sidebar-items.ts";
import { useStudioStore } from "../src/store.ts";
import type { ProposalRecord } from "../src/types.ts";
import { InboxPopups } from "../src/ui/inbox-popup.tsx";
import { Toaster } from "../src/ui/toast.tsx";
import { applyInboxFrame } from "../src/useLiveProjectSync.ts";

// Story 8.6 (AD-8 phase 1): in-tab notifications. New pending items (after the first answer, which is the baseline)
// raise the Inbox pop-up, a polite announcement and, with the tab hidden and permission granted, a browser
// notification; the permission is asked only from the ask's button, shown with the first pop-up; the sidebar count
// reads the proposals hook that `inbox` frames refresh.

function proposal(id: string, over: Partial<ProposalRecord> = {}): ProposalRecord {
  return {
    proposalId: id,
    project: "acme",
    baseRev: 1,
    actor: { type: "agent", id: "agent:claude-code", client: "Claude Code" },
    ops: [{ opId: `${id}-op`, type: "enable_brick", brickId: "email", config: {} }],
    summary: `Turn on email ${id}`,
    status: "pending",
    diff: {} as ProposalRecord["diff"],
    proposedState: {} as ProposalRecord["proposedState"],
    proposedReadiness: {} as ProposalRecord["proposedReadiness"],
    createdAt: "2026-12-04T10:00:00.000Z",
    ...over,
  } as ProposalRecord;
}

function approval(id: string, over: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    approvalId: id,
    projectId: "acme",
    action: "deploy",
    env: "production",
    target: null,
    blueprintRev: 3,
    planFingerprint: null,
    status: "pending",
    requestedBy: { tokenId: "tok_1", clientName: "claude-code", userId: null },
    decidedBy: null,
    summary: {},
    createdAt: new Date().toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...over,
  } as ApprovalRequestRecord;
}

/** A stand-in for the browser's Notification: records each one shown and each permission request. */
class FakeNotification {
  static permission: NotificationPermission = "default";
  static shown: FakeNotification[] = [];
  static requests = 0;
  static answer: NotificationPermission = "granted";
  static requestPermission = vi.fn(() => {
    FakeNotification.requests += 1;
    FakeNotification.permission = FakeNotification.answer;
    return Promise.resolve(FakeNotification.answer);
  });
  onclick: (() => void) | null = null;
  closed = false;
  readonly title: string;
  readonly options: NotificationOptions;
  constructor(title: string, options: NotificationOptions = {}) {
    this.title = title;
    this.options = options;
    FakeNotification.shown.push(this);
  }
  close() {
    this.closed = true;
  }
}

let hidden = false;

beforeEach(() => {
  FakeNotification.permission = "default";
  FakeNotification.shown = [];
  FakeNotification.requests = 0;
  FakeNotification.answer = "granted";
  FakeNotification.requestPermission.mockClear();
  vi.stubGlobal("Notification", FakeNotification);
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(initial: Partial<InboxNotificationsProps> = {}) {
  const onReview = vi.fn();
  const base: InboxNotificationsProps = {
    project: "acme",
    proposals: [],
    approvals: [],
    now: Date.now(),
    userId: "usr_1",
    onInboxPage: false,
    onReview,
    ...initial,
  };
  const view = render(<InboxNotifications {...base} />);
  const update = (next: Partial<InboxNotificationsProps>) => {
    Object.assign(base, next);
    view.rerender(<InboxNotifications {...base} />);
  };
  return { onReview, update };
}

const stack = () => screen.queryByRole("region", { name: "Agent activity" });
const cardTitles = () =>
  within(stack()!)
    .getAllByRole("listitem")
    .map((li) => li.querySelector("p")?.textContent);
const announcer = () => screen.getByTestId("inbox-announcer");

describe("which items are new (the arrival tracker)", () => {
  it("takes the first answer as the baseline, then reports each new id once, however often it is seen again", () => {
    const tracker = new ArrivalTracker();
    expect(tracker.observe("proposal", ["p1", "p2"])).toEqual([]);
    expect(tracker.observe("proposal", ["p1", "p2", "p3"])).toEqual(["p3"]);
    expect(tracker.observe("proposal", ["p1", "p2", "p3"])).toEqual([]);
    // an item that leaves and comes back (a refetch that missed it) is not news again
    expect(tracker.observe("proposal", ["p1"])).toEqual([]);
    expect(tracker.observe("proposal", ["p1", "p3"])).toEqual([]);
    // each kind has its own baseline
    expect(tracker.observe("approval", ["a1"])).toEqual([]);
    expect(tracker.observe("approval", ["a1", "a2"])).toEqual(["a2"]);
  });

  it("names the agent and the plain title; the signed-in person's own suggestion is not an arrival", () => {
    expect(proposalArrival(proposal("p1"), "usr_1")).toEqual({ kind: "proposal", id: "p1", agent: "Claude Code", title: "Turn on email p1" });
    expect(proposalArrival(proposal("p2", { actor: { type: "human", id: "usr_1" } } as Partial<ProposalRecord>), "usr_1")).toBeNull();
    expect(proposalArrival(proposal("p3", { actor: { type: "human", id: "usr_2" } } as Partial<ProposalRecord>), "usr_1")?.agent).toBe("usr_2");
    expect(approvalArrival(approval("apr_1"))).toEqual({
      kind: "approval",
      id: "apr_1",
      agent: "claude-code",
      title: "Deploy to production",
      action: "deploy",
    });
  });

  it("says it in plain words", () => {
    expect(arrivalHeadline("proposal", "Claude Code")).toBe("Claude Code suggests a change");
    expect(arrivalHeadline("approval", "Claude Code")).toBe("Claude Code asks for approval");
    expect(arrivalAnnouncement("approval", "Claude Code", "Deploy to production")).toBe("New in Inbox: Claude Code asks for approval. Deploy to production.");
  });

  it("notifies the browser only while hidden with permission granted; asks only while unanswered and not declined", () => {
    expect(shouldNotifyBrowser(true, "granted")).toBe(true);
    expect(shouldNotifyBrowser(false, "granted")).toBe(false);
    expect(shouldNotifyBrowser(true, "default")).toBe(false);
    expect(shouldNotifyBrowser(true, "denied")).toBe(false);
    expect(shouldNotifyBrowser(true, "unsupported")).toBe(false);
    expect(shouldAsk("default", false)).toBe(true);
    expect(shouldAsk("default", true)).toBe(false);
    expect(shouldAsk("denied", false)).toBe(false);
    expect(shouldAsk("granted", false)).toBe(false);
    expect(shouldAsk("unsupported", false)).toBe(false);
  });
});

describe("the notification centre", () => {
  it("raises nothing for items already waiting at load, and never asks for permission on load", () => {
    setup({ proposals: [proposal("p1")], approvals: [approval("apr_1")] });
    expect(stack()).toBeNull();
    expect(announcer().textContent).toBe("");
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    expect(FakeNotification.shown).toHaveLength(0);
  });

  it("with the tab visible, a new suggested change raises a pop-up and a polite announcement, and no browser notification", () => {
    FakeNotification.permission = "granted";
    const { update } = setup({ proposals: [proposal("p1")] });
    update({ proposals: [proposal("p1"), proposal("p2")] });
    expect(cardTitles()).toEqual(["Turn on email p2"]);
    expect(within(stack()!).getByText("Claude Code suggests a change")).toBeTruthy();
    expect(announcer().getAttribute("aria-live")).toBe("polite");
    expect(announcer().textContent).toBe("New in Inbox: Claude Code suggests a change. Turn on email p2.");
    // the stack's own live region is off, so the arrival is read once
    expect(stack()!.getAttribute("aria-live")).toBeNull();
    expect(FakeNotification.shown).toHaveLength(0);
    // a refetch with the same items raises nothing more
    update({ proposals: [proposal("p1"), proposal("p2")] });
    expect(cardTitles()).toEqual(["Turn on email p2"]);
  });

  it("with the tab hidden and permission granted, fires a browser notification (title, plain body, a tag per item) whose click opens the item", () => {
    FakeNotification.permission = "granted";
    const { update, onReview } = setup({ approvals: [] });
    hidden = true;
    update({ approvals: [approval("apr_9")] });
    expect(FakeNotification.shown).toHaveLength(1);
    const shown = FakeNotification.shown[0]!;
    expect(shown.title).toBe("claude-code asks for approval");
    expect(shown.options.body).toBe("Deploy to production");
    expect(shown.options.tag).toBe("tangebricks:acme:apr_9");
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    act(() => shown.onclick?.());
    expect(focus).toHaveBeenCalled();
    expect(onReview).toHaveBeenCalledWith("apr_9");
    expect(shown.closed).toBe(true);
    expect(stack()).toBeNull();
  });

  it("with the tab hidden but permission not granted, or no Notification API, fires none; the pop-up still waits", () => {
    FakeNotification.permission = "denied";
    const { update } = setup();
    hidden = true;
    update({ proposals: [proposal("p1")] });
    expect(FakeNotification.shown).toHaveLength(0);
    expect(cardTitles()).toEqual(["Turn on email p1"]);
    cleanup();
    vi.stubGlobal("Notification", undefined);
    const second = setup();
    second.update({ proposals: [proposal("p2")] });
    expect(cardTitles()).toEqual(["Turn on email p2"]);
    // no ask either, with nothing to ask
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });

  it("shows at most 3 cards with the rest counted; Review opens the item, Dismiss only closes the card", () => {
    const { update, onReview } = setup();
    update({ proposals: ["p1", "p2", "p3", "p4"].map((id) => proposal(id)) });
    expect(cardTitles()).toEqual(["Turn on email p4", "Turn on email p3", "Turn on email p2"]);
    expect(stack()!.textContent).toContain("1 more waiting in Inbox");
    fireEvent.click(screen.getByRole("button", { name: "Review: Turn on email p4" }));
    expect(onReview).toHaveBeenCalledWith("p4");
    expect(cardTitles()).toEqual(["Turn on email p3", "Turn on email p2", "Turn on email p1"]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Turn on email p2" }));
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(cardTitles()).toEqual(["Turn on email p3", "Turn on email p1"]);
  });

  it("a card leaves once its item stops waiting: accepted in another tab, or an approval expired", () => {
    const { update } = setup();
    update({ proposals: [proposal("p1")], approvals: [approval("apr_1")] });
    expect(cardTitles()).toEqual(["Deploy to production", "Turn on email p1"]);
    update({ proposals: [proposal("p1", { status: "accepted" })] });
    expect(cardTitles()).toEqual(["Deploy to production"]);
    update({ now: Date.now() + 2 * 3_600_000 });
    expect(stack()).toBeNull();
  });

  it("raises no pop-up for the person's own suggestion", () => {
    const { update } = setup();
    update({ proposals: [proposal("p1", { actor: { type: "human", id: "usr_1" } } as Partial<ProposalRecord>)] });
    expect(stack()).toBeNull();
    expect(announcer().textContent).toBe("");
  });

  it("on the Inbox page an arrival is announced but raises no pop-up; opening the Inbox clears the cards", () => {
    const { update } = setup();
    update({ proposals: [proposal("p1")] });
    expect(cardTitles()).toEqual(["Turn on email p1"]);
    update({ onInboxPage: true });
    expect(stack()).toBeNull();
    update({ proposals: [proposal("p1"), proposal("p2")] });
    expect(stack()).toBeNull();
    expect(announcer().textContent).toContain("Turn on email p2");
    update({ onInboxPage: false });
    expect(stack()).toBeNull();
  });

  it("a new project starts a new baseline", () => {
    const { update } = setup({ proposals: [proposal("p1")] });
    update({ project: "other", proposals: undefined });
    update({ proposals: [proposal("q1"), proposal("q2")] });
    expect(stack()).toBeNull();
    update({ proposals: [proposal("q1"), proposal("q2"), proposal("q3")] });
    expect(cardTitles()).toEqual(["Turn on email q3"]);
  });
});

describe("the permission ask", () => {
  it("shows with the first pop-up; only its button asks the browser, and the ask then goes", async () => {
    const { update } = setup();
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
    update({ proposals: [proposal("p1")] });
    const ask = screen.getByRole("group", { name: /browser notification/ });
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole("button", { name: "Turn on notifications" }));
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("group", { name: /browser notification/ })).toBeNull());
    // granted: a later arrival with the tab hidden reaches the browser
    hidden = true;
    update({ proposals: [proposal("p1"), proposal("p2")] });
    expect(FakeNotification.shown.map((n) => n.options.body)).toEqual(["Turn on email p2"]);
  });

  it("Not now is remembered in this browser; a denied or granted permission is never asked", () => {
    const first = setup();
    first.update({ proposals: [proposal("p1")] });
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    cleanup();
    const again = setup();
    again.update({ proposals: [proposal("p2")] });
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
    cleanup();
    window.localStorage.clear();
    FakeNotification.permission = "denied";
    const denied = setup();
    denied.update({ proposals: [proposal("p3")] });
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });
});

describe("the push offer (story 12.6)", () => {
  it("a failed Turn on push says why in a toast and keeps the offer, so the person can try again", async () => {
    FakeNotification.permission = "granted";
    vi.stubGlobal("PushManager", class {});
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { register: vi.fn(), getRegistration: vi.fn() } });
    useStudioStore.setState({ user: { id: "usr_1" } as never });
    let keyReads = 0;
    vi.stubGlobal("fetch", async () => {
      keyReads += 1;
      // The key was there when the offer showed; push was switched off on the Studio before the click.
      return keyReads === 1
        ? Response.json({ publicKey: "BAAA", keyId: "key-one-0000000a" })
        : Response.json({ error: { code: "PUSH_NOT_CONFIGURED", message: "Push is not set up" } }, { status: 503 });
    });
    try {
      render(<Toaster />);
      const { update } = setup({ orgId: "org_a" });
      update({ proposals: [proposal("p1")] });
      const allow = await screen.findByRole("button", { name: PUSH_COPY.offerAllow });
      fireEvent.click(allow);
      await waitFor(() => expect(document.body.textContent).toContain(describeError({ code: "PUSH_NOT_CONFIGURED" }).text));
      expect(screen.getByRole("button", { name: PUSH_COPY.offerAllow })).toBeTruthy();
      expect(window.localStorage.getItem("studio.push.v1")).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
      useStudioStore.setState({ user: null });
    }
  });
});

describe("the Inbox pop-up's additions (src/ui)", () => {
  it("can leave announcing to the page, shows an ask card, and keeps focus in the stack after a keyboard Dismiss", () => {
    const items = [1, 2].map((n) => ({ id: `a${n}`, agent: "Coding agent", title: `Change ${n}` }));
    const onAllow = vi.fn();
    const onDecline = vi.fn();
    function Page({ list, onDismiss }: { list: typeof items; onDismiss: (id: string) => void }) {
      return (
        <InboxPopups
          items={list}
          onReview={() => undefined}
          onDismiss={onDismiss}
          announce={false}
          ask={{ text: "Turn them on?", allowLabel: "Allow", declineLabel: "Later", onAllow, onDecline }}
        />
      );
    }
    let list = items;
    const view = render(<Page list={list} onDismiss={() => undefined} />);
    const onDismiss = (id: string) => {
      list = list.filter((i) => i.id !== id);
      view.rerender(<Page list={list} onDismiss={onDismiss} />);
    };
    view.rerender(<Page list={list} onDismiss={onDismiss} />);
    const region = screen.getByRole("region", { name: "Agent activity" });
    expect(region.getAttribute("aria-live")).toBeNull();
    const ask = within(region).getByRole("group", { name: "Turn them on?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Allow" }));
    fireEvent.click(within(ask).getByRole("button", { name: "Later" }));
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(onDecline).toHaveBeenCalledTimes(1);
    const dismissTop = within(region).getByRole("button", { name: "Dismiss: Change 2" });
    dismissTop.focus();
    fireEvent.click(dismissTop);
    expect(within(region).getAllByRole("listitem")).toHaveLength(1);
    expect(document.activeElement?.closest("[data-slot=inbox-popup]")?.textContent).toContain("Change 1");
  });
});

describe("the sidebar count follows inbox frames", () => {
  it("reads the proposals hook: an inbox frame makes it load again and the count moves, with no polling", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "acme",
    });
    let answer: ProposalRecord[] = [proposal("p1")];
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ proposals: answer }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Count() {
      const { data } = useProposalList("acme");
      return <span data-testid="count">{inboxCount(data ?? [], [])}</span>;
    }
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    render(<Count />, { wrapper });
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("1"));
    const calls = fetchSpy.mock.calls.length;
    answer = [proposal("p1"), proposal("p2")];
    act(() => applyInboxFrame(client, "acme", { type: "inbox", project: "acme", kind: "proposal", id: "p2", event: "created", at: new Date().toISOString() }));
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("2"));
    expect(fetchSpy.mock.calls.length).toBe(calls + 1);
  });

  it("without a query client (a shell in unit tests) there is no query and no request", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    function Count() {
      const { data } = useProposalList("acme");
      return <span data-testid="count">{data === undefined ? "none" : data.length}</span>;
    }
    render(<Count />);
    expect(screen.getByTestId("count").textContent).toBe("none");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("review fixes", () => {
  it("1: the stack sits under the top bar, and under the preview strip while a suggested change is previewed", () => {
    const { update } = setup();
    update({ proposals: [proposal("p1")] });
    expect(stack()!.className).toContain("top-inbox-popup-top");
    expect(stack()!.style.top).toBe("");
    // Story 8.13: under the strip's measured bottom edge (12px below it, `mt-3`), not a one-line strip's assumed height:
    // a strip that wraps, or a window that resizes, moves the stack with it.
    const strip = document.createElement("section");
    document.body.append(strip);
    let bottom = 89;
    strip.getBoundingClientRect = () => ({ bottom }) as DOMRect;
    update({ previewStrip: strip });
    expect(stack()!.className).not.toContain("top-inbox-popup-top");
    expect(stack()!.className).toContain("mt-3");
    expect(stack()!.style.top).toBe("89px");
    bottom = 129;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(stack()!.style.top).toBe("129px");
    update({ previewStrip: null });
    expect(stack()!.className).toContain("top-inbox-popup-top");
    expect(stack()!.style.top).toBe("");
    strip.remove();
  });

  it("2: the last card dismissed from the keyboard gives focus back to where it came from, else to the sidebar's Inbox", () => {
    const outside = document.createElement("button");
    outside.textContent = "Somewhere on the page";
    document.body.append(outside);
    const inboxLink = document.createElement("a");
    inboxLink.href = "#inbox";
    inboxLink.setAttribute("data-testid", "sidebar-item-inbox");
    document.body.append(inboxLink);
    try {
      FakeNotification.permission = "granted";
      const { update } = setup();
      update({ proposals: [proposal("p1")] });
      outside.focus();
      const dismiss = screen.getByRole("button", { name: "Dismiss: Turn on email p1" });
      dismiss.focus();
      fireEvent.click(dismiss);
      expect(stack()).toBeNull();
      expect(document.activeElement).toBe(outside);

      // the element it came from is gone: the sidebar's Inbox link
      update({ proposals: [proposal("p1"), proposal("p2")] });
      outside.focus();
      const next = screen.getByRole("button", { name: "Dismiss: Turn on email p2" });
      next.focus();
      outside.remove();
      fireEvent.click(next);
      expect(document.activeElement).toBe(inboxLink);
    } finally {
      outside.remove();
      inboxLink.remove();
    }
  });

  it("2: both ask buttons give focus back to where it came from", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      const { update } = setup();
      update({ proposals: [proposal("p1")] });
      outside.focus();
      const notNow = screen.getByRole("button", { name: "Not now" });
      notNow.focus();
      fireEvent.click(notNow);
      expect(document.activeElement).toBe(outside);
      cleanup();
      window.localStorage.clear();
      document.body.append(outside);
      const again = setup();
      again.update({ proposals: [proposal("p2")] });
      outside.focus();
      const allow = screen.getByRole("button", { name: "Turn on notifications" });
      allow.focus();
      fireEvent.click(allow);
      expect(document.activeElement).toBe(outside);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull());
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("3: a failed proposals listing is said (isError), so the count is marked unknown", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "acme",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "INTERNAL", message: "down" } }), { status: 500 })),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const { isError } = useProposalList("acme");
      return <span data-testid="state">{isError ? "error" : "ok"}</span>;
    }
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));
  });

  it("4: two arrivals in one answer, and two with the same words, are each announced", () => {
    const { update } = setup();
    update({ proposals: [proposal("p1"), proposal("p2")] });
    const lines = () => Array.from(announcer().querySelectorAll("p")).map((p) => p.textContent);
    expect(lines()).toEqual([
      "New in Inbox: Claude Code suggests a change. Turn on email p1.",
      "New in Inbox: Claude Code suggests a change. Turn on email p2.",
    ]);
    update({ proposals: [proposal("p1"), proposal("p2"), proposal("p3", { summary: "Same words" }), proposal("p4", { summary: "Same words" })] });
    expect(lines().slice(-2)).toEqual(["New in Inbox: Claude Code suggests a change. Same words.", "New in Inbox: Claude Code suggests a change. Same words."]);
    expect(announcer().getAttribute("aria-relevant")).toBe("additions");
  });

  it("5: a browser notification closes when its card is dismissed, its item is decided, or the tab is seen again", () => {
    FakeNotification.permission = "granted";
    const { update } = setup();
    hidden = true;
    update({ proposals: [proposal("p1"), proposal("p2"), proposal("p3")] });
    const [n1, n2, n3] = FakeNotification.shown;
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Turn on email p1" }));
    expect(n1!.closed).toBe(true);
    update({ proposals: [proposal("p1"), proposal("p2", { status: "rejected" }), proposal("p3")] });
    expect(n2!.closed).toBe(true);
    expect(n3!.closed).toBe(false);
    hidden = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(n3!.closed).toBe(true);
  });

  it("6: focusInboxList waits frames for the list, then settles for the Inbox heading", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const run = () => frames.splice(0).forEach((cb) => cb(0));
    const view = document.createElement("div");
    view.setAttribute("data-testid", "view-inbox");
    view.innerHTML = "<h1>Inbox</h1>";
    document.body.append(view);
    try {
      focusInboxList(5);
      run();
      run();
      const list = document.createElement("div");
      list.setAttribute("role", "listbox");
      list.tabIndex = 0;
      view.append(list);
      run();
      expect(document.activeElement).toBe(list);
      list.remove();
      focusInboxList(3);
      run();
      run();
      run();
      const heading = view.querySelector("h1")!;
      expect(heading.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(heading);
    } finally {
      view.remove();
    }
  });

  it("7: someone who cannot approve reads approval arrivals without a promise to act", () => {
    expect(arrivalHeadline("approval", "claude-code", { canApprove: false, action: "deploy" })).toBe("claude-code's deploy needs approval");
    expect(arrivalHeadline("approval", "claude-code", { canApprove: false, action: "something_new" })).toBe("claude-code's request needs approval");
    expect(arrivalHeadline("proposal", "claude-code", { canApprove: false })).toBe("claude-code suggests a change");
    FakeNotification.permission = "granted";
    const { update } = setup({ canApprove: false });
    hidden = true;
    update({ approvals: [approval("apr_1")] });
    expect(within(stack()!).getByText("claude-code's deploy needs approval")).toBeTruthy();
    expect(announcer().textContent).toBe("New in Inbox: claude-code's deploy needs approval. Deploy to production.");
    expect(FakeNotification.shown[0]!.title).toBe("claude-code's deploy needs approval");
  });
});
