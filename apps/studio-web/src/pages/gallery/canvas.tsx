import {
  CoinsIcon,
  FlagIcon,
  FlowArrowIcon,
  FunnelIcon,
  GitForkIcon,
  HandTapIcon,
  HourglassIcon,
  LightningIcon,
  PaperPlaneTiltIcon,
  ShuffleIcon,
  WebhooksLogoIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { CanvasBar, CanvasBarDivider, CanvasBarFact, CanvasReadOnly, CanvasSaveStatus, CanvasSwitcher } from "../../ui/canvas/canvas-bar.tsx";
import type { CanvasSaveState } from "../../ui/canvas/canvas-bar.tsx";
import { ZoomCluster } from "../../ui/canvas/canvas-dock.tsx";
import { ConnectDialog } from "../../ui/canvas/connect-dialog.tsx";
import { Button } from "../../ui/button.tsx";
import { StepCard } from "../../ui/canvas/step-card.tsx";
import type { StepCardProps } from "../../ui/canvas/step-card.tsx";
import { StepPicker } from "../../ui/canvas/step-picker.tsx";
import type { StepPickerGroup } from "../../ui/canvas/step-picker.tsx";

// Story 9.1: the canvas components of src/ui/canvas (component-specs 17; DESIGN.md Step card, canvas toolbars), each in
// every state. Every cell carries `data-testid="gallery-canvas-<component>-<state>"` and `data-canvas-gallery-cell`, which
// e2e/gallery.spec.ts checks against its list.

function State({ component, state, label, children }: { component: string; state: string; label: string; children: ReactNode }) {
  return (
    <div data-testid={`gallery-canvas-${component}-${state}`} data-canvas-gallery-cell className="flex min-w-0 flex-col items-start gap-3 pb-10">
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

const BASE: Omit<StepCardProps, "stepId"> = {
  kind: "Logic",
  icon: GitForkIcon,
  name: "If balance is low",
  summary: "condition: balance < 50",
  inputs: ["in"],
  outputs: [{ id: "out" }],
};

const BRANCH = {
  outputs: [
    { id: "true", label: "yes" },
    { id: "false", label: "no" },
  ],
};

/** A step that renames in place, as the canvas does (one change per rename). */
function RenameDemo() {
  const [name, setName] = useState("Pick the invoice title");
  return <StepCard stepId="gallery-rename" {...BASE} kind="Data" icon={ShuffleIcon} name={name} summary="path: title" onRename={setName} />;
}

/** Story 9.6: a step with its '+' always shown (the last step), opening the step picker. */
const PICKER_GROUPS: StepPickerGroup[] = [
  {
    id: "logic",
    heading: "Logic",
    rows: [
      { id: "wait", name: "Wait", line: "Pause before the next step.", icon: HourglassIcon },
      { id: "filter", name: "Filter", line: "Keep only items that match.", icon: FunnelIcon },
    ],
  },
  {
    id: "bricks",
    heading: "Your bricks",
    rows: [
      { id: "add-credits", name: "Add credits", line: "Top up a user's wallet.", icon: CoinsIcon },
      {
        id: "check-flag",
        name: "Check a feature flag",
        line: "Branch on a flag's value.",
        icon: FlagIcon,
        off: {
          mark: "Turn on first",
          reason: "Feature flags is off. Turn it on to use this step; it adds the brick's steps, tables and routes.",
          action: <span className="text-text-primary">Pick it to see what turning on Feature flags adds, then turn it on and add the step at once.</span>,
        },
      },
    ],
  },
];

function PickerDemo() {
  const [open, setOpen] = useState<{ port: string; anchor: HTMLButtonElement } | null>(null);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState("wait");
  const q = search.trim().toLowerCase();
  const groups = PICKER_GROUPS.map((g) => ({ ...g, rows: g.rows.filter((r) => !q || r.name.toLowerCase().includes(q)) }));
  return (
    <div className="pb-12">
      <StepCard
        stepId="gallery-add-step"
        {...BASE}
        {...BRANCH}
        addStep={{
          always: true,
          openPort: open?.port ?? null,
          label: (output) => `Add a step after ${BASE.name}: ${output.label ?? ""}`,
          onOpen: (port, anchor) => setOpen({ port, anchor }),
        }}
      />
      <StepPicker
        open={open !== null}
        onOpenChange={(next) => {
          if (!next) setOpen(null);
        }}
        anchor={open?.anchor ?? null}
        label="Add a step after If balance is low"
        search={search}
        onSearchChange={setSearch}
        searchLabel="Steps"
        searchPlaceholder="Search steps"
        groups={groups}
        empty="No step matches. Try another word."
        active={active}
        onActiveChange={setActive}
        onPick={() => setOpen(null)}
        hints={{ move: "move", add: "add", close: "close" }}
        testId="gallery-step-picker"
      />
    </div>
  );
}

function SwitcherDemo({ state, readOnly }: { state: CanvasSaveState; readOnly?: boolean }) {
  const [current, setCurrent] = useState("wf-alert");
  return (
    <CanvasBar label="Workflow" className="w-full">
      <CanvasSwitcher
        heading="Workflows"
        prefix="Workflow: "
        icon={FlowArrowIcon}
        items={[
          { id: "wf-alert", name: "Low balance alert" },
          { id: "wf-billing", name: "Invoice billing flow" },
        ]}
        current={current}
        onSelect={setCurrent}
      />
      <CanvasBarFact icon={LightningIcon}>Event trigger</CanvasBarFact>
      <span className="flex-1" />
      {readOnly ? (
        <>
          <CanvasReadOnly reason="Viewers can't change this project. Ask an owner, admin or builder." />
          <CanvasBarDivider />
        </>
      ) : null}
      <span className="pr-1.5">
        <CanvasSaveStatus state={state} />
      </span>
    </CanvasBar>
  );
}

/** Story 9.10: the zoom cluster, zooming a sample level in steps of 25%. */
function ZoomDemo({ start }: { start: number }) {
  const [zoom, setZoom] = useState(start);
  return (
    <ZoomCluster
      zoom={zoom}
      onZoomIn={() => setZoom((z) => Math.min(2, z + 0.25))}
      onZoomOut={() => setZoom((z) => Math.max(0.25, z - 0.25))}
      onFit={() => setZoom(1)}
      zoomInDisabledReason={zoom >= 2 ? "This is the closest zoom." : null}
      zoomOutDisabledReason={zoom <= 0.25 ? "This is the farthest zoom." : null}
    />
  );
}

/** Story 9.10: 'Connect to…' for an If: its two outputs, the steps they can feed (one can't, with the reason), its wires. */
function ConnectDemo() {
  const [open, setOpen] = useState(false);
  const [output, setOutput] = useState("true");
  const [wires, setWires] = useState([{ edgeId: "gallery-wire", to: "Send message" }]);
  return (
    <>
      <Button data-testid="gallery-connect-open" onClick={() => setOpen(true)}>
        Connect If balance is low to…
      </Button>
      <ConnectDialog
        open={open}
        onOpenChange={setOpen}
        stepName="If balance is low"
        outputs={[
          { id: "true", label: "yes" },
          { id: "false", label: "no" },
        ]}
        output={output}
        onOutputChange={setOutput}
        targets={[
          { stepId: "gallery-send", port: "in", name: "Send message", reason: "Send message's input is already connected." },
          { stepId: "gallery-wait", port: "in", name: "Wait a day" },
          { stepId: "gallery-credits", port: "in", name: "Add credits" },
        ]}
        wires={output === "true" ? wires : []}
        onConnect={() => setOpen(false)}
        onRemoveWire={(edgeId) => setWires((list) => list.filter((w) => w.edgeId !== edgeId))}
      />
    </>
  );
}

export function CanvasGallery() {
  return (
    <section aria-labelledby="gallery-canvas-heading" data-testid="gallery-canvas" className="mt-10">
      <h2 id="gallery-canvas-heading" className="type-h2">
        Canvas
      </h2>
      <p className="mt-1 type-caption text-text-secondary">
        The step card, the floating bar, the zoom cluster and Connect to…. The selected step is the one brand moment: lit, over a pool of light.
      </p>

      <div className="mt-4 grid grid-cols-3 gap-x-6 gap-y-4 rounded-md p-8 elev-1">
        <State component="step-card" state="default" label="Default">
          <StepCard stepId="gallery-default" {...BASE} />
        </State>
        <State component="step-card" state="selected" label="Selected (lit)">
          <StepCard stepId="gallery-selected" {...BASE} {...BRANCH} selected />
        </State>
        <State component="step-card" state="trigger" label="Trigger, no input">
          <StepCard stepId="gallery-trigger" kind="Trigger" icon={WebhooksLogoIcon} name="Invoice paid" inputs={[]} outputs={[{ id: "out" }]} />
        </State>
        <State component="step-card" state="branches" label="Branch outputs">
          <StepCard stepId="gallery-branches" {...BASE} {...BRANCH} />
        </State>
        <State component="step-card" state="succeeded" label="Last run ok">
          <StepCard stepId="gallery-succeeded" {...BASE} run={{ status: "succeeded" }} />
        </State>
        <State component="step-card" state="running" label="Running">
          <StepCard stepId="gallery-running" {...BASE} run={{ status: "running" }} />
        </State>
        <State component="step-card" state="failed" label="Failed">
          <StepCard
            stepId="gallery-failed"
            kind="Omnichannel outbound"
            icon={PaperPlaneTiltIcon}
            name="Send message"
            summary="to: user.email"
            inputs={["in"]}
            outputs={[{ id: "out" }]}
            run={{ status: "failed", detail: "The email provider refused the message: no sender address." }}
          />
        </State>
        <State component="step-card" state="issue" label="Needs a fix">
          <StepCard stepId="gallery-issue" {...BASE} issue="Choose the value to check." />
        </State>
        <State component="step-card" state="not-sent" label="Test run: not sent">
          <StepCard
            stepId="gallery-not-sent"
            kind="Omnichannel outbound"
            icon={PaperPlaneTiltIcon}
            name="Send message"
            summary="to: user.email"
            inputs={["in"]}
            outputs={[{ id: "out" }]}
            run={{ status: "succeeded", durationMs: 4, mark: "not_sent" }}
          />
        </State>
        <State component="step-card" state="sent-for-real" label="Test run: sent for real">
          <StepCard stepId="gallery-sent-for-real" {...BASE} run={{ status: "succeeded", durationMs: 120, mark: "sent_for_real" }} />
        </State>
        <State component="step-card" state="not-run" label="Test run: not run">
          <StepCard stepId="gallery-not-run" {...BASE} run={{ status: "skipped", mark: "not_run" }} />
        </State>
        <State component="step-card" state="skipped" label="Skipped">
          <StepCard stepId="gallery-skipped" {...BASE} run={{ status: "skipped" }} />
        </State>
        <State component="step-card" state="review-added" label="Review: added, by an agent">
          <StepCard stepId="gallery-added" {...BASE} review="added" author={{ label: "Claude Code", agent: true }} />
        </State>
        <State component="step-card" state="review-changed" label="Review: changed, by a person">
          <StepCard stepId="gallery-changed" {...BASE} review="changed" author={{ label: "Priya", agent: false }} />
        </State>
        <State component="step-card" state="review-removed" label="Review: removed">
          <StepCard stepId="gallery-removed" {...BASE} review="removed" />
        </State>
        <State component="step-card" state="pinned" label="Pinned test output">
          <StepCard stepId="gallery-pinned" kind="Trigger" icon={HandTapIcon} name="Run by hand" inputs={[]} outputs={[{ id: "out" }]} pinned />
        </State>
        <State component="step-card" state="multi-selected" label="In a multi-selection">
          <StepCard stepId="gallery-multi" {...BASE} multiSelected />
        </State>
        <State component="step-card" state="long" label="Long name and summary">
          <StepCard
            stepId="gallery-long"
            {...BASE}
            name="If the workspace balance is lower than the warning threshold the owner set"
            summary="condition: workspace.balance < settings.walletWarningThreshold"
          />
        </State>
        <State component="step-card" state="rename" label="Rename: double-click the name, or F2">
          <RenameDemo />
        </State>
        <State component="step-card" state="add-step" label="Add a step: the '+' under each output opens the step picker">
          <PickerDemo />
        </State>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 rounded-md p-6 elev-1">
        <State component="canvas-bar" state="saved" label="Saved">
          <SwitcherDemo state="saved" />
        </State>
        <State component="canvas-bar" state="saving" label="Saving">
          <SwitcherDemo state="saving" />
        </State>
        <State component="canvas-bar" state="offline" label="Offline">
          <SwitcherDemo state="offline" />
        </State>
        <State component="canvas-bar" state="read-only" label="Read only (viewer)">
          <SwitcherDemo state="saved" readOnly />
        </State>
      </div>

      <div className="mt-6 grid grid-cols-3 gap-4 rounded-md p-6 elev-1">
        <State component="zoom-cluster" state="default" label="Zoom cluster (bottom-left; F fits)">
          <ZoomDemo start={1} />
        </State>
        <State component="zoom-cluster" state="closest" label="At the closest zoom: zoom in says why">
          <ZoomDemo start={2} />
        </State>
        <State component="connect-dialog" state="open" label="Connect to… (C on a step)">
          <ConnectDemo />
        </State>
      </div>
    </section>
  );
}
