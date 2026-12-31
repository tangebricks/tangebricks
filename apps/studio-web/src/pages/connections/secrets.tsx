import { ArrowsClockwiseIcon, CubeIcon, FlowArrowIcon, KeyIcon, PlusIcon, PulseIcon, TrashIcon } from "@phosphor-icons/react";
import { CONNECTIONS_COPY, STATUS_WORDS } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import type { Permission } from "../../data/permissions.ts";
import type { StudioSecretMetadata, StudioSecretUsedByTarget } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { relativeAge } from "../../copy/time.ts";
import { kindWord, typedSecretFace } from "./secret-face.ts";
import type { Face } from "./secret-face.ts";

// Story 11.10 (EXPERIENCE.md Connections; DESIGN.md: a status is a dot and a word): the secrets Studio keeps sealed. Each
// row shows the name and handle, the status ("Saved": Studio holds the value; nothing has signed in with it), the kind,
// the last 4 characters of a long value, when Studio last read the saved value back, and the bricks and steps that use it
// (each opens its brick or step). "Check the saved value", Rotate (Add value for a handle with no value yet) and Delete are
// offered to a role that may change secrets; a viewer sees the list and nothing that changes it.

interface SecretsRead {
  data?: StudioSecretMetadata[];
  isPending: boolean;
  isError: boolean;
  error: DescribedError | null;
  isFetching: boolean;
  refetch: () => void;
}

export interface SecretsSectionProps {
  read: SecretsRead;
  gate: Permission;
  now: number;
  /** A step's name, for its chip. */
  stepLabel: (nodeId: string, workflowId?: string) => string;
  /** The ref being tested, if one is. */
  testing: string | null;
  rowErrors: Record<string, DescribedError>;
  onAdd: () => void;
  onTest: (secret: StudioSecretMetadata) => void;
  onRotate: (secret: StudioSecretMetadata) => void;
  onDelete: (secret: StudioSecretMetadata) => void;
  onOpenTarget: (target: StudioSecretUsedByTarget) => void;
}

export function SecretsSection(props: SecretsSectionProps) {
  const { read, gate, onAdd } = props;
  const copy = CONNECTIONS_COPY.secrets;
  const rows = read.data ?? [];

  let body;
  if (read.isPending) {
    body = (
      <div className="rounded-md elev-sunk p-1">
        <Loading label={CONNECTIONS_COPY.loading.secrets}>
          <Skeleton shape="row-two-line" className="w-full" />
          <Skeleton shape="row-two-line" className="w-full" />
        </Loading>
      </div>
    );
  } else if (read.isError) {
    body = (
      <div className="rounded-md elev-sunk px-4 py-6">
        <ErrorState
          sentence={read.error?.text ?? ""}
          onRetry={read.refetch}
          retrying={read.isFetching}
          {...(read.error?.details ? { details: read.error.details } : {})}
        />
      </div>
    );
  } else if (rows.length === 0) {
    body = gate.allowed ? (
      <div className="rounded-md elev-sunk">
        <EmptyState title={copy.emptyTitle} body={copy.emptyBody} action={{ label: copy.add, icon: PlusIcon, onClick: onAdd }} />
      </div>
    ) : (
      <p className="type-body text-text-secondary">{copy.emptyViewer}</p>
    );
  } else {
    body = (
      <ul aria-label={copy.heading} className="flex min-w-0 flex-col divide-y divide-border-1 rounded-md elev-sunk">
        {rows.map((secret) => (
          <SecretRow key={secret.ref} secret={secret} {...props} />
        ))}
      </ul>
    );
  }

  return (
    <section aria-labelledby="connections-secrets-heading" data-testid="secrets-section" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="connections-secrets-heading" className="type-h2 text-text-primary">
            {copy.heading}
          </h2>
          <p className="type-body text-text-secondary">{copy.intro}</p>
        </div>
        {gate.allowed && !read.isError ? (
          <Button data-testid="add-secret-button" icon={PlusIcon} onClick={onAdd}>
            {copy.add}
          </Button>
        ) : null}
      </div>
      {body}
    </section>
  );
}

function SecretRow({
  secret,
  gate,
  now,
  stepLabel,
  testing,
  rowErrors,
  onTest,
  onRotate,
  onDelete,
  onOpenTarget,
}: SecretsSectionProps & { secret: StudioSecretMetadata }) {
  const copy = CONNECTIONS_COPY.secrets;
  const face: Face = secret.saveAgain ? { status: "warn", word: STATUS_WORDS.saveAgain } : typedSecretFace(secret.status);
  const missing = secret.status === "missing";
  const checked = relativeAge(secret.lastCheckedAt, now);
  const failure = rowErrors[secret.ref];
  return (
    <li data-testid={`secret-row-${secret.ref}`} className="flex min-w-0 flex-col gap-3 px-4 py-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <KeyIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
            <span className="truncate type-body text-text-primary">{secret.label || secret.ref}</span>
            <span className="truncate type-mono text-text-secondary">{secret.ref}</span>
            <span data-testid={`secret-status-${secret.ref}`} className="flex shrink-0">
              <Tag status={face.status}>{face.word}</Tag>
            </span>
          </div>
          <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 type-caption text-text-secondary">
            <span>{kindWord(secret.kind)}</span>
            {missing ? null : (
              <span data-testid={`secret-key-hint-${secret.ref}`} className="type-mono">
                {secret.keyHint}
              </span>
            )}
            {checked ? <span className="tabular-nums">{copy.valueRead(checked)}</span> : null}
          </p>
          {secret.saveAgain ? (
            <p data-testid={`secret-save-again-${secret.ref}`} className="type-caption text-text-secondary">
              {CONNECTIONS_COPY.saveAgain(secret.saveAgain)}
            </p>
          ) : null}
        </div>
        {gate.allowed ? (
          <div className="flex shrink-0 items-center gap-2">
            {missing ? null : (
              <Button size="dense" data-testid={`secret-test-${secret.ref}`} icon={PulseIcon} loading={testing === secret.ref} onClick={() => onTest(secret)}>
                {copy.test}
              </Button>
            )}
            <Button size="dense" data-testid={`secret-rotate-${secret.ref}`} icon={ArrowsClockwiseIcon} onClick={() => onRotate(secret)}>
              {missing ? copy.addValue : copy.rotate}
            </Button>
            {missing ? null : (
              <Button size="dense" variant="ghost" data-testid={`secret-delete-${secret.ref}`} icon={TrashIcon} onClick={() => onDelete(secret)}>
                {copy.delete}
              </Button>
            )}
          </div>
        ) : null}
      </div>
      <div data-testid={`secret-used-by-${secret.ref}`} className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="type-caption text-text-muted">{copy.usedBy}</span>
        {secret.usedBy.length === 0 ? (
          <span className="type-caption text-text-secondary">{copy.notUsed}</span>
        ) : (
          secret.usedBy.map((target) => (
            <Button
              key={`${target.targetKind}:${target.workflowId ?? ""}:${target.targetId}:${target.secretName}`}
              size="dense"
              variant="ghost"
              data-testid={`secret-used-by-target-${secret.ref}-${target.targetId}`}
              icon={target.targetKind === "brick" ? CubeIcon : FlowArrowIcon}
              tooltip={target.secretName}
              onClick={() => onOpenTarget(target)}
            >
              {target.targetKind === "brick" ? copy.brickChip(target.targetId) : copy.stepChip(stepLabel(target.targetId, target.workflowId))}
            </Button>
          ))
        )}
      </div>
      {failure ? (
        <div role="alert" data-testid={`secret-error-${secret.ref}`}>
          <Callout variant="danger" title={copy.testFailed} {...(failure.details ? { details: failure.details } : {})}>
            {failure.text}
          </Callout>
        </div>
      ) : null}
    </li>
  );
}
