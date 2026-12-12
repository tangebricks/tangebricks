import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  CheckIcon,
  CopyIcon,
  CubeIcon,
  FlowArrowIcon,
  GearSixIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  RocketLaunchIcon,
  TableIcon,
  TrashIcon,
  TrayIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ActionBar } from "../../ui/action-bar.tsx";
import { Button } from "../../ui/button.tsx";
import { CommandPalette } from "../../ui/command-palette.tsx";
import type { PaletteGroup, PaletteItem } from "../../ui/command-palette.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import { DiffList } from "../../ui/diff-row.tsx";
import type { DiffChange } from "../../ui/diff-row.tsx";
import { Field } from "../../ui/field.tsx";
import { NOTIFICATION_ASK } from "../../copy/notifications.ts";
import { ProposalPreviewStrip } from "../../shell/proposal-preview-strip.tsx";
import { InboxPopups } from "../../ui/inbox-popup.tsx";
import type { InboxArrival } from "../../ui/inbox-popup.tsx";
import { Input } from "../../ui/input.tsx";
import { Inspector, InspectorLayout } from "../../ui/inspector.tsx";
import type { InspectorHandle } from "../../ui/inspector.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import type { SheetConfirm } from "../../ui/sheet.tsx";
import { Tag } from "../../ui/tag.tsx";
import { Toaster, toast } from "../../ui/toast.tsx";
import { TooltipProvider } from "../../ui/tooltip.tsx";

// The overlays of story 7.6 (component-specs 11, 12, 13, 16, 19): the inspector, sheet, dialog, toast, Inbox pop-up,
// command palette and diff row, each with a trigger per state. Every cell carries `data-testid="gallery-overlays-
// <component>-<state>"`, which e2e/overlays.spec.ts checks against its list of states. Everything here is sample data
// held in this file's state: no store, router or API.

function ActionBarDisabledDemo() {
  const statusId = useId();
  const reason = "Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.";
  return (
    <ActionBar label="Review this suggested change (gallery, disabled)" status={reason} statusId={statusId} className="static">
      <Button icon={XIcon} disabled disabledReason={reason} reasonPlacement="tooltip" aria-describedby={statusId}>
        Reject
      </Button>
      <Button variant="primary" icon={CheckIcon} disabled disabledReason={reason} reasonPlacement="tooltip" aria-describedby={statusId}>
        Accept all 3 changes as revision 14
      </Button>
    </ActionBar>
  );
}

function State({ component, state, label, wide, children }: { component: string; state: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div
      data-testid={`gallery-overlays-${component}-${state}`}
      data-gallery-overlay-cell
      className={wide ? "col-span-3 flex min-w-0 flex-col gap-2" : "flex min-w-0 flex-col items-start gap-2"}
    >
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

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
    <section aria-labelledby={`gallery-overlays-${id}-heading`} data-testid={`gallery-overlays-${id}`} className="mt-10">
      <h2 id={`gallery-overlays-${id}-heading`} className="type-h2">
        {title}
      </h2>
      <p className="mt-1 type-caption text-text-secondary">{note}</p>
      <div className={surface === "panel" ? "mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1" : "mt-4 grid grid-cols-3 gap-6"}>{children}</div>
    </section>
  );
}

// Inspector: a list of steps beside the inspector. Editing a field counts as an unsaved edit until Save.

interface StepSample {
  id: string;
  name: string;
  kind: string;
  status: { status: "ok" | "warn" | "danger"; word: string };
  settings: { label: string; value: string }[];
}

const STEPS: StepSample[] = [
  {
    id: "webhook",
    name: "Webhook received",
    kind: "Trigger",
    status: { status: "ok", word: "Last run ok" },
    settings: [
      { label: "Path", value: "/invoices" },
      { label: "Method", value: "POST" },
    ],
  },
  {
    id: "parse",
    name: "Parse the invoice",
    kind: "Step",
    status: { status: "ok", word: "Last run ok" },
    settings: [
      { label: "Model", value: "Workers AI" },
      { label: "Output table", value: "invoices" },
    ],
  },
  {
    id: "receipt",
    name: "Send the receipt",
    kind: "Step",
    status: { status: "warn", word: "Needs setup" },
    settings: [
      { label: "Recipient", value: "" },
      { label: "Subject", value: "Your receipt" },
    ],
  },
];

function InspectorStage() {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saved, setSaved] = useState<Record<string, string[]>>(() => Object.fromEntries(STEPS.map((s) => [s.id, s.settings.map((f) => f.value)])));
  const [draft, setDraft] = useState<string[]>([]);
  const [tab, setTab] = useState("settings");
  const [saving, setSaving] = useState(false);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const returnRef = useRef<HTMLElement | null>(null);

  const step = STEPS.find((s) => s.id === selectedId) ?? null;
  const values = step ? saved[step.id]! : [];
  const unsaved = draft.filter((value, index) => value !== values[index]).length;
  const recipientMissing = step?.id === "receipt" && (draft[0] ?? "").trim() === "";

  const inspectorHandle = useRef<InspectorHandle>(null);

  const show = (id: string) => {
    setSelectedId(id);
    setDraft([...saved[id]!]);
    setTab("settings");
    returnRef.current = itemRefs.current[id] ?? null;
  };
  // Choosing another step with unsaved edits asks "Discard changes?" first, through the inspector.
  const select = (id: string) => {
    if (id === selectedId) return;
    if (inspectorHandle.current) inspectorHandle.current.requestLeave(() => show(id));
    else show(id);
  };

  return (
    <div data-testid="gallery-inspector-stage" className="h-stage-height min-w-0 overflow-hidden rounded-md elev-sunk p-2">
      <InspectorLayout
        storageKey="gallery"
        className="h-full"
        inspector={
          step ? (
            <Inspector
              key={step.id}
              handleRef={inspectorHandle}
              type={step.kind}
              name={step.name}
              status={step.status}
              actions={[
                { label: "Duplicate step", icon: CopyIcon, onSelect: () => toast(`Duplicated ${step.name}`) },
                { label: "Open run history", icon: ArrowSquareOutIcon, onSelect: () => undefined },
                { separator: true, key: "danger" },
                {
                  label: "Delete step",
                  icon: TrashIcon,
                  danger: true,
                  onSelect: () => toast(`Deleted ${step.name}`, { undo: () => toast(`Restored ${step.name}`) }),
                },
              ]}
              tabs={{
                items: [
                  { value: "settings", label: "Settings" },
                  { value: "test", label: "Test" },
                ],
                value: tab,
                onValueChange: setTab,
              }}
              unsavedCount={unsaved}
              saving={saving}
              saveDisabledReason={recipientMissing ? "Add a recipient to save" : undefined}
              onSave={() => {
                setSaving(true);
                setTimeout(() => {
                  setSaved((all) => ({ ...all, [step.id]: [...draft] }));
                  setSaving(false);
                  toast(`Saved ${step.name}`);
                }, 400);
              }}
              onDiscard={() => setDraft([...values])}
              onClose={() => setSelectedId(null)}
              returnFocusRef={returnRef}
            >
              {tab === "settings" ? (
                <div className="flex flex-col gap-4">
                  {step.settings.map((setting, index) => (
                    <Field
                      key={setting.label}
                      label={setting.label}
                      error={step.id === "receipt" && index === 0 && recipientMissing ? "Add the address the receipt goes to." : null}
                    >
                      <Input
                        value={draft[index] ?? ""}
                        onChange={(event) => setDraft((d) => d.map((v, i) => (i === index ? event.target.value : v)))}
                        mono={setting.label === "Path"}
                      />
                    </Field>
                  ))}
                </div>
              ) : (
                <p className="type-body text-text-secondary">Run this step with the sample webhook body to see its output here.</p>
              )}
            </Inspector>
          ) : null
        }
      >
        <ul aria-label="Steps" className="flex flex-col gap-1 p-2">
          {STEPS.map((s) => (
            <li key={s.id}>
              <Button
                ref={(el) => {
                  itemRefs.current[s.id] = el;
                }}
                variant="ghost"
                icon={FlowArrowIcon}
                aria-pressed={s.id === selectedId}
                onClick={() => select(s.id)}
              >
                {s.name}
              </Button>
            </li>
          ))}
        </ul>
      </InspectorLayout>
    </div>
  );
}

// Sheet: a deploy plan in sections; removing a brick asks inline (no dialog on a sheet).

function SheetSample() {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<SheetConfirm | null>(null);
  const [removed, setRemoved] = useState(false);
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirm(null);
      }}
      trigger={<Button icon={RocketLaunchIcon}>Review the deploy plan</Button>}
      title="Deploy to production"
      description="Production moves from rev_0040 to rev_0042."
      confirm={confirm}
      footer={
        <>
          <Button
            variant="ghost"
            icon={TrashIcon}
            className="mr-auto"
            disabled={removed}
            disabledReason="The brick is already removed from this plan."
            onClick={() =>
              setConfirm({
                title: "Remove the refunds brick from this deploy?",
                consequence: "Its 3 changes stay in preview and go out with a later deploy.",
                confirmLabel: "Remove brick",
                tone: "danger",
                objectName: "refunds",
                onConfirm: () => {
                  setRemoved(true);
                  setConfirm(null);
                },
                onCancel: () => setConfirm(null),
              })
            }
          >
            Remove a brick
          </Button>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => setOpen(false)}>
            Deploy rev_0042
          </Button>
        </>
      }
    >
      <SheetSection title="Summary">
        <div className="flex gap-6 rounded elev-sunk px-3 py-2 type-mono text-text-secondary tabular-nums">
          <span>3 create</span>
          <span>{removed ? "1 change" : "4 change"}</span>
          <span>0 remove</span>
        </div>
      </SheetSection>
      <SheetSection title="Checks">
        <ul className="flex flex-col gap-2">
          <li className="flex items-center justify-between gap-3 type-body text-text-primary">
            Secrets are set <Tag status="ok">Passed</Tag>
          </li>
          <li className="flex items-center justify-between gap-3 type-body text-text-primary">
            Schema migration is reversible <Tag status="ok">Passed</Tag>
          </li>
        </ul>
      </SheetSection>
      <SheetSection title="Bricks">
        <ul className="flex flex-col gap-2 type-body text-text-primary">
          <li className="flex items-center gap-2">
            <CubeIcon size={16} aria-hidden="true" /> invoices
          </li>
          {removed ? null : (
            <li className="flex items-center gap-2">
              <CubeIcon size={16} aria-hidden="true" /> refunds
            </li>
          )}
        </ul>
      </SheetSection>
    </Sheet>
  );
}

// Command palette data.

function paletteData(choose: (label: string) => void): { recent: PaletteItem[]; groups: PaletteGroup[] } {
  const item = (id: string, label: string, icon: PaletteItem["icon"], extra: Partial<PaletteItem> = {}): PaletteItem => ({
    id,
    label,
    icon,
    onSelect: () => choose(label),
    ...extra,
  });
  return {
    recent: [item("recent-invoices", "invoices", TableIcon, { hint: "Data table" }), item("recent-overview", "Overview", GearSixIcon, { hint: "Page" })],
    groups: [
      {
        heading: "Pages",
        items: [
          item("page-overview", "Overview", GearSixIcon, { shortcut: "G then O" }),
          item("page-inbox", "Inbox", TrayIcon, { shortcut: "G then I" }),
          item("page-deploys", "Deploys", RocketLaunchIcon, { shortcut: "G then D" }),
        ],
      },
      {
        heading: "Tables",
        items: [item("table-invoices", "invoices", TableIcon, { hint: "1,284 records" }), item("table-refunds", "refunds", TableIcon, { hint: "12 records" })],
      },
      {
        heading: "Actions",
        items: [
          item("action-new-workflow", "New workflow", PlusIcon, { shortcut: "N" }),
          item("action-search-logs", "Search logs", MagnifyingGlassIcon, { keywords: ["errors", "runs"] }),
        ],
      },
    ],
  };
}

const DIFF_CHANGES: DiffChange[] = [
  { id: "c1", kind: "added", object: { type: "Data table", name: "invoices" }, type: "Column", name: "due_date", after: "date, required" },
  { id: "c2", kind: "changed", object: { type: "Data table", name: "invoices" }, type: "Column", name: "amount", before: "integer", after: "decimal(12, 2)" },
  {
    id: "c3",
    kind: "changed",
    object: { type: "Data table", name: "invoices" },
    type: "Setting",
    name: "schema",
    before: '{\n  "amount": "integer",\n  "currency": "USD"\n}',
    after: '{\n  "amount": "decimal(12, 2)",\n  "currency": "USD",\n  "due_date": "date"\n}',
  },
  { id: "c4", kind: "removed", object: { type: "Workflow", name: "send-receipt" }, type: "Step", name: "Wait 5 minutes", before: "delay: 300s" },
  {
    id: "c5",
    kind: "added",
    object: { type: "Workflow", name: "send-receipt" },
    type: "Step",
    name: "Look up the customer",
    after: "SELECT email, name\nFROM customers\nWHERE id = :customer_id",
  },
];

const ARRIVAL_SAMPLES = [
  "Suggested a new data table: refunds",
  "Changed the retry policy of send-receipt",
  "Asked to approve a production deploy",
  "Added a step to parse-invoice",
  "Suggested an index on invoices.due_date",
];

export function OverlaysGallery() {
  const [arrivals, setArrivals] = useState<InboxArrival[]>([]);
  const arrivalCount = useRef(0);
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [belowPreview, setBelowPreview] = useState(false);
  const [previewStrip, setPreviewStrip] = useState<HTMLElement | null>(null);
  const [askAnswer, setAskAnswer] = useState<string | null>(null);
  const [paletteChoice, setPaletteChoice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>(["c1"]);
  const [lastDialog, setLastDialog] = useState<string | null>(null);
  const palette = paletteData(setPaletteChoice);

  const arrive = (count: number) => {
    const next: InboxArrival[] = [];
    for (let i = 0; i < count; i++) {
      const n = arrivalCount.current++;
      next.push({ id: `arrival-${n}`, agent: "Coding agent", title: ARRIVAL_SAMPLES[n % ARRIVAL_SAMPLES.length]! });
    }
    setArrivals((list) => [...list, ...next]);
  };
  const remove = (id: string) => setArrivals((list) => list.filter((a) => a.id !== id));

  return (
    <TooltipProvider>
      <Section
        id="inspector"
        title="Inspector"
        note="Select a step. Resize from its left edge (320-560px, remembered); Esc or close returns to the step."
        surface="page"
      >
        <State
          component="inspector"
          state="default"
          label="Beside the content, with unsaved edits, a blocked save, and Discard changes? before closing or switching steps"
          wide
        >
          <InspectorStage />
        </State>
      </Section>

      <Section id="sheet" title="Sheet" note="Full height from the right, 560-720px, on a dimmed and blurred page. Confirms inside it are inline steps.">
        <State component="sheet" state="default" label="Deploy plan, with an inline confirm">
          <SheetSample />
        </State>
      </Section>

      <Section id="dialog" title="Dialog" note="Centred, at most 480px, for short confirms. Destructive ones name the object; data loss asks for its name.">
        <State component="dialog" state="confirm" label="Confirm">
          <ConfirmDialog
            trigger={<Button>Turn off live sync</Button>}
            title="Turn off live sync?"
            consequence="Edits in your editor stop reaching Studio until you turn it on again."
            confirmLabel="Turn off"
            onConfirm={() => setLastDialog("Live sync turned off")}
          />
        </State>
        <State component="dialog" state="destructive" label="Destructive">
          <ConfirmDialog
            trigger={
              <Button variant="ghost" icon={TrashIcon}>
                Delete step
              </Button>
            }
            title="Delete the step Send the receipt?"
            consequence="The workflow stops sending receipts. You can undo this from History."
            confirmLabel="Delete step"
            tone="danger"
            objectName="Send the receipt"
            onConfirm={() => setLastDialog("Step deleted")}
          />
        </State>
        <State component="dialog" state="data-loss" label="Data loss: type the name">
          <ConfirmDialog
            trigger={
              <Button variant="ghost" icon={TrashIcon}>
                Delete table
              </Button>
            }
            title="Delete the invoices table?"
            consequence="Its 1,284 records are deleted. This can't be undone."
            confirmLabel="Delete table"
            tone="danger"
            objectName="invoices"
            typeToConfirm
            onConfirm={() => setLastDialog("Table deleted")}
          />
          <p role="status" className="type-caption text-text-secondary">
            {lastDialog ?? "No confirm run yet."}
          </p>
        </State>
      </Section>

      <Section id="toast" title="Toast" note="Bottom right, for your own actions. 5s, paused while the pointer is over it.">
        <State component="toast" state="undo" label="Reversible, with Undo">
          <Button onClick={() => toast("Step deleted", { undo: () => toast("Step restored") })}>Delete a step</Button>
        </State>
        <State component="toast" state="action" label="With its own control (Undo, then a link once superseded)">
          <Button
            onClick={() =>
              toast("Added AI credits SaaS", {
                description: "Your app now has its bricks, data tables and workflows.",
                action: (dismiss) => (
                  <Button variant="secondary" size="dense" icon={ArrowCounterClockwiseIcon} onClick={dismiss}>
                    Undo
                  </Button>
                ),
              })
            }
          >
            Add a template
          </Button>
        </State>
        <State component="toast" state="plain" label="Result">
          <Button onClick={() => toast("Saved Parse the invoice", { description: "Preview has 1 change not live yet." })}>Save a step</Button>
        </State>
        <State component="toast" state="error" label="Failed">
          <Button onClick={() => toast("Couldn't rename the table", { description: "A table called refunds already exists.", tone: "error" })}>
            Rename a table
          </Button>
        </State>
      </Section>

      <Section id="inbox" title="Inbox pop-up" note="Top right, for agent activity. Stays until Review or Dismiss; at most 3, newest on top.">
        <State component="inbox" state="one" label="One arrival">
          <Button icon={TrayIcon} onClick={() => arrive(1)}>
            Simulate an agent change
          </Button>
        </State>
        <State component="inbox" state="queued" label="Four arrivals: three shown, one queued">
          <Button onClick={() => arrive(4)}>Simulate 4 agent changes</Button>
        </State>
        <State component="inbox" state="ask" label="The first arrival asks to turn on browser notifications">
          <Button
            onClick={() => {
              setAsking(true);
              arrive(1);
            }}
          >
            Simulate the first agent change
          </Button>
          <p role="status" className="type-caption text-text-secondary">
            {askAnswer ?? "Not answered yet."}
          </p>
        </State>
        <State component="inbox" state="below-preview" label="Under the top bar, and under the preview strip while one shows">
          <Button aria-pressed={belowPreview} onClick={() => setBelowPreview((on) => !on)}>
            {belowPreview ? "Place under the top bar" : "Place under the preview strip"}
          </Button>
        </State>
        <State component="inbox" state="reviewed" label="Last reviewed">
          <p role="status" className="type-caption text-text-secondary">
            {reviewed ?? "Nothing reviewed yet."}
          </p>
        </State>
      </Section>

      <Section id="palette" title="Command palette" note="Ctrl+K from anywhere. Recent items when empty; grouped results with shortcuts on the right.">
        <State component="palette" state="default" label="Recent and grouped results">
          <PaletteTrigger recent={palette.recent} groups={palette.groups} />
          <p role="status" className="type-caption text-text-secondary">
            {paletteChoice ? `Opened ${paletteChoice}` : "Nothing opened yet."}
          </p>
        </State>
      </Section>

      <Section
        id="diff"
        title="Diff row"
        note="Marker as text (+ ~ −), grouped by object with a count. Long values expand into a code block in diff mode."
        surface="page"
      >
        <State component="diff" state="selectable" label="Selectable, with select-all" wide>
          <DiffList label="Changes in this suggestion" changes={DIFF_CHANGES} selectable selected={selected} onSelectedChange={setSelected} />
        </State>
        <State component="diff" state="read-only" label="Read-only (History)" wide>
          <DiffList label="Changes in rev_0042" changes={DIFF_CHANGES.slice(3)} />
        </State>
        <State component="diff" state="disabled" label="Selectable, disabled with the reason said once (a viewer)" wide>
          <DiffList
            label="Changes a viewer reads"
            changes={DIFF_CHANGES.slice(0, 3)}
            selectable
            selected={DIFF_CHANGES.slice(0, 3).map((c) => c.id)}
            disabledReason="Viewers can't accept or reject suggested changes. Ask an owner, admin or builder."
          />
        </State>
      </Section>

      <Section
        id="action-bar"
        title="Floating action bar"
        note="e3, pinned 20px above the bottom of the scrolling page. A status line, then the actions; the main one names the revision it creates."
        surface="page"
      >
        <State component="action-bar" state="default" label="Some changes chosen" wide>
          <ActionBar label="Review this suggested change (gallery)" status="2 of 3 changes chosen" className="static">
            <Button icon={XIcon}>Reject</Button>
            <Button icon={CheckIcon}>Accept all 3</Button>
            <Button variant="primary" icon={CheckIcon}>
              Accept 2 changes as revision 14
            </Button>
          </ActionBar>
        </State>
        <State component="action-bar" state="disabled" label="Disabled, the status line gives the reason" wide>
          <ActionBarDisabledDemo />
        </State>
      </Section>

      <InboxPopups
        items={arrivals}
        onReview={(id) => {
          setReviewed(arrivals.find((a) => a.id === id)?.title ?? null);
          remove(id);
        }}
        onDismiss={remove}
        under={belowPreview ? previewStrip : null}
        ask={
          asking && arrivals.length > 0
            ? {
                text: NOTIFICATION_ASK.text,
                allowLabel: NOTIFICATION_ASK.allow,
                declineLabel: NOTIFICATION_ASK.decline,
                onAllow: () => {
                  setAsking(false);
                  setAskAnswer("Turned on (the gallery asks no browser).");
                },
                onDecline: () => {
                  setAsking(false);
                  setAskAnswer("Not now.");
                },
              }
            : null
        }
      />
      {/* Story 8.13: the real preview strip, where the shell shows it (under the 52px top bar), for the stack to sit under. */}
      {belowPreview ? (
        <div className="fixed inset-x-0 top-topbar-height z-30 bg-surface-0">
          <ProposalPreviewStrip ref={setPreviewStrip} onBack={() => setBelowPreview(false)} onExit={() => setBelowPreview(false)} />
        </div>
      ) : null}
      <Toaster />
    </TooltipProvider>
  );
}

function PaletteTrigger({ recent, groups }: { recent: PaletteItem[]; groups: PaletteGroup[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={MagnifyingGlassIcon} kbd="Ctrl+K" onClick={() => setOpen(true)}>
        Search
      </Button>
      <CommandPalette open={open} onOpenChange={setOpen} recent={recent} groups={groups} />
    </>
  );
}
