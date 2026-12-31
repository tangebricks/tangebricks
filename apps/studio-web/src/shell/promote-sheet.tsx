import { useEffect, useRef, useState } from "react";
import { StudioApiError, TimedJobsRefusal, promoteSandboxToByoc } from "../api.ts";
import type { StudioSandboxSummaryPayload, TimedJobPayload } from "../api.ts";
import { TimedJobsConfirm, useTimedJobs } from "../components/TimedJobsConfirm.tsx";
import { DONE_NOT_RECORDED, environmentName } from "../copy/deploys.ts";
import { TIMED_JOBS_COPY } from "../copy/timed-jobs.ts";
import { PROMOTE_COPY } from "../copy/promote.ts";
import { describeError } from "../copy/errors.ts";
import type { DescribedError } from "../copy/errors.ts";
import { useCan } from "../data/permissions.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { Sheet, SheetSection } from "../ui/sheet.tsx";
import { promotedBuildClaim, promotedByocFacts, sandboxDestroyedWord } from "./promoted-byoc.ts";
import type { PromotedByocFacts } from "./promoted-byoc.ts";

// Story 13.1 (audit P0-1, P0-7): moving a running sandbox to the person's own Cloudflare account, on the shared sheet.
// It replaces the hand-built "Move to my Cloudflare account (BYOC)" modal and the banner it left after a move. The result
// stays in the sheet and says only what the promote answer reported (story 11.20: a field it leaves out is unknown).
// The token is a secret: it is typed into a masked field and cleared from the form as it is sent.

type PromoteAnswer = Awaited<ReturnType<typeof promoteSandboxToByoc>>;

export interface PromoteSheetProps {
  project: string;
  orgId: string | null;
  /** What the sandbox runs, as the shell has it: shown here, and the move is refused when it runs something else by then. */
  sandbox: Pick<StudioSandboxSummaryPayload, "buildHash" | "deployedRev"> | null;
  /** The sandbox runs something else than `sandbox` says: the shell reads it again. */
  onOutdated?: () => void;
  onClose: () => void;
  /** The move finished: the shell shows the new environments. */
  onPromoted: (answer: PromoteAnswer) => void;
}

export function PromoteSheet({ project, orgId, sandbox, onOutdated, onClose, onPromoted }: PromoteSheetProps) {
  const copy = PROMOTE_COPY;
  const gate = useCan("move_sandbox_to_byoc");
  const [token, setToken] = useState("");
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const [moving, setMoving] = useState(false);
  const [failure, setFailure] = useState<DescribedError | null>(null);
  const [moved, setMoved] = useState<PromotedByocFacts | null>(null);
  // Story 14.54: a move has no plan, so the server's refusal says which timed jobs would start.
  const [askedJobs, setAskedJobs] = useState<TimedJobPayload[] | null>(null);
  const timedJobs = useTimedJobs(undefined, askedJobs);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const roleReason = gate.allowed ? null : (gate.reason ?? "");
  const move = async () => {
    if (!gate.allowed || moving || !sandbox || timedJobs.reason) return;
    const sent = token.trim();
    setToken("");
    setFailure(null);
    setMoving(true);
    try {
      const answer = await promoteSandboxToByoc(project, {
        ...(orgId ? { orgId } : {}),
        ...(sent ? { token: sent } : {}),
        ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(accountName.trim() ? { accountName: accountName.trim() } : {}),
        ...timedJobs.part,
        shown: { buildHash: sandbox.buildHash, ...(sandbox.deployedRev !== undefined ? { revision: sandbox.deployedRev } : {}) },
      });
      onPromoted(answer);
      if (mounted.current) setMoved(promotedByocFacts(answer));
    } catch (err) {
      if (err instanceof StudioApiError && err.code === "PLAN_OUTDATED") onOutdated?.();
      if (!mounted.current) return;
      if (err instanceof TimedJobsRefusal) {
        // The move goes on from here once the jobs are confirmed, so the token does not have to be typed again.
        setToken(sent);
        setAskedJobs(err.timedJobs);
      } else setFailure(describeError(err));
    } finally {
      if (mounted.current) setMoving(false);
    }
  };

  const claim = moved ? promotedBuildClaim(moved) : null;
  const removed = moved ? sandboxDestroyedWord(moved) : "unknown";
  const state = moved ? "moved" : moving ? "moving" : failure ? "failed" : "ready";

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !moving) onClose();
      }}
      title={copy.title}
      description={copy.description}
      footer={
        moved ? (
          <Button variant="primary" data-testid="promote-done-button" onClick={onClose}>
            {copy.done}
          </Button>
        ) : (
          <>
            <Button data-testid="promote-cancel-button" disabled={moving} disabledReason={copy.moving} onClick={onClose}>
              {copy.cancel}
            </Button>
            <Button
              variant="primary"
              data-testid="promote-submit-button"
              loading={moving}
              disabled={!gate.allowed || !sandbox || (timedJobs.reason !== null && !moving)}
              disabledReason={roleReason ?? (sandbox ? (timedJobs.reason ?? "") : copy.noSandbox)}
              onClick={() => void move()}
            >
              {copy.move}
            </Button>
          </>
        )
      }
    >
      <div data-testid="promote-sheet" data-state={state} className="flex min-w-0 flex-col gap-6">
        {failure ? (
          <Callout variant="danger" title={copy.failed} {...(failure.details ? { details: failure.details } : {})}>
            {failure.text}
          </Callout>
        ) : null}
        {moved ? (
          <>
            <Callout variant="success" title={copy.movedTitle}>
              <span data-testid="promote-result">
                {claim === "reused" ? `${copy.reused} ` : claim === "rebuilt" ? `${copy.rebuilt} ` : ""}
                {copy.removed[removed]}
                {moved.notRecorded ? ` ${DONE_NOT_RECORDED}` : ""}
              </span>
            </Callout>
            <SheetSection title={copy.buildTitle}>
              <dl className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-3 py-2 type-caption">
                <Fact label={copy.sandboxBuild} testId="promoted-sandbox-build-hash" mono value={moved.sandboxBuildHash} />
                <Fact label={copy.accountBuild} testId="promoted-byoc-build-hash" mono value={moved.byocBuildHash} />
                <Fact label={copy.sandboxRemoved} testId="promoted-old-sandbox-destroyed" value={copy.removedWord[removed]} />
                {moved.url ? <Fact label={copy.url} testId="promoted-url" mono value={moved.url} /> : null}
              </dl>
            </SheetSection>
          </>
        ) : (
          <SheetSection title={copy.accountTitle}>
            {typeof sandbox?.deployedRev === "number" ? (
              <p data-testid="promote-moves" className="type-body text-text-secondary">
                {copy.moves(sandbox.deployedRev)}
              </p>
            ) : null}
            <Field label={copy.token} helper={copy.tokenHelper} {...(roleReason ? { disabledReason: roleReason } : {})}>
              <Input
                mono
                type="password"
                data-testid="promote-token-input"
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </Field>
            <Field label={copy.accountId} helper={copy.accountIdHelper} {...(roleReason ? { disabledReason: roleReason } : {})}>
              <Input
                mono
                data-testid="promote-account-id-input"
                autoComplete="off"
                spellCheck={false}
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
              />
            </Field>
            <Field label={copy.accountName} helper={copy.accountNameHelper} {...(roleReason ? { disabledReason: roleReason } : {})}>
              <Input data-testid="promote-account-name-input" autoComplete="off" value={accountName} onChange={(event) => setAccountName(event.target.value)} />
            </Field>
          </SheetSection>
        )}
        {moved ? null : (
          <TimedJobsConfirm
            question={timedJobs}
            title={TIMED_JOBS_COPY.titles.move}
            where={environmentName("preview")}
            {...(moving ? { disabledReason: copy.moving } : {})}
          />
        )}
      </div>
    </Sheet>
  );
}

/** One line of the result: a muted label, then the value. */
function Fact({ label, value, testId, mono = false }: { label: string; value: string; testId: string; mono?: boolean }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4">
      <dt className="shrink-0 text-text-muted">{label}</dt>
      <dd data-testid={testId} className={mono ? "min-w-0 truncate type-mono text-text-primary" : "min-w-0 truncate text-text-primary"}>
        {value}
      </dd>
    </div>
  );
}
