// Story 7.5: the display components' states and keyboard behaviour (component-specs 5, 8, 9, 14, 15, 21, 22; EXPERIENCE.md
// Fix-it). The table has its own file (table.test.tsx).
import { PlusIcon } from "@phosphor-icons/react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Callout } from "../../src/ui/callout.tsx";
import { Card } from "../../src/ui/card.tsx";
import { CountBadge, formatCount } from "../../src/ui/count-badge.tsx";
import { EmptyState } from "../../src/ui/empty-state.tsx";
import { ErrorState } from "../../src/ui/error-state.tsx";
import { Field } from "../../src/ui/field.tsx";
import { FixIt, highlightField } from "../../src/ui/fix-it.tsx";
import { Input } from "../../src/ui/input.tsx";
import { HIGHLIGHT_MS } from "../../src/ui/lib/utils.ts";
import { List } from "../../src/ui/list-row.tsx";
import type { ListRowItem } from "../../src/ui/list-row.tsx";
import { PageHeader } from "../../src/ui/page-header.tsx";
import { ProgressSteps, formatElapsed } from "../../src/ui/progress-steps.tsx";
import type { ProgressStep } from "../../src/ui/progress-steps.tsx";
import { Loading, SLOW_LOADING_MS, Skeleton } from "../../src/ui/skeleton.tsx";
import { Tag } from "../../src/ui/tag.tsx";
import { TruncatedText } from "../../src/ui/truncated-text.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Tag", () => {
  it("shows a dot and its word, with the colour role on the tag", () => {
    render(<Tag status="danger">Failing</Tag>);
    const tag = screen.getByText("Failing").closest("[data-slot=tag]")!;
    expect(tag.getAttribute("data-status")).toBe("danger");
    expect(tag.querySelector("[data-slot=status-dot]")?.getAttribute("aria-hidden")).toBe("true");
    expect(tag.querySelector("[data-slot=status-dot]")?.className).toContain("halo-danger");
  });

  it("requires a word: colour is never the only signal", () => {
    // @ts-expect-error a status tag without its word does not type-check
    const missing = <Tag status="ok" />;
    // @ts-expect-error the word is text, not an element
    const element = <Tag status="ok">{<span />}</Tag>;
    // @ts-expect-error only the status roles exist
    const role = <Tag status="purple">On</Tag>;
    expect([missing, element, role]).toHaveLength(3);
  });
});

describe("CountBadge", () => {
  it("caps at 99+ and keeps whole numbers", () => {
    expect(formatCount(7)).toBe("7");
    expect(formatCount(99)).toBe("99");
    expect(formatCount(120)).toBe("99+");
    expect(formatCount(12, 9)).toBe("9+");
    expect(formatCount(-3)).toBe("0");
  });

  it("is hidden at zero unless asked, and reads its label after the number", () => {
    const { container, rerender } = render(<CountBadge count={0} label="items to review" />);
    expect(container.querySelector("[data-slot=count-badge]")).toBeNull();
    rerender(<CountBadge count={0} showZero label="items to review" />);
    expect(container.querySelector("[data-slot=count-badge]")?.textContent).toBe("0 items to review");
    rerender(<CountBadge count={120} />);
    expect(container.querySelector("[data-slot=count-badge]")?.textContent).toBe("99+");
    expect(container.querySelector("[data-slot=count-badge]")?.className).toContain("tabular-nums");
  });
});

describe("Card", () => {
  it("opens from a click anywhere or Enter on its button, and its action does not open it", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onAction = vi.fn();
    render(<Card title="Invoice to email" description="Template" onOpen={onOpen} action={{ label: "Use template", onClick: onAction }} />);
    const open = screen.getByRole("button", { name: "Invoice to email" });
    expect(open.getAttribute("aria-describedby")).toBeTruthy();
    await user.click(open);
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Use template" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(open);
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("story 8.9: disabled keeps its tab stop, opens nothing and says why as text it is described by", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onAction = vi.fn();
    const reason = "Viewers can't apply templates. Ask an owner, admin or builder.";
    render(
      <Card title="AI credits SaaS" description="Sign-in" onOpen={onOpen} action={{ label: "Use template", onClick: onAction }} disabledReason={reason} />,
    );
    const open = screen.getByRole("button", { name: "AI credits SaaS" });
    expect(open.getAttribute("aria-disabled")).toBe("true");
    const described = (open.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(["Sign-in", reason]);
    await user.click(open);
    await user.keyboard("{Enter}");
    expect(onOpen).not.toHaveBeenCalled();
    // Still a tab stop (aria-disabled, not disabled), so the reason is read with it.
    expect(open.hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Use template" }));
    expect(onAction).not.toHaveBeenCalled();
  });

  it("without onOpen it is a summary with no button; loading shows skeletons in a busy region", () => {
    const { rerender } = render(<Card title="Production" description="Live at revision 41." />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("heading", { name: "Production" })).toBeTruthy();
    rerender(<Card title="Production" loading />);
    const busy = screen.getByRole("status", { name: "Loading Production" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);
  });

  it("loading adds the plain message after 10s, like the table", () => {
    vi.useFakeTimers();
    render(<Card title="Production" loading />);
    const busy = screen.getByRole("status", { name: "Loading Production" });
    expect(busy.querySelector("[data-slot=loading-slow]")).toBeNull();
    act(() => vi.advanceTimersByTime(SLOW_LOADING_MS));
    expect(busy.querySelector("[data-slot=loading-slow]")?.textContent).toMatch(/taking longer than usual/);
  });

  it("the heading level follows headingLevel, 3 by default", () => {
    const { rerender } = render(<Card title="Production" />);
    expect(screen.getByRole("heading", { level: 3, name: "Production" })).toBeTruthy();
    rerender(<Card title="Production" headingLevel={2} />);
    expect(screen.getByRole("heading", { level: 2, name: "Production" })).toBeTruthy();
  });

  it("meta sits above the click target: a cut-off tag shows its tooltip on hover, and a click on it opens the card", async () => {
    mockTruncation();
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<Card title="Production" onOpen={onOpen} meta={<Tag status="warn">Waiting for the owner to approve</Tag>} />);
    const meta = document.querySelector<HTMLElement>("[data-slot=card-meta]")!;
    expect(meta.className).toContain("relative");
    expect(meta.className).toContain("z-10");
    expect(meta.getAttribute("role")).toBeNull();
    expect(meta.hasAttribute("tabindex")).toBe(false);
    await user.hover(within(meta).getByText("Waiting for the owner to approve"));
    await waitFor(() => expect(document.querySelector("[data-slot=tooltip]")?.textContent).toBe("Waiting for the owner to approve"));
    await user.click(meta);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

const ITEMS: ListRowItem[] = [
  { id: "a", title: "Add an invoices table", status: { status: "info", word: "New" }, meta: "5 min ago" },
  { id: "b", title: "Send a receipt", status: { status: "danger", word: "Risky" }, meta: "1 h ago" },
  { id: "c", title: "Rename the workflow", meta: "2 d ago" },
];

function ControlledList({ onOpen, density }: { onOpen?: (id: string) => void; density?: "compact" | "two-line" }) {
  const [selected, setSelected] = useState<string | null>("a");
  return <List label="Suggested changes" items={ITEMS} selectedId={selected} onSelect={setSelected} onOpen={onOpen} density={density} empty={LIST_EMPTY} />;
}

const LIST_EMPTY = {
  title: "Suggested changes wait here.",
  body: "Ask your agent for a change.",
  action: { label: "Connect an agent", onClick: () => undefined },
};

/** jsdom has no layout: every element reports its text as wider than its box, so TruncatedText sees it cut off. */
function mockTruncation() {
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
}

describe("List", () => {
  it("is one tab stop; Up and Down move and the selection follows; Home and End jump; Enter opens", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<ControlledList onOpen={onOpen} />);
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.tabIndex)).toEqual([0, -1, -1]);
    await user.tab();
    expect(document.activeElement).toBe(options[0]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(options[1]);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(options[0]!.getAttribute("aria-selected")).toBe("false");
    await user.keyboard("{End}");
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(options[2]);
    await user.keyboard("{Home}");
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledWith("a");
    await user.click(options[1]!);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(options.map((o) => o.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("selects with Space and Enter when there is nothing to open; rows show their status word and meta", async () => {
    const user = userEvent.setup();
    render(<ControlledList density="two-line" />);
    const options = screen.getAllByRole("option");
    expect(within(options[1]!).getByText("Risky")).toBeTruthy();
    expect(within(options[1]!).getByText("1 h ago")).toBeTruthy();
    expect(options[0]!.className).toContain("h-row-height-two-line");
    options[2]!.focus();
    await user.keyboard(" ");
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");
    options[1]!.focus();
    await user.keyboard("{Enter}");
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
  });

  it("keyboard focus on a row shows the full text of its cut-off title, with no extra tab stop", async () => {
    mockTruncation();
    const user = userEvent.setup();
    render(<ControlledList />);
    const options = screen.getAllByRole("option");
    expect(options[0]!.querySelector("[data-slot=truncated-text]")!.hasAttribute("tabindex")).toBe(false);
    await user.tab();
    expect(document.activeElement).toBe(options[0]);
    const tooltips = () => [...document.querySelectorAll("[data-slot=tooltip]")].map((t) => t.textContent);
    await waitFor(() => expect(tooltips()).toEqual(expect.arrayContaining(["Add an invoices table"])));
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(tooltips()).toEqual(expect.arrayContaining(["Send a receipt"])));
    await waitFor(() => expect(tooltips()).not.toContain("Add an invoices table"));
  });

  it("never renders an empty listbox: the empty state, skeleton rows with the 10s message, or a sentence and Retry", () => {
    vi.useFakeTimers();
    const props = { label: "Suggested changes", items: [], empty: LIST_EMPTY };
    const { rerender } = render(<List {...props} />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect an agent" }).getAttribute("data-variant")).toBe("primary");

    rerender(<List {...props} loading density="two-line" />);
    expect(screen.queryByRole("listbox")).toBeNull();
    const busy = screen.getByRole("status", { name: "Loading Suggested changes" });
    const skeletons = busy.querySelectorAll("[data-slot=skeleton]");
    expect(skeletons.length).toBeGreaterThan(0);
    expect(skeletons[0]!.className).toContain("h-row-height-two-line");
    expect(busy.querySelector("[data-slot=loading-slow]")).toBeNull();
    act(() => vi.advanceTimersByTime(SLOW_LOADING_MS));
    expect(busy.querySelector("[data-slot=loading-slow]")).not.toBeNull();

    const onRetry = vi.fn();
    rerender(<List {...props} items={ITEMS} error={{ sentence: "The changes didn't load because the project is offline.", onRetry }} />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByText("The changes didn't load because the project is offline.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("TruncatedText", () => {
  it("outside a focusable row, cut-off text is a tab stop of its own and shows the full text on focus", async () => {
    mockTruncation();
    const user = userEvent.setup();
    render(<TruncatedText>A long name that is cut off</TruncatedText>);
    const text = screen.getByText("A long name that is cut off");
    await waitFor(() => expect(text.tabIndex).toBe(0));
    await user.tab();
    expect(document.activeElement).toBe(text);
    await waitFor(() => expect(document.querySelector("[data-slot=tooltip]")?.textContent).toBe("A long name that is cut off"));
  });

  it("text that fits is not a tab stop", () => {
    render(<TruncatedText>Short</TruncatedText>);
    expect(screen.getByText("Short").hasAttribute("tabindex")).toBe(false);
  });
});

describe("PageHeader", () => {
  it("shows the title, the description and the actions; the arrow keys choose a tab", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <PageHeader
        title="invoices"
        description="A data table."
        actions={<button type="button">Add record</button>}
        tabs={{
          label: "Table views",
          value: "records",
          onValueChange,
          items: [
            { value: "records", label: "Records", count: 60 },
            { value: "fields", label: "Fields" },
          ],
        }}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "invoices" })).toBeTruthy();
    expect(screen.getByText("A data table.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add record" })).toBeTruthy();
    const records = screen.getByRole("tab", { name: /Records/ });
    expect(records.getAttribute("aria-selected")).toBe("true");
    records.focus();
    await user.keyboard("{ArrowRight}");
    expect(onValueChange).toHaveBeenCalledWith("fields");
  });
});

describe("Callout", () => {
  it("shows the title, the body, a distinct icon per variant, and runs its action", async () => {
    const user = userEvent.setup();
    const fix = vi.fn();
    const { container } = render(
      <>
        <Callout variant="info" title="Nothing changes until you accept" />
        <Callout variant="danger" title="Deploy is blocked" action={{ label: "Add a Stripe key", onClick: fix }}>
          The payments brick needs a key.
        </Callout>
      </>,
    );
    const callouts = container.querySelectorAll("[data-slot=callout]");
    expect([...callouts].map((c) => c.getAttribute("data-variant"))).toEqual(["info", "danger"]);
    expect(callouts[0]!.querySelector("svg")?.outerHTML).not.toBe(callouts[1]!.querySelector("svg")?.outerHTML);
    expect(screen.getByText("The payments brick needs a key.")).toBeTruthy();
    expect(within(callouts[0] as HTMLElement).queryByRole("button")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add a Stripe key" }));
    expect(fix).toHaveBeenCalledTimes(1);
  });
});

describe("EmptyState", () => {
  it("has two sentences, one primary action and an optional Learn how link", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <EmptyState
        title="Bricks add features."
        body="Turn one on."
        action={{ label: "Browse bricks", icon: PlusIcon, onClick }}
        learnHref="https://example.com/docs"
      />,
    );
    const action = screen.getByRole("button", { name: "Browse bricks" });
    expect(action.getAttribute("data-variant")).toBe("primary");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    await user.click(action);
    expect(onClick).toHaveBeenCalledTimes(1);
    const learn = screen.getByRole("link", { name: /Learn how/ });
    expect(learn.getAttribute("href")).toBe("https://example.com/docs");
    expect(learn.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("a disabled action says why", () => {
    render(
      <EmptyState
        title="Workflows run steps."
        body="Ask an owner."
        action={{ label: "New workflow", onClick: () => undefined, disabledReason: "Viewers can't create workflows." }}
      />,
    );
    const action = screen.getByRole("button", { name: "New workflow" });
    expect(action.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Viewers can't create workflows.")).toBeTruthy();
  });
});

describe("Skeleton and Loading", () => {
  it("skeletons are hidden from assistive technology; the region adds a plain message after 10s", () => {
    vi.useFakeTimers();
    render(
      <Loading label="Loading runs">
        <Skeleton shape="row" />
      </Loading>,
    );
    const region = screen.getByRole("status", { name: "Loading runs" });
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(region.querySelector("[data-slot=skeleton]")?.getAttribute("aria-hidden")).toBe("true");
    expect(region.querySelector("[data-slot=skeleton]")?.className).toContain("h-row-height");
    act(() => vi.advanceTimersByTime(SLOW_LOADING_MS - 1));
    expect(region.querySelector("[data-slot=loading-slow]")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(region.querySelector("[data-slot=loading-slow]")?.textContent).toMatch(/taking longer than usual/);
    expect(region.textContent).not.toMatch(/sorry/i);
  });
});

describe("ProgressSteps", () => {
  const steps: ProgressStep[] = [
    { id: "check", title: "Check the blueprint", state: "done", sentence: "Every step has what it needs.", elapsedMs: 2_000 },
    { id: "deploy", title: "Deploy", state: "running", sentence: "Uploading.", elapsedMs: 65_000 },
    { id: "try", title: "Try it", state: "waiting", sentence: "Waits for the deploy.", elapsedMs: 0 },
  ];

  it("formats elapsed time as m:ss or h:mm:ss", () => {
    expect(formatElapsed(7_000)).toBe("0:07");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
  });

  it("shows each step's state word and sentence, marks the running step, and times only started steps", () => {
    render(
      <ProgressSteps label="Deploy to preview" steps={steps} result={{ url: "https://app.example.dev", sampleRequest: "curl https://app.example.dev" }} />,
    );
    const items = within(screen.getByRole("list", { name: "Deploy to preview" })).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-state"))).toEqual(["done", "running", "waiting"]);
    expect(within(items[1]!).getByText("Running")).toBeTruthy();
    expect(items[1]!.getAttribute("aria-current")).toBe("step");
    expect(items[1]!.querySelector("[data-slot=elapsed]")?.textContent).toBe("Elapsed 1:05");
    expect(items[2]!.querySelector("[data-slot=elapsed]")).toBeNull();
    // Not done yet: no URL.
    expect(screen.queryByText("https://app.example.dev")).toBeNull();
  });

  it("a failed step says what, why and offers its fix; success shows the URL and copies the request", async () => {
    const user = userEvent.setup();
    const fix = vi.fn();
    const failed: ProgressStep[] = [
      {
        id: "deploy",
        title: "Deploy",
        state: "failed",
        sentence: "Cloudflare refused the upload.",
        why: "The token can't edit Workers.",
        fix: { label: "Update the token", onClick: fix },
      },
    ];
    const { rerender } = render(<ProgressSteps label="Deploy" steps={failed} />);
    expect(screen.getByText("Cloudflare refused the upload.")).toBeTruthy();
    expect(screen.getByText("The token can't edit Workers.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Update the token" }));
    expect(fix).toHaveBeenCalledTimes(1);
    // @ts-expect-error a failed step must say why and offer a fix
    const incomplete: ProgressStep = { id: "x", title: "X", state: "failed", sentence: "Failed." };
    expect(incomplete.state).toBe("failed");

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    rerender(
      <ProgressSteps
        label="Try"
        steps={[{ id: "t", title: "Try", state: "done", sentence: "It answered." }]}
        result={{ url: "https://app.example.dev", sampleRequest: "curl https://app.example.dev" }}
      />,
    );
    expect(screen.getByRole("link", { name: /https:\/\/app\.example\.dev/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Copy request" }));
    expect(writeText).toHaveBeenCalledWith("curl https://app.example.dev");
    await waitFor(() => expect(screen.getByText("Copied.")).toBeTruthy());
  });

  it("story 8.11: a failure's code waits under Details, its fix can be disabled with the reason, and the result takes a lead and extra content", () => {
    const { container, rerender } = render(
      <ProgressSteps
        label="Try"
        steps={[
          {
            id: "s",
            title: "Start your app",
            state: "failed",
            sentence: "Start your app didn't finish.",
            why: "The sandbox hit one of its free limits.",
            fix: { label: "Try again", onClick: () => undefined, disabledReason: "Viewers can't deploy." },
            details: "SANDBOX_QUOTA_EXCEEDED",
          },
        ]}
      />,
    );
    const details = container.querySelector('[data-slot="progress-details"]') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("SANDBOX_QUOTA_EXCEEDED");
    expect(screen.getByRole("button", { name: /Try again/ }).getAttribute("aria-disabled")).toBe("true");

    rerender(
      <ProgressSteps
        label="Try"
        steps={[{ id: "t", title: "Try", state: "done", sentence: "It answered." }]}
        result={{
          url: "https://app.example.dev/data",
          sampleRequest: "GET https://app.example.dev/data",
          lead: "Your app's data answers at",
          extra: <p>Send it here.</p>,
        }}
      />,
    );
    expect(container.querySelector('[data-slot="progress-result"]')?.textContent).toContain("Your app's data answers at");
    expect(screen.getByText("Send it here.")).toBeTruthy();
  });
});

describe("ErrorState", () => {
  it("shows the sentence and Retry; the code waits under Details; retrying keeps the label", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { rerender, container } = render(
      <ErrorState sentence="The rows didn't load because the project is offline." onRetry={onRetry} details="PROJECT_OFFLINE" />,
    );
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.getAttribute("aria-describedby")).toBeTruthy();
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText("PROJECT_OFFLINE")).toBeTruthy();
    rerender(<ErrorState sentence="The rows didn't load." onRetry={onRetry} retrying />);
    const busy = screen.getByRole("button", { name: "Try again" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    await user.click(busy);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("warns in development about an apology or a bare code", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<ErrorState sentence="Sorry, something broke." onRetry={() => undefined} />);
    render(<ErrorState sentence="PROJECT_OFFLINE" onRetry={() => undefined} />);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/apologise/), expect.stringMatching(/raw code/)]);
    warn.mockRestore();
  });
});

describe("FixIt", () => {
  it("calls the jump handler, then focuses the field and highlights it for 2s", () => {
    vi.useFakeTimers();
    const onFix = vi.fn();
    render(
      <>
        <FixIt sentence="The Send email step has no recipient." targetId="recipient" onFix={onFix} />
        <Field label="Recipient" id="recipient">
          <Input />
        </Field>
      </>,
    );
    const fix = screen.getByRole("button", { name: "Fix" });
    expect(fix.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.click(fix);
    expect(onFix).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    const field = screen.getByRole("textbox", { name: "Recipient" });
    expect(document.activeElement).toBe(field);
    expect(field.hasAttribute("data-fix-highlight")).toBe(true);
    expect(field.className).toContain("data-fix-highlight:ring-2");
    act(() => vi.advanceTimersByTime(HIGHLIGHT_MS - 2));
    expect(field.hasAttribute("data-fix-highlight")).toBe(true);
    act(() => vi.advanceTimersByTime(2));
    expect(field.hasAttribute("data-fix-highlight")).toBe(false);
    expect(field.className).not.toContain("data-fix-highlight:ring-2");
  });

  it("waits for a field that mounts after the jump handler (a tab opening)", () => {
    vi.useFakeTimers();
    function Later() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <FixIt sentence="The step has no recipient." targetId="later" onFix={() => setTimeout(() => setOpen(true), 60)} />
          {open ? <input id="later" aria-label="Later" /> : null}
        </>
      );
    }
    render(<Later />);
    fireEvent.click(screen.getByRole("button", { name: "Fix" }));
    // Step by step, so React renders the opened field between FixIt's attempts.
    for (let i = 0; i < 8; i++) act(() => vi.advanceTimersByTime(25));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Later" }));
    expect(screen.getByRole("textbox", { name: "Later" }).hasAttribute("data-fix-highlight")).toBe(true);
  });

  it("highlightField focuses the first control inside a container, and does not scroll smoothly under reduced motion", () => {
    vi.useFakeTimers();
    const matchMedia = vi.fn().mockReturnValue({ matches: true });
    vi.stubGlobal("matchMedia", matchMedia);
    const scroll = vi.fn();
    render(
      <div id="box">
        <input aria-label="Inner" />
      </div>,
    );
    const box = document.getElementById("box")!;
    box.scrollIntoView = scroll;
    highlightField(box);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Inner" }));
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "auto" });
    expect(box.hasAttribute("data-fix-highlight")).toBe(true);
    vi.unstubAllGlobals();
  });
});
