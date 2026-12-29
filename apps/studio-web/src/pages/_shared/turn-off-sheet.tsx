import { useEffect, useMemo, useRef, useState } from "react";
import { RETIRED_BRICK_COPY, TURN_OFF_COPY } from "../../copy/bricks.ts";
import { useCan } from "../../data/permissions.ts";
import { useStudioStore } from "../../store.ts";
import { retiredBrick } from "@tangebricks/assembler";
import { computeBrickDisableImpact } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ChipList } from "../../ui/chip-list.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { turnOffOps, turnOffSummary } from "./turn-off.ts";

// Story 10.3 (EXPERIENCE.md Bricks; component-specs 12; R5, R13): the turn-off sheet, beside the turn-on sheet in
// pages/_shared so the brick inspector (10.4) can open it too. It lists the bricks that stop working without the brick,
// the workflows whose steps stop working, and what is removed, with a note when money moves. Turn off opens the sheet's
// inline confirm step (never a dialog on a sheet); confirming commits one batch: one revision, one undo. AD-13: it asks
// the role again where it opens, and shows nothing to a person who may not edit.

export interface TurnOffSheetProps {
  /** The brick to turn off; the sheet is open while this is set. */
  brickId: string | null;
  /** Called when the sheet closes; `turnedOff` is the brick when it was turned off. */
  onClose: (turnedOff: string | null) => void;
}

export function TurnOffSheet({ brickId, onClose }: TurnOffSheetProps) {
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const isMutating = useStudioStore((s) => s.isMutating);
  const mutationError = useStudioStore((s) => s.mutationError);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const commitOps = useStudioStore((s) => s.commitOps);
  const setMutationError = useStudioStore((s) => s.setMutationError);
  const edit = useCan("edit_blueprint");
  // The inline confirm step is showing.
  const [asking, setAsking] = useState(false);
  // What happened to this sheet's last confirm: refused (an error), or stale (the project changed under it).
  const [outcome, setOutcome] = useState<"failed" | "stale" | null>(null);
  // True only while this sheet's own commit is in flight; another change saving disables Turn off instead.
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);

  // A new brick starts on the sheet, with no outcome from the last one.
  useEffect(() => {
    setAsking(false);
    setOutcome(null);
  }, [brickId]);

  const impact = useMemo(
    () => (brickId && edit.allowed ? computeBrickDisableImpact(brickId, projectState, catalog) : null),
    [brickId, edit.allowed, projectState, catalog],
  );
  const isOn = Boolean(impact && (projectState?.bricks ?? []).some((b) => b.id === impact.brickId));
  // A confirm step left open when Turn off becomes blocked (the brick went off, another change started) closes.
  const blocked = Boolean(impact) && (!isOn || (isMutating && !saving));
  useEffect(() => {
    if (blocked) setAsking(false);
  }, [blocked]);
  if (!impact) return null;

  const name = impact.manifest.ui?.displayName ?? impact.brickId;
  // Story 14.5: a retired brick has no catalog entry to list what it added, and it cannot be turned on again.
  const retired = !catalog[impact.brickId] && Boolean(retiredBrick(impact.brickId));
  const nameOf = (id: string) => catalog[id]?.ui?.displayName ?? id;
  // The batch resets sign-in to the test sign-in when the sign-in brick is one of the bricks it turns off.
  const identity = projectState?.identity ?? "stub";
  const resetsSignIn = isOn && identity !== "stub" && [impact.brickId, ...impact.dependentBricks.map((d) => d.brickId)].includes(identity);
  const dependents = impact.dependentBricks;
  const workflows = impact.dependentWorkflows;
  const turningOff = isOn ? dependents.length + 1 : 0;
  const steps = impact.removes.nodes.map((n) => TURN_OFF_COPY.step(n.label, n.role));
  const removesNothing = impact.removes.routes.length === 0 && steps.length === 0 && impact.removes.tables.length === 0;
  const moneyNames = [...impact.moneyBricks.map(nameOf), ...workflows.filter((w) => w.movesMoney).map((w) => w.workflowName)];
  const blockedReason = !isOn ? TURN_OFF_COPY.alreadyOff(name) : isMutating && !saving ? TURN_OFF_COPY.busy : null;

  const close = (turnedOff: string | null) => {
    // The sheet showed its own error; it does not leave it behind for the page's banner.
    if (outcome === "failed") setMutationError(null);
    setAsking(false);
    setOutcome(null);
    onClose(turnedOff);
  };

  const confirm = async () => {
    if (blockedReason || isMutating || sending.current) return;
    sending.current = true;
    setAsking(false);
    setOutcome(null);
    setSaving(true);
    // The impact was worked out at currentRevision: a stale base is refused (409), the store takes the server's state,
    // and the sheet stays open on the recomputed impact with a sentence saying what happened.
    const res = await commitOps(turnOffOps(impact, projectState), turnOffSummary(impact), {
      baseRevision: currentRevision,
      onStale: "refresh",
    });
    sending.current = false;
    setSaving(false);
    if (res.ok) close(impact.brickId);
    else setOutcome(res.stale ? "stale" : "failed");
  };

  const label = TURN_OFF_COPY.confirm(turningOff, name);

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) close(null);
      }}
      title={TURN_OFF_COPY.title(name)}
      description={impact.manifest.ui?.summary}
      confirm={
        asking && !blockedReason && !isMutating
          ? {
              tone: "danger",
              objectName: name,
              title: TURN_OFF_COPY.confirmTitle(name),
              consequence: TURN_OFF_COPY.confirmConsequence(name, dependents.length, workflows.length, resetsSignIn, retired),
              confirmLabel: label,
              cancelLabel: TURN_OFF_COPY.keepOn,
              onConfirm: () => void confirm(),
              onCancel: () => setAsking(false),
            }
          : null
      }
      footer={
        <>
          <Button data-testid="brick-disable-cancel" onClick={() => close(null)}>
            {TURN_OFF_COPY.cancel}
          </Button>
          {blockedReason ? (
            <Button data-testid="brick-disable-confirm" variant="danger" disabled disabledReason={blockedReason}>
              {label}
            </Button>
          ) : (
            <Button data-testid="brick-disable-confirm" variant="danger" loading={saving} onClick={() => setAsking(true)}>
              {label}
            </Button>
          )}
        </>
      }
    >
      <div data-testid="brick-disable-sheet" className="contents">
        {outcome === "stale" ? (
          <div data-testid="brick-disable-stale">
            <Callout variant="warn" title={TURN_OFF_COPY.changedTitle}>
              {TURN_OFF_COPY.changedBody}
            </Callout>
          </div>
        ) : null}
        {outcome === "failed" && mutationError ? (
          <div data-testid="brick-disable-error" role="alert">
            <Callout variant="danger" title={TURN_OFF_COPY.failed} details={mutationError} />
          </div>
        ) : null}
        {!isOn ? <p className="type-body text-text-primary">{TURN_OFF_COPY.alreadyOff(name)}</p> : null}

        <SheetSection title={TURN_OFF_COPY.dependentsTitle}>
          <div data-testid="brick-disable-dependents" className="flex flex-col gap-2">
            {dependents.length === 0 ? (
              <p className="type-body text-text-secondary">{TURN_OFF_COPY.noDependents}</p>
            ) : (
              <>
                <p className="type-body text-text-primary">{TURN_OFF_COPY.dependentsLead(dependents.map((d) => d.displayName))}</p>
                <ul className="flex flex-col gap-1">
                  {dependents.map((d) => (
                    <li key={d.brickId} data-testid={`brick-disable-dep-${d.brickId}`} className="flex min-w-0 items-baseline gap-2">
                      <span className="type-label text-text-primary">{d.displayName}</span>
                      <span className="type-caption text-text-muted">
                        {d.depth === 1 ? TURN_OFF_COPY.needs(d.requiredCapability) : TURN_OFF_COPY.needsThrough(d.requiredCapability)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </SheetSection>

        <SheetSection title={TURN_OFF_COPY.workflowsTitle}>
          <div data-testid="brick-disable-workflows" className="flex flex-col gap-2">
            {workflows.length === 0 ? (
              <p className="type-body text-text-secondary">{TURN_OFF_COPY.noWorkflows}</p>
            ) : (
              <>
                <p className="type-body text-text-primary">{TURN_OFF_COPY.workflowsLead}</p>
                <ul className="flex flex-col gap-1">
                  {workflows.map((w) => (
                    <li key={w.workflowId} data-testid={`brick-disable-wf-${w.workflowId}`} className="flex min-w-0 flex-col">
                      <span className="type-label text-text-primary">{w.workflowName}</span>
                      <span className="type-caption text-text-muted">{TURN_OFF_COPY.workflowSteps(w.steps)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </SheetSection>

        <SheetSection title={TURN_OFF_COPY.removesTitle}>
          <div data-testid="brick-disable-removes" className="flex flex-col gap-3">
            {removesNothing ? <p className="type-body text-text-secondary">{retired ? RETIRED_BRICK_COPY.removes : TURN_OFF_COPY.removesNothing}</p> : null}
            {impact.removes.routes.length > 0 ? <ChipList label={TURN_OFF_COPY.removesRoutes} items={impact.removes.routes} mono /> : null}
            {steps.length > 0 ? <ChipList label={TURN_OFF_COPY.removesSteps} items={steps} /> : null}
            {impact.removes.tables.length > 0 ? <ChipList label={TURN_OFF_COPY.removesTables} items={impact.removes.tables} mono /> : null}
          </div>
        </SheetSection>

        {resetsSignIn ? (
          <div data-testid="brick-disable-identity">
            <Callout variant="warn" title={TURN_OFF_COPY.signInTitle}>
              {TURN_OFF_COPY.signInBody(nameOf(identity))}
            </Callout>
          </div>
        ) : null}

        {moneyNames.length > 0 ? (
          <div data-testid="brick-disable-money">
            <Callout variant="info" title={TURN_OFF_COPY.moneyTitle(moneyNames)}>
              {TURN_OFF_COPY.moneyBody}
            </Callout>
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}
