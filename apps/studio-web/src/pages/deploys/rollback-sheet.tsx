import { ArrowClockwiseIcon, ArrowCounterClockwiseIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { EnvironmentDeploymentRecordPayload } from "../../api.ts";
import { UpgradeAcknowledgement, majorUpgradesOf, mergeAcknowledgements } from "../../components/UpgradeAcknowledgement.tsx";
import type { MajorUpgrade } from "../../components/UpgradeAcknowledgement.tsx";
import { TimedJobsConfirm, refusedTimedJobs, useTimedJobs } from "../../components/TimedJobsConfirm.tsx";
import { ROLLBACK_SHEET_COPY as COPY, environmentName, DONE_NOT_RECORDED } from "../../copy/deploys.ts";
import { changedWithoutRecord, describeError, describeFailedStep, errorCodeOf, errorCopy } from "../../copy/errors.ts";
import { describeRestoreWindow } from "../../copy/restore.ts";
import { TIMED_JOBS_COPY } from "../../copy/timed-jobs.ts";
import { useCan } from "../../data/permissions.ts";
import { useLatestRollback, useRollbackDryRun, useRollbackEnvironment, useRollbackInFlight } from "../../data/rollback.ts";
import type { RollbackEnvironment } from "../../data/rollback.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Card } from "../../ui/card.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { ProgressSteps } from "../../ui/progress-steps.tsx";
import type { ProgressStep } from "../../ui/progress-steps.tsx";
import { focusInLayer } from "../../ui/lib/return-focus.ts";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { useConnectAgain } from "../_shared/connect-again.ts";
import { restoreOffered, rollbackBlockedReason } from "./rollback-face.ts";

// Story 11.5 (EXPERIENCE.md Deploys, rollback sheet; component-specs 12, 21; AD-7, AD-10, AD-13; R2): the rollback
// sheet. It opens from an environment card's Roll back or a history row's Roll back to this, behind can('rollback'),
// and asks again inside. The dry run comes first: what is live now and what the
// rollback goes back to, then the plan as cards (the app code, the workflows and schedules). The rollback is code only by
// default; "Restore data too" opens an inline step with the loss window and the environment's name to type, and the
// confirm stays disabled, with the reason beside it, until the name matches (the server requires it as well). A roll
// forward across a major brick upgrade shows the acknowledgement (story 6.2) first. Then the rollback's progress: a
// sheet closed while it runs and opened again shows it running and starts no second one (and names it when it rolls back
// to another deploy). The rollback is bound to the deploy the dry run showed as live: a deploy since then is refused by
// the server (ROLLBACK_LIVE_CHANGED) and the dry run runs again. Errors are worded by src/copy/errors.ts, and a failed
// rollback offers the dry run again.

export interface RollbackSheetProps {
  open: boolean;
  project: string;
  orgId: string | null;
  envName: RollbackEnvironment;
  target: EnvironmentDeploymentRecordPayload | null;
  current: EnvironmentDeploymentRecordPayload | null;
  onClose: () => void;
}

const short = (hash: string | null | undefined, n = 10) => (hash ? hash.slice(0, n) : COPY.none);

export function RollbackSheet({ open, project, orgId, envName, target, current, onClose }: RollbackSheetProps) {
  const env = environmentName(envName);
  // AD-13: asked again here, so a role taken away while the sheet is open disables the confirm.
  const gate = useCan("rollback");
  // Every acknowledgement given; the dry run's own (a refused dry run runs again with them). A rollback refused at the
  // confirm is sent again with its acknowledgements without a new dry run.
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [dryRunAcks, setDryRunAcks] = useState<string[]>([]);
  const [ackChecked, setAckChecked] = useState<string[]>([]);
  const [restoreData, setRestoreData] = useState(false);
  const [typed, setTyped] = useState("");
  const [focusAfterAck, setFocusAfterAck] = useState(false);
  // The data choice changed since a rollback was refused for a major: it runs again from the confirm, not the panel.
  const [choiceChanged, setChoiceChanged] = useState(false);
  const ackHeadingRef = useRef<HTMLHeadingElement>(null);
  const ackBannerRef = useRef<HTMLParagraphElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const dryRun = useRollbackDryRun(project, envName, target?.deployId ?? null, { orgId, acknowledgeUpgrades: dryRunAcks, enabled: open && gate.allowed });
  const rollback = useRollbackEnvironment(project, envName, orgId);
  // A rollback of this environment still running from a sheet closed since: its progress shows here, none starts, and
  // the sheet follows it to its answer (this sheet's own mutation never sees that one's result).
  const inFlight = useRollbackInFlight(project, envName);
  const latest = useLatestRollback(project, envName);
  const sameTarget = latest?.variables?.targetDeployId === target?.deployId;
  // Only a rollback to this sheet's own target is followed; one to another deploy is named, and blocks this one.
  const [followed, setFollowed] = useState<number | null>(() => (latest?.status === "pending" && sameTarget ? latest.submittedAt : null));
  const adopted = rollback.status === "idle" && followed !== null && latest?.submittedAt === followed && sameTarget ? latest : null;
  const otherRunning = rollback.status === "idle" && inFlight && latest?.status === "pending" && !sameTarget ? latest : null;

  const answer = dryRun.data ?? null;
  const answerOk = answer?.ok ? answer : null;
  const dryRefusal = answer && !answer.ok ? answer : null;
  const ownError = rollback.isError ? rollback.error : adopted?.status === "error" ? adopted.error : null;
  const result = rollback.data ?? (adopted?.status === "success" ? (adopted.data ?? null) : null);
  const done = result?.ok ? result : null;
  const refusal = result && !result.ok ? result : null;
  const refusedMajors: MajorUpgrade[] = majorUpgradesOf(refusal?.error);
  const dryMajors: MajorUpgrade[] = majorUpgradesOf(dryRefusal?.error);
  // A rollback refused for a major nobody acknowledged: the acknowledgement sends that rollback again.
  const majorsFromRollback = refusedMajors.length > 0;
  const pendingMajors = majorsFromRollback ? refusedMajors : dryMajors;
  const review = refusal?.rollback ?? answer?.rollback ?? null;
  const plan = refusal?.plan ?? answer?.plan ?? null;
  // Story 11.20: "Cached build reused" only when the rollback answer says so (the API works it out from the target's
  // stored build, rollback-build.ts); absent or false, the tag is not shown.
  const reusesBuild = answerOk?.reusedCachedBuild === true;
  // Story 14.54: the timed jobs that would start, from the dry run or from the refusal that brought them.
  const askedJobs = refusedTimedJobs(refusal?.error);
  const timedJobs = useTimedJobs(answerOk?.timedJobs, askedJobs);
  const running = rollback.isPending || (inFlight && otherRunning === null);
  const failed = ownError !== null || (refusal !== null && !majorsFromRollback && !askedJobs);
  // A refused dry run blocks the confirm, unless its refusal is the refused target the data review already explains.
  const dryRunFailed = dryRun.isError || (dryRefusal !== null && dryMajors.length === 0 && review?.schema.rollbackAllowed !== false);

  // After an acknowledgement settles, focus goes to what is there now: the panel's heading while a brick is still
  // refused, else the acknowledged line (or Cancel).
  useEffect(() => {
    if (!focusAfterAck || dryRun.isFetching || running) return;
    setFocusAfterAck(false);
    focusInLayer(pendingMajors.length > 0 ? ackHeadingRef.current : (ackBannerRef.current ?? cancelRef.current));
  }, [focusAfterAck, dryRun.isFetching, running, pendingMajors.length]);

  // A rollback that finished while this sheet waited (its own, or another one): what is live changed, so the dry run
  // loads again.
  const wasInFlight = useRef(inFlight);
  useEffect(() => {
    // (Not after this sheet's own rollback, or the one it followed: their answer is what shows.)
    if (wasInFlight.current && !inFlight && open && gate.allowed && rollback.status === "idle" && adopted === null) void dryRun.refetch();
    wasInFlight.current = inFlight;
  }, [inFlight]);

  const reason = rollbackBlockedReason({
    roleReason: gate.reason,
    otherRunning: otherRunning !== null,
    // A dry run loading again (after Run the dry run again, or an acknowledgement) holds the confirm as well.
    dryRunPending: dryRun.isPending || dryRun.isFetching,
    dryRunFailed,
    running,
    failed,
    review,
    pendingMajors: pendingMajors.length,
    timedJobsReason: timedJobs.reason,
    restoreData,
    typed,
    envName,
  });

  if (!target) return null;
  const version = target.versionLabel;
  const rev = target.revision;
  const withData = restoreData && restoreOffered(review);

  const send = (acknowledgeUpgrades: readonly string[] = acknowledged) => {
    if (!gate.allowed || running || otherRunning) return;
    setChoiceChanged(false);
    rollback.mutate({
      targetDeployId: target.deployId,
      targetLabel: COPY.targetLabel(version, rev),
      ...(withData ? { restoreDataConfirmation: typed } : {}),
      acknowledgeUpgrades,
      ...timedJobs.part,
      // Bound to the deploy the dry run showed as live (the server refuses it if another is live now).
      ...(answerOk ? { expectedCurrentDeploymentId: answerOk.rollbackFromDeploymentId } : {}),
    });
  };
  const connectAgain = useConnectAgain(envName);
  // The request a refusal answered (this sheet's, or the one it followed).
  const refusedRequest = rollback.variables ?? adopted?.variables ?? null;

  // After a failure or a refusal, the confirm waits for a fresh dry run.
  const runAgain = () => {
    rollback.reset();
    setFollowed(null);
    void dryRun.refetch();
  };

  const acknowledge = () => {
    const next = mergeAcknowledgements(acknowledged, ackChecked);
    setAcknowledged(next);
    setAckChecked([]);
    setFocusAfterAck(true);
    // A refused rollback is sent again as it was, with every acknowledgement so far. If the data choice changed since,
    // it goes through the confirm again instead (the dry run runs with the acknowledgements, then the normal gate).
    if (majorsFromRollback && refusedRequest) {
      const sameChoice = (refusedRequest.restoreDataConfirmation !== undefined) === withData;
      if (sameChoice && gate.allowed && !running && !otherRunning) {
        rollback.mutate({ ...refusedRequest, acknowledgeUpgrades: next, confirmTimedJobs: [], ...timedJobs.part });
        return;
      }
      rollback.reset();
      setFollowed(null);
      setChoiceChanged(!sameChoice);
    }
    setDryRunAcks(next);
  };

  const dryRunConnectAgain = connectAgain(errorCodeOf(dryRun.error), onClose);
  const refusalConnectAgain = connectAgain(dryRefusal?.error.code, onClose);
  const progress: ProgressStep[] | null = running
    ? [{ id: "rollback", title: COPY.runningTitle(env), sentence: COPY.runningSentence(version), state: "running" }]
    : done
      ? [
          {
            id: "rollback",
            title: COPY.runningTitle(env),
            sentence: [
              COPY.doneSentence(done.revision ?? rev),
              done.deployId && done.rollbackFromDeploymentId ? COPY.recorded(done.deployId, done.rollbackFromDeploymentId) : null,
              done.notRecorded ? DONE_NOT_RECORDED : null,
            ]
              .filter(Boolean)
              .join(" "),
            state: "done",
          },
        ]
      : failed
        ? (() => {
            const err = ownError ?? { code: refusal?.error.code, message: refusal?.error.message };
            const step = describeFailedStep(err);
            // The code went back but the data restore failed or is unknown: said as what happened, not a plain failure.
            const partial =
              refusal?.error.codeRolledBack === true
                ? refusal.error.dataRestored === "unknown"
                  ? COPY.partialUnknown(rev)
                  : COPY.partialNotRestored(rev)
                : null;
            return [
              {
                id: "rollback",
                title: COPY.failedTitle(env),
                state: "failed" as const,
                fix: connectAgain(errorCodeOf(err), onClose) ?? { label: COPY.planAgain, onClick: runAgain },
                ...step,
                sentence: [partial ?? step.sentence, refusal?.error.previousBookmark && COPY.wayBack(refusal.error.previousBookmark)].filter(Boolean).join(" "),
                ...(refusal?.error.codeRolledBack === false ? { why: COPY.codePutBack } : {}),
                ...(changedWithoutRecord(refusal?.error.code) ? { why: COPY.notRecordedFix } : {}),
              },
            ];
          })()
        : null;

  const state = running ? "rolling-back" : done ? "rolled-back" : failed ? "failed" : dryRun.isFetching ? "loading" : dryRunFailed ? "error" : "ready";
  const restoreWindow = review?.dataRestore?.available ? describeRestoreWindow(review.dataRestore.takenAt) : null;
  const blocking = review?.schema.migrationsSinceTarget.filter((m) => !m.additive) ?? [];
  const codeOnlyAllowed = review?.schema.codeOnlyAllowed !== false;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={COPY.title(env)}
      description={COPY.description(env, version, rev)}
      width="wide"
      footer={
        <div data-testid="rollback-sheet-footer" className="flex min-w-0 flex-1 items-center justify-end gap-2">
          <p data-testid="rollback-confirm-reason" className="mr-auto min-w-0 type-caption text-text-secondary">
            {done ? "" : (reason ?? (withData ? COPY.readyWithDataReason(env) : COPY.readyReason(env, version, rev)))}
          </p>
          <Button ref={cancelRef} onClick={onClose} data-testid="cancel-rollback-button">
            {done ? COPY.close : COPY.cancel}
          </Button>
          {done ? null : (
            <Button
              variant={withData ? "danger" : "primary"}
              icon={ArrowCounterClockwiseIcon}
              loading={running}
              onClick={() => {
                if (reason === null) send();
              }}
              reasonPlacement="tooltip"
              data-testid="confirm-rollback-button"
              disabled={reason !== null && !running}
              disabledReason={reason ?? ""}
            >
              {withData ? COPY.confirmWithData(version, rev) : COPY.confirm(version, rev)}
            </Button>
          )}
        </div>
      }
    >
      <div data-testid="rollback-sheet" data-env={envName} data-state={state} className="flex min-w-0 flex-col gap-6">
        {progress ? (
          <SheetSection title={COPY.progressTitle}>
            <div data-testid={done ? "rollback-success-banner" : "rollback-progress"} data-state={state} className="flex min-w-0 flex-col gap-2">
              <ProgressSteps label={COPY.progressLabel(env)} steps={progress} />
              {done ? (
                <p data-testid="rollback-success-data" className="type-body text-text-secondary">
                  {done.restoreData?.restored === true ? COPY.dataRestored : COPY.dataKept}
                </p>
              ) : null}
            </div>
          </SheetSection>
        ) : null}

        {otherRunning ? (
          <div data-testid="rollback-other-running">
            <Callout variant="info" title={COPY.otherRunning(env, otherRunning.variables?.targetLabel ?? otherRunning.variables?.targetDeployId ?? "")} />
          </div>
        ) : null}
        {choiceChanged ? (
          <div data-testid="rollback-choice-changed">
            <Callout variant="info" title={COPY.ackNeedsConfirm} />
          </div>
        ) : null}

        <SheetSection title={COPY.dryRunTitle}>
          <dl data-testid="rollback-diff-summary" className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-1 rounded-md elev-sunk px-4 py-3 type-body">
            <dt className="type-caption text-text-muted">{COPY.now}</dt>
            <dt className="type-caption text-text-muted">{COPY.target}</dt>
            <dd data-testid="rollback-current-summary" className="min-w-0 truncate font-mono text-text-primary">
              {/* What the dry run found live (the rollback is bound to it), not the page's history. */}
              {!answerOk
                ? COPY.currentUnknown
                : answerOk.rollbackFromDeploymentId === null
                  ? COPY.nothingLive
                  : current && current.deployId === answerOk.rollbackFromDeploymentId
                    ? COPY.current(current.versionLabel, current.revision, short(current.buildHash))
                    : COPY.currentDeploy(answerOk.rollbackFromDeploymentId, answerOk.currentRevision ?? null)}
            </dd>
            <dd data-testid="rollback-target-summary" className="min-w-0 truncate font-mono text-text-primary">
              {COPY.current(version, rev, short(target.buildHash))}
            </dd>
          </dl>
          {answerOk?.secretsLeft?.length ? (
            <div data-testid="rollback-secrets-left">
              <Callout variant="info" title={COPY.secretsLeft}>
                <ul className="flex min-w-0 flex-col gap-1">
                  {answerOk.secretsLeft.map((s) => (
                    <li key={s.name}>{COPY.secretLeft(s.name, s.ref, s.savedFor)}</li>
                  ))}
                </ul>
              </Callout>
            </div>
          ) : null}
          {dryRun.isPending ? (
            <div data-testid="rollback-plan-loading">
              <Loading label={COPY.loading}>
                <Skeleton shape="row" className="w-full" />
                <Skeleton shape="row" className="w-full" />
              </Loading>
            </div>
          ) : dryRun.isError ? (
            <div role="alert" data-testid="rollback-error-banner">
              <ErrorState
                sentence={describeError(dryRun.error).text}
                onRetry={() => void dryRun.refetch()}
                retrying={dryRun.isFetching}
                {...(describeError(dryRun.error).details ? { details: describeError(dryRun.error).details! } : {})}
              />
              {dryRunConnectAgain ? (
                <Button
                  className="mt-3 self-start"
                  data-testid="rollback-connect-again"
                  disabled={dryRunConnectAgain.disabledReason !== null}
                  disabledReason={dryRunConnectAgain.disabledReason ?? ""}
                  onClick={dryRunConnectAgain.onClick}
                >
                  {dryRunConnectAgain.label}
                </Button>
              ) : null}
            </div>
          ) : null}
          {dryRefusal && dryMajors.length === 0 ? (
            <div role="alert" data-testid="rollback-error-banner">
              <Callout
                variant="danger"
                title={errorCopy(dryRefusal.error.code).sentence}
                action={
                  refusalConnectAgain?.disabledReason === null
                    ? refusalConnectAgain
                    : { label: COPY.planAgain, icon: ArrowClockwiseIcon, onClick: () => void dryRun.refetch() }
                }
                {...(describeError(dryRefusal.error).details ? { details: describeError(dryRefusal.error).details! } : {})}
              >
                {errorCopy(dryRefusal.error.code).fix}
              </Callout>
            </div>
          ) : null}
          <UpgradeAcknowledgement
            upgrades={pendingMajors}
            acknowledged={acknowledged}
            checked={ackChecked}
            onToggle={(key, on) => setAckChecked((prev) => (on ? mergeAcknowledgements(prev, [key]) : prev.filter((k) => k !== key)))}
            onConfirm={acknowledge}
            busy={dryRun.isFetching || running}
            confirmLabel={majorsFromRollback ? COPY.acknowledgeAndRollBack : COPY.acknowledgeAgain}
            testIdPrefix="rollback"
            headingRef={ackHeadingRef}
          />
          {pendingMajors.length === 0 && acknowledged.length > 0 && plan ? (
            <p ref={ackBannerRef} tabIndex={-1} data-testid="rollback-acknowledged-upgrades" className="type-body text-text-secondary outline-hidden">
              {COPY.acknowledged(acknowledged.join(", "))}
            </p>
          ) : null}
          {plan ? (
            <div className="grid min-w-0 grid-cols-2 gap-3">
              <div data-testid="rollback-worker-diff-card" className="min-w-0">
                <Card title={COPY.appCode(plan.worker.scriptName)} meta={reusesBuild ? <Tag status="ok">{COPY.cachedBuild}</Tag> : undefined} headingLevel={4}>
                  <p className="font-mono type-caption text-text-secondary">
                    {COPY.code(short(plan.worker.currentCodeHash), short(plan.worker.nextCodeHash ?? target.codeHash))}
                  </p>
                  <p className="font-mono type-caption text-text-secondary">
                    {COPY.graph(short(plan.worker.currentGraphHash), short(plan.worker.nextGraphHash ?? target.graphHash))}
                  </p>
                </Card>
              </div>
              <div data-testid="rollback-workflows-diff-card" className="min-w-0">
                <Card title={COPY.workflowsCard(plan.d1.databaseName)} headingLevel={4}>
                  <p className="type-caption text-text-secondary">
                    {plan.workflows.length === 0 ? COPY.noWorkflows : COPY.workflows(plan.workflows.map((w) => `${w.workflowName} (${w.action})`).join(", "))}
                  </p>
                  <p className="type-caption text-text-secondary">
                    {COPY.schedules(plan.cronTriggers.currentCrons.length, plan.cronTriggers.nextCrons.length)}
                  </p>
                </Card>
              </div>
            </div>
          ) : null}
        </SheetSection>

        {plan ? (
          <SheetSection title={COPY.dataTitle}>
            <div data-testid="rollback-code-only-card" className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-4 py-3">
              <h4 className="type-body font-medium text-text-primary">{codeOnlyAllowed ? COPY.codeOnlyTitle : COPY.codeOnlyRefusedTitle}</h4>
              <p data-testid="rollback-schema-note" className="type-body text-text-secondary">
                {review?.schema.note ?? COPY.codeOnlyNote}
              </p>
              {blocking.length > 0 ? (
                <ul data-testid="rollback-non-additive-migrations" className="flex min-w-0 flex-col gap-1 font-mono type-caption text-text-secondary">
                  {blocking.map((m) => (
                    <li key={m.name}>
                      {m.name}: {m.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div data-testid="rollback-data-restore" className="flex min-w-0 flex-col gap-3">
              {review === null ? (
                <p className="type-body text-text-secondary">{COPY.restoreUnknown}</p>
              ) : review.dataRestore.available ? (
                <>
                  <Checkbox
                    label={COPY.restoreLabel}
                    description={<span data-testid="rollback-data-loss-window">{restoreWindow?.sentence}</span>}
                    checked={restoreData}
                    onCheckedChange={(on) => {
                      setRestoreData(on);
                      if (!on) setTyped("");
                    }}
                    {...(running ? { disabledReason: COPY.reasons.running } : {})}
                  />
                  {review.dataRestore.retentionWarning ? (
                    <p data-testid="rollback-data-retention-warning" className="type-caption text-text-secondary">
                      {review.dataRestore.retentionWarning}
                    </p>
                  ) : null}
                  {restoreData ? (
                    // The inline step (ui/dialog's typed-name pattern): the name typed, or the confirm says why not.
                    <div data-testid="rollback-restore-step" className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-4 py-3">
                      <p className="type-body text-text-secondary">{restoreWindow ? COPY.restoreDescription(restoreWindow.when, restoreWindow.ago) : null}</p>
                      <Field label={COPY.typeLabel(envName)} {...(running ? { disabledReason: COPY.reasons.running } : {})}>
                        <Input
                          mono
                          autoFocus
                          autoComplete="off"
                          spellCheck={false}
                          value={typed}
                          onChange={(event) => setTyped(event.target.value)}
                          data-testid="rollback-confirm-data-input"
                        />
                      </Field>
                    </div>
                  ) : null}
                </>
              ) : (
                <p data-testid="rollback-data-restore-unavailable" className="type-body text-text-secondary">
                  {COPY.restoreUnavailable(review.dataRestore.reason, codeOnlyAllowed)}
                </p>
              )}
            </div>
          </SheetSection>
        ) : null}
        {done ? null : (
          <TimedJobsConfirm
            question={timedJobs}
            title={TIMED_JOBS_COPY.titles.rollback}
            where={env}
            {...(running ? { disabledReason: COPY.reasons.running } : {})}
          />
        )}
      </div>
    </Sheet>
  );
}
