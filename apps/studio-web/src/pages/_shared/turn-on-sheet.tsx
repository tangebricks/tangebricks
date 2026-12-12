import { useEffect, useMemo, useState } from "react";
import { plainMaturityReason } from "../../components/tier-blockers.ts";
import { TURN_ON_COPY } from "../../copy/bricks.ts";
import { useCan } from "../../data/permissions.ts";
import { useStudioStore } from "../../store.ts";
import { computeBrickEnablePreview } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { ChipList } from "../../ui/chip-list.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import type { SheetProps } from "../../ui/sheet.tsx";
import { brickName, moneyStepNames, turnOnOps, turnOnSummary } from "./turn-on.ts";
import type { StudioOp } from "./turn-on.ts";

// Story 10.2 (EXPERIENCE.md Bricks; component-specs 12; R4, R13): the turn-on sheet, a page piece shared by the Bricks
// page and (story 9.11) the step picker, so it lives in pages/_shared rather than in either page. It shows what else
// turns on, any conflict (confirm disabled with the reason), what the brick adds, a note when money moves, and a tick
// for an experimental brick. Confirm commits every enable_brick and the caller's extra ops in one commitOps batch:
// one revision, one undo. AD-13: it asks the role again where it opens, and shows nothing to a person who may not edit.

export interface TurnOnSheetProps {
  /** The brick to turn on; the sheet is open while this is set. */
  brickId: string | null;
  /** Ops the caller adds to the same batch (9.11: the new step), committed after the enable ops. */
  extraOps?: readonly StudioOp[];
  /** The revision's summary in place of "Turn on {brick}". */
  label?: string;
  /** Names what the extra ops add ("Send message after If: yes"); a line says it is added in the same change. */
  stepNote?: string;
  /** Where focus goes when the sheet closes (the Sheet's `finalFocus`); the opener when omitted. */
  finalFocus?: SheetProps["finalFocus"];
  /** Called when the sheet closes; `turnedOn` is the brick when it was turned on. */
  onClose: (turnedOn: string | null) => void;
}

export function TurnOnSheet({ brickId, extraOps, label, stepNote, finalFocus, onClose }: TurnOnSheetProps) {
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const isMutating = useStudioStore((s) => s.isMutating);
  const mutationError = useStudioStore((s) => s.mutationError);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const commitOps = useStudioStore((s) => s.commitOps);
  const setMutationError = useStudioStore((s) => s.setMutationError);
  const edit = useCan("edit_blueprint");
  const [understood, setUnderstood] = useState(false);
  // What happened to this sheet's last confirm: refused (an error), or stale (the project changed under it).
  const [outcome, setOutcome] = useState<"failed" | "stale" | null>(null);
  // True only while this sheet's own commit is in flight; another change saving disables confirm instead.
  const [saving, setSaving] = useState(false);

  // A new brick starts unticked, with no outcome from the last one.
  useEffect(() => {
    setUnderstood(false);
    setOutcome(null);
  }, [brickId]);

  const preview = useMemo(
    () => (brickId && edit.allowed ? computeBrickEnablePreview(brickId, projectState, catalog) : null),
    [brickId, edit.allowed, projectState, catalog],
  );
  if (!preview) return null;

  const name = brickName(preview);
  const needed = preview.missingProviders;
  const nameOf = (id: string) => catalog[id]?.ui?.displayName ?? id;
  const needsTick = preview.experimentalBricks.length > 0;
  const firstConflict = preview.conflicts[0];
  const conflictOther = firstConflict ? (firstConflict.brickA === preview.brickId ? firstConflict.brickB : firstConflict.brickA) : null;
  const blockedReason = firstConflict
    ? TURN_ON_COPY.blockedByConflict(nameOf(conflictOther ?? ""), firstConflict.reason)
    : needsTick && !understood
      ? TURN_ON_COPY.needsExperimentalTick
      : isMutating && !saving
        ? TURN_ON_COPY.busy
        : null;
  const experimentalNeeded = preview.experimentalBricks.filter((id) => id !== preview.brickId).map(nameOf);
  const moneyNames = [...preview.moneyBricks.map(nameOf), ...moneyStepNames(extraOps ?? [])];
  const turningOn = needed.length + (preview.alreadyEnabled ? 0 : 1);
  const steps = preview.adds.nodes.map((n) => TURN_ON_COPY.step(n.label, n.role));
  const addsNothing = preview.adds.routes.length === 0 && steps.length === 0 && preview.adds.tables.length === 0;

  const close = (turnedOn: string | null) => {
    // The sheet showed its own error; it does not leave it behind for the page's banner.
    if (outcome === "failed") setMutationError(null);
    setUnderstood(false);
    setOutcome(null);
    onClose(turnedOn);
  };

  const confirm = async () => {
    if (blockedReason || isMutating) return;
    setOutcome(null);
    setSaving(true);
    // The preview was worked out at currentRevision: a stale base is refused (409), the store takes the server's state,
    // and the sheet stays open on the recomputed preview with a sentence saying what happened.
    const res = await commitOps(turnOnOps(preview, projectState, extraOps), turnOnSummary(preview, label), {
      baseRevision: currentRevision,
      onStale: "refresh",
    });
    setSaving(false);
    if (res.ok) close(preview.brickId);
    else setOutcome(res.stale ? "stale" : "failed");
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) close(null);
      }}
      title={TURN_ON_COPY.title(name)}
      description={preview.manifest.ui?.summary}
      {...(finalFocus === undefined ? {} : { finalFocus })}
      footer={
        <>
          <Button data-testid="brick-enable-cancel" onClick={() => close(null)}>
            {TURN_ON_COPY.cancel}
          </Button>
          {blockedReason ? (
            <Button data-testid="brick-enable-confirm" variant="primary" disabled disabledReason={blockedReason}>
              {TURN_ON_COPY.confirm(turningOn, name)}
            </Button>
          ) : (
            <Button data-testid="brick-enable-confirm" variant="primary" loading={saving} onClick={() => void confirm()}>
              {TURN_ON_COPY.confirm(turningOn, name)}
            </Button>
          )}
        </>
      }
    >
      <div data-testid="brick-enable-sheet" className="contents">
        {extraOps && extraOps.length > 0 ? (
          <p data-testid="brick-enable-extra-step" className="type-body text-text-primary">
            {TURN_ON_COPY.extraStep(stepNote)}
          </p>
        ) : null}
        {outcome === "stale" ? (
          <div data-testid="brick-enable-stale">
            <Callout variant="warn" title={TURN_ON_COPY.changedTitle}>
              {TURN_ON_COPY.changedBody}
            </Callout>
          </div>
        ) : null}
        {outcome === "failed" && mutationError ? (
          <div data-testid="brick-enable-error" role="alert">
            <Callout variant="danger" title={TURN_ON_COPY.failed} details={mutationError} />
          </div>
        ) : null}

        {preview.conflicts.length > 0 ? (
          <div data-testid="brick-enable-conflicts" className="flex flex-col gap-2">
            {preview.conflicts.map((c) => {
              const other = c.brickA === preview.brickId ? c.brickB : c.brickA;
              return (
                <Callout key={`${c.brickA}:${c.brickB}`} variant="danger" title={TURN_ON_COPY.conflict(nameOf(other))}>
                  {c.reason}
                </Callout>
              );
            })}
          </div>
        ) : null}

        <SheetSection title={TURN_ON_COPY.alsoTurnsOnTitle}>
          <div data-testid="brick-enable-requires" className="flex flex-col gap-2">
            {preview.alreadyEnabled ? <p className="type-body text-text-primary">{TURN_ON_COPY.alreadyOn(name)}</p> : null}
            {needed.length === 0 ? (
              <p className="type-body text-text-secondary">{TURN_ON_COPY.nothingElse}</p>
            ) : (
              <>
                <p className="type-body text-text-primary">{TURN_ON_COPY.alsoTurnsOnLead(needed.map((p) => p.displayName))}</p>
                <ul className="flex flex-col gap-1">
                  {needed.map((p) => (
                    <li key={p.brickId} data-testid={`brick-enable-req-${p.brickId}`} className="flex min-w-0 items-baseline gap-2">
                      <span className="type-label text-text-primary">{p.displayName}</span>
                      <span className="type-caption text-text-muted">{TURN_ON_COPY.provides(p.providesCapability)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </SheetSection>

        <SheetSection title={TURN_ON_COPY.addsTitle}>
          <div data-testid="brick-enable-adds" className="flex flex-col gap-3">
            {addsNothing ? <p className="type-body text-text-secondary">{TURN_ON_COPY.addsNothing}</p> : null}
            {preview.adds.routes.length > 0 ? <ChipList label={TURN_ON_COPY.addsRoutes} items={preview.adds.routes} mono /> : null}
            {steps.length > 0 ? <ChipList label={TURN_ON_COPY.addsSteps} items={steps} /> : null}
            {preview.adds.tables.length > 0 ? <ChipList label={TURN_ON_COPY.addsTables} items={preview.adds.tables} mono /> : null}
          </div>
        </SheetSection>

        {moneyNames.length > 0 ? (
          <div data-testid="brick-enable-money">
            <Callout variant="info" title={TURN_ON_COPY.moneyTitle(moneyNames)}>
              {TURN_ON_COPY.moneyBody}
            </Callout>
          </div>
        ) : null}

        {needsTick ? (
          <SheetSection title={TURN_ON_COPY.experimentalTitle}>
            <div data-testid="experimental-confirm-box">
              <Checkbox
                label={TURN_ON_COPY.experimentalLabel}
                description={[
                  preview.isExperimental ? (plainMaturityReason(preview.maturityReason) ?? TURN_ON_COPY.experimentalFallback) : null,
                  experimentalNeeded.length > 0 ? TURN_ON_COPY.experimentalNeeded(experimentalNeeded) : null,
                ]
                  .filter(Boolean)
                  .join(" ")}
                checked={understood}
                onCheckedChange={setUnderstood}
              />
            </div>
          </SheetSection>
        ) : null}
      </div>
    </Sheet>
  );
}
