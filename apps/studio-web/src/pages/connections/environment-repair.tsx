import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import { describeError, errorCodeOf } from "../../copy/errors.ts";
import { environmentName } from "../../copy/deploys.ts";
import { useEnvironmentRepair, useRepairEnvironments } from "../../data/environment-repair.ts";
import { useCan } from "../../data/permissions.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Dialog } from "../../ui/dialog.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { toast } from "../../ui/toast.tsx";

// Story 14.30 (component-specs 12, 15; AD-10, AD-13): deploy settings that are recorded under another organization. Studio
// uses none of them, and the project can't be connected until an owner removes them. The Connections page says so in the
// Cloudflare account section, and the Connect Cloudflare sheet where connecting was refused; both open the one dialog,
// which names what is lost and what stays before anything is removed.

const COPY = CONNECTIONS_COPY.repair;

/** The way into the dialog. Someone who may not remove the settings reads who can. */
export function EnvironmentRepairButton({ onOpen }: { onOpen: () => void }) {
  const gate = useCan("repair_environments");
  if (!gate.allowed) return <p data-testid="environment-repair-reason">{gate.reason}</p>;
  return (
    <Button size="dense" data-testid="environment-repair-open" onClick={onOpen} className="self-start">
      {COPY.open}
    </Button>
  );
}

export function EnvironmentRepairNotice({ environments, onOpen }: { environments: ReadonlyArray<"preview" | "production">; onOpen: () => void }) {
  if (environments.length === 0) return null;
  return (
    <div data-testid="environment-repair-notice">
      <Callout variant="warn" title={COPY.noticeTitle(environments.map(environmentName))}>
        <div className="flex min-w-0 flex-col gap-2">
          <p>{COPY.noticeBody}</p>
          <EnvironmentRepairButton onOpen={onOpen} />
        </div>
      </Callout>
    </div>
  );
}

function Consequences({ title, items, testId }: { title: string; items: readonly string[]; testId: string }) {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-1">
      <h3 className="type-label text-text-primary">{title}</h3>
      <ul className="flex min-w-0 list-disc flex-col gap-1 pl-4 type-body text-text-secondary">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function EnvironmentRepairDialog({ projectId, onClose }: { projectId: string | null; onClose: () => void }) {
  const gate = useCan("repair_environments");
  const review = useEnvironmentRepair(projectId, gate.allowed);
  const repair = useRepairEnvironments(projectId);
  const found = review.data?.needed && !review.isError ? review.data : null;
  const failure = repair.isError ? describeError(repair.error) : null;
  const loadFailure = review.isError ? describeError(review.error) : null;
  // A review that is being asked again is not confirmed: what it names may have changed.
  const waiting = review.isFetching ? COPY.loading : null;

  const confirm = () => {
    if (!gate.allowed || !found || waiting || repair.isPending) return;
    repair.mutate(found, {
      onSuccess: () => {
        toast(COPY.done);
        onClose();
      },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !repair.isPending) onClose();
      }}
      title={COPY.title}
      description={found ? COPY.description(found.environments.map(environmentName)) : undefined}
      footer={
        <>
          <Button onClick={onClose} disabled={repair.isPending} disabledReason={repair.isPending ? COPY.removing : ""}>
            {found ? CONNECTIONS_COPY.cancel : COPY.close}
          </Button>
          {found && gate.allowed ? (
            <Button
              variant="danger"
              data-testid="environment-repair-confirm"
              loading={repair.isPending}
              disabled={waiting !== null}
              disabledReason={waiting ?? ""}
              onClick={confirm}
            >
              {COPY.confirm}
            </Button>
          ) : null}
        </>
      }
    >
      <div data-testid="environment-repair-dialog" className="flex min-w-0 flex-col gap-4">
        {!gate.allowed ? <p className="type-body text-text-secondary">{gate.reason}</p> : null}
        {gate.allowed && review.isPending ? (
          <Loading label={COPY.loading}>
            <Skeleton className="w-full" />
            <Skeleton className="w-full" />
          </Loading>
        ) : null}
        {loadFailure ? (
          <ErrorState
            sentence={loadFailure.text}
            onRetry={() => void review.refetch()}
            retrying={review.isFetching}
            {...(loadFailure.details ? { details: loadFailure.details } : {})}
          />
        ) : null}
        {review.data && !review.data.needed && !review.isError ? <p className="type-body text-text-secondary">{COPY.notNeeded}</p> : null}
        {found ? (
          <>
            <Consequences testId="environment-repair-lost" title={COPY.lost} items={found.lost} />
            <Consequences testId="environment-repair-kept" title={COPY.kept} items={found.kept} />
          </>
        ) : null}
        {failure ? (
          <div role="alert">
            <Callout
              variant="danger"
              title={errorCodeOf(repair.error) === "REQUEST_FAILED" ? COPY.unknown : COPY.failed}
              {...(failure.details ? { details: failure.details } : {})}
            >
              {failure.text}
            </Callout>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
