import { ArrowSquareOutIcon, CopyIcon, DownloadSimpleIcon, PlusIcon, RocketLaunchIcon, TableIcon, TrashIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { BoundPlan } from "../../ui/bound-plan.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ConflictCard } from "../../ui/conflict-card.tsx";
import type { ConflictCardProps } from "../../ui/conflict-card.tsx";
import { Card } from "../../ui/card.tsx";
import { CountBadge } from "../../ui/count-badge.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import type { ErrorStateProps } from "../../ui/error-state.tsx";
import { Field } from "../../ui/field.tsx";
import { FixIt } from "../../ui/fix-it.tsx";
import { Input } from "../../ui/input.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListRowItem } from "../../ui/list-row.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { ProgressSteps } from "../../ui/progress-steps.tsx";
import type { ProgressStep } from "../../ui/progress-steps.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { TooltipProvider } from "../../ui/tooltip.tsx";

// The display components of story 7.5, each in every state its spec names (component-specs 5, 8, 9, 10, 14, 15, 21,
// 22; EXPERIENCE.md Fix-it and teaching empty states). Every cell carries `data-testid="gallery-display-<component>-
// <state>"`, which e2e/gallery.spec.ts checks against its list of states.

function State({ component, state, label, wide, children }: { component: string; state: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div
      data-testid={`gallery-display-${component}-${state}`}
      data-gallery-cell
      className={wide ? "col-span-3 flex min-w-0 flex-col gap-2" : "flex min-w-0 flex-col items-start gap-2"}
    >
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

/** A section of samples. `surface="panel"` puts them on an e1 panel; cards, lists and tables bring their own surface. */
function Section({
  id,
  title,
  note,
  surface = "panel",
  children,
}: {
  id: string;
  title: string;
  note: string;
  surface?: "panel" | "page";
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={`gallery-display-${id}-heading`} data-testid={`gallery-display-${id}`} className="mt-10">
      <h2 id={`gallery-display-${id}-heading`} className="type-h2">
        {title}
      </h2>
      <p className="mt-1 type-caption text-text-secondary">{note}</p>
      <div className={surface === "panel" ? "mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1" : "mt-4 grid grid-cols-3 gap-6"}>{children}</div>
    </section>
  );
}

const CONFLICT: ConflictCardProps = {
  title: "claude-code changed this step while you were editing it.",
  body: "Keep your version, or use the latest one and drop your edits.",
  rows: [
    { label: "Condition", mine: "lt", latest: "gt" },
    { label: "Value", mine: "50", latest: "100" },
    { label: "Subject", latest: "Low balance" },
  ],
  labels: { setting: "Setting", mine: "Yours", latest: "Latest", empty: "Not set" },
  keepMineLabel: "Keep mine",
  useLatestLabel: "Use latest",
  onKeepMine: () => undefined,
  onUseLatest: () => undefined,
};

interface Invoice extends Record<string, unknown> {
  id: string;
  customer: string;
  status: { status: Status; word: string };
  amount: number;
  revision: string;
}

const CUSTOMERS = ["Acme Robotics", "Bluebird Bakery", "Cobalt Labs", "Dune Freight", "Ember Health", "Fjord Studio"];
const STATUSES: Array<{ status: Status; word: string }> = [
  { status: "ok", word: "Paid" },
  { status: "warn", word: "Due soon" },
  { status: "danger", word: "Overdue" },
  { status: "neutral", word: "Draft" },
];

// 60 rows, so the table shows three pages of 25.
const INVOICES: Invoice[] = Array.from({ length: 60 }, (_, index) => ({
  id: `inv_${String(index + 1).padStart(4, "0")}`,
  customer: CUSTOMERS[index % CUSTOMERS.length]!,
  status: STATUSES[(index * 7) % STATUSES.length]!,
  amount: ((index * 3_917) % 250_000) + 1_200,
  revision: `rev_${String(40 + (index % 9)).padStart(4, "0")}`,
}));
INVOICES[3] = { ...INVOICES[3]!, customer: "Northwind Traders International Holdings, accounts payable department" };

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

const INVOICE_COLUMNS: TableColumn<Invoice>[] = [
  { id: "id", header: "Invoice", type: "text", kind: "mono", value: (row) => row.id, filterable: true },
  { id: "customer", header: "Customer", type: "text", value: (row) => row.customer, filterable: true },
  { id: "status", header: "Status", type: "enum", value: (row) => row.status.word, cell: (row) => <Tag status={row.status.status}>{row.status.word}</Tag> },
  { id: "amount", header: "Amount", type: "number", kind: "number", value: (row) => row.amount / 100, cell: (row) => money.format(row.amount / 100) },
  { id: "revision", header: "Revision", type: "int", kind: "mono", value: (row) => row.revision, sortable: false },
];

const INVOICE_EMPTY = {
  title: "Invoices are the records your billing workflow writes.",
  body: "Add one by hand, or run the workflow to create the first.",
  action: { label: "Add invoice", icon: PlusIcon, onClick: () => undefined },
  learnHref: "https://developers.cloudflare.com/d1/",
};

const invoiceActions = () => [
  { label: "Open", icon: ArrowSquareOutIcon, onSelect: () => undefined },
  { label: "Copy id", icon: CopyIcon, onSelect: () => undefined },
  { label: "Delete invoice", icon: TrashIcon, danger: true, edits: true, onSelect: () => undefined },
];

const TOOLBAR = [
  { label: "Add invoice", icon: PlusIcon, edits: true, onSelect: () => undefined },
  { label: "Export CSV", icon: DownloadSimpleIcon, onSelect: () => undefined },
];

const INBOX: ListRowItem[] = [
  { id: "prop_8f3a", title: "Add an invoices data table", secondary: "Coding agent", status: { status: "info", word: "New" }, meta: "5 min ago" },
  { id: "prop_2c1d", title: "Send a receipt after payment", secondary: "Coding agent", status: { status: "danger", word: "Risky" }, meta: "1 h ago" },
  { id: "apr_91b0", title: "Deploy revision 42 to production", secondary: "Alice", status: { status: "warn", word: "Needs setup" }, meta: "3 h ago" },
  { id: "prop_77ae", title: "Rename the billing workflow", secondary: "Coding agent", status: { status: "ok", word: "Accepted" }, meta: "2 d ago" },
];

const TAGGED: ListRowItem[] = [
  {
    id: "prop_5e10",
    title: "Remove the legacy refunds step",
    secondary: "Claude Code",
    meta: "2 min ago",
    tags: [
      { status: "danger", word: "Risky" },
      { status: "neutral", word: "3 changes" },
    ],
  },
  { id: "prop_5e11", title: "Add a due date to invoices", secondary: "Cursor", meta: "1 h ago", tags: [{ status: "neutral", word: "1 change" }] },
];

const LONG_ITEMS: ListRowItem[] = [
  {
    id: "long",
    title: "Change the invoice workflow so receipts go to the billing contact and the account owner, with a copy to finance",
    secondary: "Suggested by the coding agent from the billing brief, revision 42 of the invoice-to-email template",
    status: { status: "info", word: "Waiting for review by the owner" },
    meta: "12 min ago",
  },
];

const RUNNING: ProgressStep[] = [
  { id: "check", title: "Check the blueprint", state: "done", sentence: "Every step has what it needs.", elapsedMs: 2_000 },
  { id: "build", title: "Build your app", state: "done", sentence: "Studio bundled 3 workflows and 2 data tables.", elapsedMs: 14_000 },
  { id: "deploy", title: "Deploy to preview", state: "running", sentence: "Uploading the app to your Cloudflare account.", elapsedMs: 7_000 },
  { id: "try", title: "Send a test request", state: "waiting", sentence: "Studio calls your app once it is live." },
];

const FAILED: ProgressStep[] = [
  { id: "check", title: "Check the blueprint", state: "done", sentence: "Every step has what it needs.", elapsedMs: 2_000 },
  {
    id: "deploy",
    title: "Deploy to preview",
    state: "failed",
    sentence: "Cloudflare refused the upload.",
    why: "The API token can't edit Workers on this account.",
    fix: { label: "Update the API token", onClick: () => undefined },
    details: "TOKEN_PERMISSION_MISSING: workers_scripts:edit",
    elapsedMs: 9_000,
  },
  { id: "try", title: "Send a test request", state: "waiting", sentence: "Studio calls your app once it is live." },
];

const DONE: ProgressStep[] = [
  { id: "check", title: "Check the blueprint", state: "done", sentence: "Every step has what it needs.", elapsedMs: 2_000 },
  { id: "deploy", title: "Deploy to preview", state: "done", sentence: "Your app is on your Cloudflare account.", elapsedMs: 31_000 },
  { id: "try", title: "Send a test request", state: "done", sentence: "Your app answered in 84 ms.", elapsedMs: 1_000 },
];

const INBOX_EMPTY = {
  title: "Suggested changes from your coding agent wait here for your review.",
  body: "Connect a coding agent, then ask it for a change.",
  action: { label: "Connect an agent", icon: PlusIcon, onClick: () => undefined },
};

function ListDemo({
  items,
  density,
  loading,
  slowAfterMs,
  error,
}: {
  items: ListRowItem[];
  density: "compact" | "two-line";
  loading?: boolean;
  slowAfterMs?: number;
  error?: ErrorStateProps;
}) {
  const [selected, setSelected] = useState<string | null>(items[0]?.id ?? null);
  return (
    <List
      label="Suggested changes"
      items={items}
      density={density}
      selectedId={selected}
      onSelect={setSelected}
      loading={loading}
      slowAfterMs={slowAfterMs}
      error={error}
      empty={INBOX_EMPTY}
      className="w-full"
    />
  );
}

function TableDemo() {
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <>
      <Table
        label="Invoices"
        columns={INVOICE_COLUMNS}
        rows={INVOICES}
        rowId={(row) => row.id}
        rowLabel={(row) => `invoice ${row.id}`}
        onRowClick={(row) => setOpened(row.id)}
        rowActions={invoiceActions}
        toolbarActions={TOOLBAR}
        empty={INVOICE_EMPTY}
      />
      <p data-testid="gallery-table-opened" className="type-caption text-text-secondary">
        {opened ? `Opened ${opened}` : "Click a row, or focus one and press Enter."}
      </p>
    </>
  );
}

function ErrorDemo() {
  const [retrying, setRetrying] = useState(false);
  return (
    <ErrorState
      sentence="The runs didn't load because Studio lost its connection to the project."
      retrying={retrying}
      onRetry={() => {
        setRetrying(true);
        setTimeout(() => setRetrying(false), 1500);
      }}
    />
  );
}

function TabsDemo() {
  const [tab, setTab] = useState("records");
  return (
    <PageHeader
      title="invoices"
      description="A data table: the records your workflows read and write."
      actions={<Button icon={PlusIcon}>Add record</Button>}
      tabs={{
        label: "Table views",
        value: tab,
        onValueChange: setTab,
        items: [
          { value: "records", label: "Records", count: 60 },
          { value: "fields", label: "Fields", count: 5 },
          { value: "settings", label: "Settings" },
        ],
      }}
    />
  );
}

export function DisplayGallery() {
  return (
    <TooltipProvider>
      <Section id="tag" title="Status tag" note="A dot and a word; the colour matches the word and is never the only signal.">
        <State component="tag" state="ok" label="ok">
          <Tag status="ok">On</Tag>
        </State>
        <State component="tag" state="warn" label="warn, tinted fill">
          <Tag status="warn">Needs setup</Tag>
        </State>
        <State component="tag" state="danger" label="danger, tinted fill">
          <span className="flex gap-2">
            <Tag status="danger">Failing</Tag>
            <Tag status="danger">Risky</Tag>
          </span>
        </State>
        <State component="tag" state="info" label="info">
          <Tag status="info">Beta</Tag>
        </State>
        <State component="tag" state="neutral" label="neutral">
          <Tag status="neutral">Draft</Tag>
        </State>
        <State component="tag" state="long" label="Long word: one line, full text in a tooltip">
          <span className="flex w-32 min-w-0">
            <Tag status="warn">Waiting for the owner to approve</Tag>
          </span>
        </State>
      </Section>

      <Section id="count-badge" title="Count badge" note="Platinum, tabular numbers, capped at 99+.">
        <State component="count-badge" state="hidden" label="Zero: hidden">
          <span className="flex items-center gap-2 type-body">
            Inbox <CountBadge count={0} label="items to review" />
          </span>
        </State>
        <State component="count-badge" state="zero" label="Zero: shown when asked">
          <span className="flex items-center gap-2 type-body">
            Approvals <CountBadge count={0} showZero label="waiting" />
          </span>
        </State>
        <State component="count-badge" state="count" label="A count">
          <span className="flex items-center gap-2 type-body">
            Inbox <CountBadge count={7} label="items to review" />
          </span>
        </State>
        <State component="count-badge" state="capped" label="Over 99">
          <span className="flex items-center gap-2 type-body">
            Inbox <CountBadge count={120} label="items to review" />
          </span>
        </State>
      </Section>

      <Section id="card" title="Card" note="An e1 panel: the whole card opens it, plus one explicit action. Hover changes light only." surface="page">
        <State component="card" state="default" label="Whole-card click">
          <Card title="Preview" description="3 changes not live yet." meta={<Tag status="warn">Behind</Tag>} onOpen={() => undefined} className="w-full" />
        </State>
        <State component="card" state="action" label="With an action and a sunk well">
          <Card
            title="Invoice to email"
            description="Turns each paid invoice into a receipt email."
            onOpen={() => undefined}
            action={{ label: "Use template", icon: RocketLaunchIcon, onClick: () => undefined }}
            className="w-full"
          >
            <span className="type-caption text-text-secondary">Bricks: Data, Email, Webhooks</span>
          </Card>
        </State>
        <State component="card" state="disabled" label="Disabled, with the reason as text">
          <Card
            title="AI credits SaaS"
            description="Sign-in, workspaces, credits, plans and usage metering"
            onOpen={() => undefined}
            disabledReason="Viewers can't apply templates. Ask an owner, admin or builder."
            className="w-full"
          >
            <span className="type-caption text-text-secondary">Bricks: Sign-in, Workspaces, Credit wallet</span>
          </Card>
        </State>
        <State component="card" state="static" label="Summary only, no click">
          <Card title="Production" description="Live at revision 41." meta={<Tag status="ok">Up to date</Tag>} className="w-full" />
        </State>
        <State component="card" state="long-title" label="Long title: one line, full text in a tooltip">
          <Card
            title="Invoice to email with receipts for the billing contact and the account owner"
            description="Template"
            onOpen={() => undefined}
            className="w-full"
          />
        </State>
        <State component="card" state="loading" label="Loading">
          <Card title="Sandbox" loading className="w-full" />
        </State>
      </Section>

      <Section id="list-row" title="List row" note="36px compact or 56px two-line. Up and Down move and select; Enter opens." surface="page">
        <State component="list-row" state="compact" label="Compact, 36px">
          <ListDemo items={INBOX} density="compact" />
        </State>
        <State component="list-row" state="two-line" label="Two-line, 56px">
          <ListDemo items={INBOX} density="two-line" />
        </State>
        <State component="list-row" state="tags" label="Two-line, with tags (Risky, change count)">
          <ListDemo items={TAGGED} density="two-line" />
        </State>
        <State component="list-row" state="long" label="Long text: one line, full text in a tooltip">
          <ListDemo items={LONG_ITEMS} density="two-line" />
        </State>
        <State component="list-row" state="empty" label="Empty: the teaching empty state">
          <ListDemo items={[]} density="two-line" />
        </State>
        <State component="list-row" state="loading" label="Loading: skeleton rows at row height">
          <ListDemo items={[]} density="two-line" loading />
        </State>
        <State component="list-row" state="loading-slow" label="Loading for over 10s: a plain message">
          <ListDemo items={[]} density="compact" loading slowAfterMs={0} />
        </State>
        <State component="list-row" state="error" label="Error: a sentence and Retry">
          <ListDemo
            items={[]}
            density="compact"
            error={{ sentence: "The suggested changes didn't load because the project is offline.", onRetry: () => undefined }}
          />
        </State>
      </Section>

      <Section id="page-header" title="Page header" note="Inter Display title, a line for beginners, actions on the right, tabs under it." surface="page">
        <State component="page-header" state="default" label="Title, description and actions" wide>
          <PageHeader
            title="Workflows"
            description="A workflow runs steps when something happens, such as a webhook or a schedule."
            actions={
              <>
                <Button icon={TableIcon}>Import</Button>
                <Button variant="primary" icon={PlusIcon}>
                  New workflow
                </Button>
              </>
            }
          />
        </State>
        <State component="page-header" state="tabs" label="With tabs" wide>
          <TabsDemo />
        </State>
        <State component="page-header" state="title-only" label="Title only" wide>
          <PageHeader title="Settings" />
        </State>
      </Section>

      <Section id="table" title="Table" note="Sticky sortable header, filters where allowed, 25 rows per page, a row menu and a row click." surface="page">
        <State component="table" state="default" label="60 rows" wide>
          <TableDemo />
        </State>
        <State component="table" state="loading" label="Loading: skeleton rows at row height" wide>
          <Table
            label="Invoices"
            columns={INVOICE_COLUMNS}
            rows={[]}
            rowId={(row) => row.id}
            rowLabel={(row) => row.id}
            rowActions={invoiceActions}
            loading
            empty={INVOICE_EMPTY}
          />
        </State>
        <State component="table" state="loading-slow" label="Loading for over 10s: a plain message" wide>
          <Table
            label="Invoices"
            columns={INVOICE_COLUMNS}
            rows={[]}
            rowId={(row) => row.id}
            rowLabel={(row) => row.id}
            loading
            slowAfterMs={0}
            empty={INVOICE_EMPTY}
          />
        </State>
        <State component="table" state="empty" label="Empty: the teaching empty state" wide>
          <Table label="Invoices" columns={INVOICE_COLUMNS} rows={[]} rowId={(row) => row.id} rowLabel={(row) => row.id} empty={INVOICE_EMPTY} />
        </State>
        <State component="table" state="error" label="Error: a sentence and Retry" wide>
          <Table
            label="Invoices"
            columns={INVOICE_COLUMNS}
            rows={[]}
            rowId={(row) => row.id}
            rowLabel={(row) => row.id}
            empty={INVOICE_EMPTY}
            error={{ sentence: "The invoices didn't load because the project is offline.", onRetry: () => undefined, details: "PROJECT_OFFLINE" }}
          />
        </State>
        <State component="table" state="read-only" label="Read-only: a lock and the reason; editing actions disabled" wide>
          <Table
            label="Invoices"
            columns={INVOICE_COLUMNS}
            rows={INVOICES.slice(0, 4)}
            rowId={(row) => row.id}
            rowLabel={(row) => `invoice ${row.id}`}
            onRowClick={() => undefined}
            rowActions={invoiceActions}
            toolbarActions={TOOLBAR}
            empty={INVOICE_EMPTY}
            readOnlyReason="Production is read-only. Switch to preview to edit."
          />
        </State>
      </Section>

      <Section id="callout" title="Callout" note="Only when there is something to know or do. A tint of 8% at most, never a coloured border.">
        <State component="callout" state="info" label="info">
          <Callout variant="info" title="Nothing changes until you accept">
            The coding agent suggested 3 changes. Review them in the Inbox.
          </Callout>
        </State>
        <State component="callout" state="warn" label="warn, with an action">
          <Callout variant="warn" title="This workflow has no error handler" action={{ label: "Add a handler", icon: PlusIcon, onClick: () => undefined }}>
            A failed step stops the run and nobody hears about it.
          </Callout>
        </State>
        <State component="callout" state="danger" label="danger, with an action">
          <Callout variant="danger" title="Deploy is blocked" action={{ label: "Add a Stripe key", onClick: () => undefined }}>
            The payments brick needs a Stripe key in production.
          </Callout>
        </State>
        <State component="callout" state="success" label="success, title only">
          <Callout variant="success" title="Preview is up to date with your changes" />
        </State>
        <State component="callout" state="details" label="danger, a refusal with its code under Details">
          <Callout
            variant="danger"
            title="Accepting only the chosen changes would leave your app broken."
            details={"VALIDATION_FAILED\norphan_node at workflows.wf_billing.nodes.n_email"}
          >
            Send receipt isn't connected to the trigger.
          </Callout>
        </State>
      </Section>

      <Section id="conflict-card" title="Conflict card" note="A stale save that overlaps another change: both versions, then Keep mine or Use latest.">
        <State component="conflict-card" state="default" label="default">
          <ConflictCard {...CONFLICT} />
        </State>
        <State component="conflict-card" state="busy" label="busy, an action in flight">
          <ConflictCard {...CONFLICT} busy />
        </State>
        <State component="conflict-card" state="read-only" label="read-only, with the reason">
          <ConflictCard {...CONFLICT} disabledReason="Viewers can't change this project." />
        </State>
      </Section>

      <Section id="empty-state" title="Empty state" note="What this place is for, what to do, one primary action, and Learn how. No illustration.">
        <State component="empty-state" state="default" label="Default">
          <EmptyState
            title="The Inbox holds changes your coding agent suggests."
            body="Connect an agent, then ask it to change your backend."
            action={{ label: "Connect an agent", icon: PlusIcon, onClick: () => undefined }}
          />
        </State>
        <State component="empty-state" state="learn" label="With Learn how">
          <EmptyState
            title="Bricks add ready-made backend features."
            body="Turn one on to add its data tables and steps."
            action={{ label: "Browse bricks", onClick: () => undefined }}
            learnHref="https://developers.cloudflare.com/workers/"
          />
        </State>
        <State component="empty-state" state="disabled" label="Action disabled, with reason">
          <EmptyState
            title="Workflows run steps when something happens."
            body="Ask an owner or builder to create the first one."
            action={{ label: "New workflow", icon: PlusIcon, onClick: () => undefined, disabledReason: "Viewers can't create workflows." }}
          />
        </State>
      </Section>

      <Section id="skeleton" title="Skeleton" note="Matches the layout it stands in for. After 10s a plain message is added.">
        <State component="skeleton" state="shapes" label="Shapes: title, text, tag, control, row">
          <span className="flex w-full flex-col gap-3">
            <Skeleton shape="title" className="w-1/2" />
            <Skeleton className="w-3/4" />
            <Skeleton shape="tag" className="w-16" />
            <Skeleton shape="control" className="w-full" />
            <Skeleton shape="row" className="w-full" />
          </span>
        </State>
        <State component="skeleton" state="loading" label="Loading a list">
          <Loading label="Loading suggested changes" className="w-full">
            <Skeleton shape="row" className="w-full" />
            <Skeleton shape="row" className="w-full" />
          </Loading>
        </State>
        <State component="skeleton" state="slow" label="Loading for over 10s">
          <Loading label="Loading runs" slowAfterMs={0} className="w-full">
            <Skeleton shape="row" className="w-full" />
          </Loading>
        </State>
      </Section>

      <Section id="progress-steps" title="Progress steps" note="Waiting, running, done or failed, one sentence each, elapsed time in tabular numbers.">
        <State component="progress-steps" state="running" label="Running">
          <ProgressSteps label="Deploy to preview" steps={RUNNING} className="w-full" />
        </State>
        <State component="progress-steps" state="failed" label="Failed: what, why and a fix">
          <ProgressSteps label="Deploy to preview" steps={FAILED} className="w-full" />
        </State>
        <State component="progress-steps" state="done" label="Done: the URL and a sample request">
          <ProgressSteps
            label="Try your app"
            steps={DONE}
            result={{
              url: "https://invoice-app.example.workers.dev",
              sampleRequest: "curl -X POST https://invoice-app.example.workers.dev/invoices -d '{\"amount\":1200}'",
            }}
            className="w-full"
          />
        </State>
      </Section>

      <Section id="error-state" title="Error state" note="A sentence and Retry; a code only under Details. Never apologises.">
        <State component="error-state" state="default" label="Default">
          <ErrorDemo />
        </State>
        <State component="error-state" state="details" label="With details">
          <ErrorState
            sentence="The deploy plan didn't load because the token expired."
            onRetry={() => undefined}
            details="TOKEN_EXPIRED: cf token rejected (401)"
          />
        </State>
        <State component="error-state" state="retrying" label="Retrying">
          <ErrorState sentence="The logs didn't load because the request timed out." onRetry={() => undefined} retrying />
        </State>
      </Section>

      <Section id="bound-plan" title="Bound plan" note="Read-only: what the plan creates, changes and removes, and its SQL. Nothing recorded says so.">
        <State component="bound-plan" state="full" label="A deploy with a destructive migration" wide>
          <BoundPlan
            label="Sample bound plan"
            facts={[
              { label: "Environment", value: "Production" },
              { label: "Revision", value: "Revision 42" },
            ]}
            creates={[{ kind: "Data table", name: "invoices" }]}
            changes={[
              { kind: "Workflow", name: "wf-billing" },
              { kind: "Public file", name: "index.html", detail: "2.1 KB" },
            ]}
            removes={[]}
            sql={[
              { name: "0003_drop_legacy.sql", sql: "DROP TABLE legacy;", meta: "18 B", destructive: true },
              { name: "0004_add_due.sql", sql: null, meta: "51 B · sha256 3f2a9c41d0e2", destructive: false },
            ]}
            className="w-full"
          />
        </State>
        <State component="bound-plan" state="not-recorded" label="Nothing recorded" wide>
          <BoundPlan label="Sample plan with nothing recorded" creates={null} changes={null} removes={null} sql={null} className="w-full" />
        </State>
      </Section>

      <Section id="fix-it" title="Fix-it" note="A sentence and Fix: Studio jumps to the field and highlights it for 2s.">
        <State component="fix-it" state="default" label="Jump to the field" wide>
          <span className="flex w-full flex-col gap-4">
            <FixIt sentence="The Send email step has no recipient." targetId="gallery-fix-recipient" />
            <Field label="Recipient" helper="An email address, or data from an earlier step." id="gallery-fix-recipient" className="w-sidebar-width">
              <Input placeholder="billing@example.com" />
            </Field>
          </span>
        </State>
      </Section>
    </TooltipProvider>
  );
}
