import { useId, useRef } from "react";
import type { IntegrationImportPreview } from "../../api.ts";
import { IMPORT_API_COPY } from "../../copy/bricks.ts";
import { codeAsWords } from "../../copy/errors.ts";
import { Callout } from "../../ui/callout.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { FOCUS_RING, cn } from "../../ui/lib/utils.ts";
import { RadioGroup } from "../../ui/radio-group.tsx";
import { SheetSection } from "../../ui/sheet.tsx";
import { Tag } from "../../ui/tag.tsx";

// Story 10.6: the import sheet's three step bodies (import-sheet.tsx owns the state, the preview runs and the footer).

/**
 * What step 1 holds. A chosen file is kept by name and size at once, then its text once read; a file over the cap is
 * never read.
 */
export interface ImportSourceInput {
  mode: "url" | "file";
  url: string;
  file: { name: string; size: number; text: string | null; status: "reading" | "ready" | "too-large" | "unreadable" } | null;
  app: string;
  baseUrl: string;
}

/** The server's cap on an uploaded spec (apps/studio-api/src/integration-import.ts IMPORT_SPEC_MAX_BYTES). */
export const SPEC_MAX_BYTES = 2 * 1024 * 1024;

export function SourceStep({
  value,
  onChange,
  busyReason,
}: {
  value: ImportSourceInput;
  onChange: (patch: Partial<ImportSourceInput>) => void;
  /** Why step 1 can't change now (a preview is being asked for): every field is disabled, the reason said once. */
  busyReason: string | null;
}) {
  const fileId = useId();
  const groupId = useId();
  const reasonId = busyReason ? `${groupId}-reason` : undefined;
  // The file the person chose last: a read that finishes for an earlier one is ignored.
  const chosen = useRef<File | null>(null);
  const choose = async (f: File | undefined) => {
    chosen.current = f ?? null;
    if (!f) return onChange({ file: null });
    const base = { name: f.name, size: f.size, text: null };
    if (f.size > SPEC_MAX_BYTES) return onChange({ file: { ...base, status: "too-large" } });
    onChange({ file: { ...base, status: "reading" } });
    try {
      const text = await f.text();
      if (chosen.current === f) onChange({ file: { ...base, text, status: "ready" } });
    } catch {
      if (chosen.current === f) onChange({ file: { ...base, status: "unreadable" } });
    }
  };
  const fileNote = !value.file
    ? IMPORT_API_COPY.fileHelper
    : value.file.status === "reading"
      ? IMPORT_API_COPY.fileReading
      : value.file.status === "unreadable"
        ? `${IMPORT_API_COPY.fileUnreadable.sentence} ${IMPORT_API_COPY.fileUnreadable.fix}`
        : IMPORT_API_COPY.fileChosen(value.file.name);
  return (
    <div data-testid="import-api-source" className="flex min-w-0 flex-col gap-4">
      <RadioGroup
        id={groupId}
        label={IMPORT_API_COPY.sourceKind}
        orientation="horizontal"
        {...(busyReason ? { disabledReason: busyReason } : {})}
        value={value.mode}
        onValueChange={(mode) => onChange({ mode: mode === "file" ? "file" : "url" })}
        options={[
          { value: "url", label: IMPORT_API_COPY.sourceUrl },
          { value: "file", label: IMPORT_API_COPY.sourceFile },
        ]}
      />
      {value.mode === "url" ? (
        <Field label={IMPORT_API_COPY.urlLabel} helper={IMPORT_API_COPY.urlHelper} {...disabledBy(busyReason, reasonId)}>
          <Input
            type="url"
            mono
            value={value.url}
            onChange={(e) => onChange({ url: e.target.value })}
            placeholder="https://api.example.com/openapi.json"
            data-testid="import-api-url"
          />
        </Field>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={fileId} className="type-label text-text-primary">
            {IMPORT_API_COPY.fileLabel}
          </label>
          <input
            id={fileId}
            type="file"
            accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml"
            aria-describedby={[`${fileId}-helper`, reasonId].filter(Boolean).join(" ")}
            disabled={Boolean(busyReason)}
            data-testid="import-api-file"
            onChange={(e) => void choose(e.target.files?.[0])}
            className={cn("block w-full min-w-0 rounded type-body text-text-secondary", FOCUS_RING)}
          />
          <p id={`${fileId}-helper`} data-testid="import-api-file-note" aria-live="polite" className="type-caption text-text-secondary">
            {fileNote}
          </p>
        </div>
      )}
      <Field label={IMPORT_API_COPY.appLabel} helper={IMPORT_API_COPY.appHelper} {...disabledBy(busyReason, reasonId)}>
        <Input mono value={value.app} onChange={(e) => onChange({ app: e.target.value })} placeholder="my-api" data-testid="import-api-app" />
      </Field>
      <Field label={IMPORT_API_COPY.baseUrlLabel} helper={IMPORT_API_COPY.baseUrlHelper} {...disabledBy(busyReason, reasonId)}>
        <Input
          type="url"
          mono
          value={value.baseUrl}
          onChange={(e) => onChange({ baseUrl: e.target.value })}
          placeholder="https://api.example.com/v1"
          data-testid="import-api-base-url"
        />
      </Field>
    </div>
  );
}

/** A Field disabled with the reason the source group already shows. */
function disabledBy(reason: string | null, reasonId: string | undefined) {
  return reason && reasonId ? { disabledReason: reason, reasonId } : {};
}

export function ChooseStep({
  preview,
  selected,
  onSelectedChange,
  max,
  busyReason,
}: {
  preview: IntegrationImportPreview;
  selected: string[];
  onSelectedChange: (next: string[]) => void;
  max: number;
  /** Why the selection can't change now (its review is being previewed); said once, by the count line. */
  busyReason: string | null;
}) {
  const countId = useId();
  const atCap = selected.length >= max;
  const cap = IMPORT_API_COPY.cap(preview.cap.total, max);
  const toggle = (id: string, on: boolean) => {
    if (busyReason) return;
    if (on && !selected.includes(id) && selected.length < max) onSelectedChange([...selected, id]);
    if (!on) onSelectedChange(selected.filter((x) => x !== id));
  };
  return (
    <div data-testid="import-api-operations" className="flex min-w-0 flex-col gap-4">
      {preview.cap.capped ? (
        <div data-testid="import-api-cap">
          <Callout variant="warn" title={cap.sentence}>
            {cap.fix}
          </Callout>
        </div>
      ) : null}
      <SheetSection title={IMPORT_API_COPY.operationsTitle}>
        <p id={countId} data-testid="import-api-count" aria-live="polite" className="type-body text-text-secondary">
          {IMPORT_API_COPY.operationsCount(selected.length, max, preview.cap.total)}
          {busyReason ? ` ${busyReason}` : atCap ? ` ${IMPORT_API_COPY.atCap(max)}` : ""}
        </p>
        <ul className="flex min-w-0 flex-col gap-3">
          {preview.operations.map((op) => {
            const checked = selected.includes(op.operationId);
            return (
              <li key={op.operationId} data-testid={`import-api-op-${op.operationId}`} className="flex min-w-0 items-start justify-between gap-3">
                <Checkbox
                  label={op.label || op.operationId}
                  description={
                    <span className="type-mono">
                      {op.method} {op.path}
                    </span>
                  }
                  checked={checked}
                  onCheckedChange={(on) => toggle(op.operationId, on)}
                  {...(busyReason
                    ? { disabledReason: busyReason, disabledReasonId: countId }
                    : !checked && atCap
                      ? { disabledReason: IMPORT_API_COPY.atCap(max), disabledReasonId: countId }
                      : {})}
                  className="min-w-0"
                />
                <span className="flex shrink-0 items-center gap-2">
                  {op.losses > 0 ? <span className="type-caption text-text-secondary">{IMPORT_API_COPY.losses(op.losses)}</span> : null}
                  {op.blocking ? (
                    <span data-testid={`import-api-blocking-${op.operationId}`}>
                      <Tag status="danger">{IMPORT_API_COPY.blockingTag}</Tag>
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      </SheetSection>
    </div>
  );
}

const STATUSES = ["mapped", "normalized", "curated", "approximated", "unsupported"] as const;

export function ReviewStep({
  app,
  preview,
  selectedCount,
  acknowledged,
  onAcknowledgedChange,
}: {
  /** The app id the review's preview was made for: its steps become int:<app>.<operation>. */
  app: string;
  preview: IntegrationImportPreview;
  selectedCount: number;
  acknowledged: boolean;
  onAcknowledgedChange: (next: boolean) => void;
}) {
  const labelOf = (op: string | null) => (op ? (preview.operations.find((o) => o.operationId === op)?.label ?? op) : IMPORT_API_COPY.wholeSpec);
  const facts: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: IMPORT_API_COPY.appLabel, value: app, mono: true },
    { label: IMPORT_API_COPY.format, value: IMPORT_API_COPY.formats[preview.format] ?? preview.format },
    { label: IMPORT_API_COPY.baseUrl, value: preview.baseUrl, mono: true },
    { label: IMPORT_API_COPY.signIn, value: preview.authType },
    { label: IMPORT_API_COPY.operations, value: String(selectedCount) },
  ];
  return (
    <div data-testid="import-api-report" className="flex min-w-0 flex-col gap-6">
      <SheetSection title={IMPORT_API_COPY.whatTitle}>
        <dl className="grid min-w-0 grid-cols-3 gap-x-4 gap-y-2">
          {facts.map((f) => (
            <div key={f.label} className="contents">
              <dt className="type-caption text-text-muted">{f.label}</dt>
              <dd className={cn("col-span-2 min-w-0 break-all text-text-primary", f.mono ? "type-mono" : "type-body")}>{f.value}</dd>
            </div>
          ))}
        </dl>
      </SheetSection>
      <SheetSection title={IMPORT_API_COPY.reportTitle}>
        <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
          {STATUSES.map((status) => (
            <li key={status} data-testid={`import-api-summary-${status}`} className="type-body text-text-secondary">
              {IMPORT_API_COPY.statuses[status]}: <span className="text-text-primary tabular-nums">{preview.report.summary[status] ?? 0}</span>
            </li>
          ))}
        </ul>
      </SheetSection>
      <SheetSection title={IMPORT_API_COPY.approximationsTitle}>
        {preview.acknowledgements.length === 0 ? (
          <p className="type-body text-text-secondary">{IMPORT_API_COPY.noApproximations}</p>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <ul data-testid="import-api-acknowledgements" className="flex min-w-0 flex-col gap-1">
              {preview.acknowledgements.map((a, i) => (
                <li key={`${a.code}-${a.pointer}-${i}`} className="type-body text-text-primary">
                  {labelOf(a.op)}: {codeAsWords(a.code)}{" "}
                  <span className="type-caption text-text-secondary">
                    ({a.status === "unsupported" ? IMPORT_API_COPY.unsupported : IMPORT_API_COPY.approximated})
                  </span>
                </li>
              ))}
            </ul>
            <details className="min-w-0 type-caption text-text-secondary">
              <summary className={cn("w-fit cursor-pointer rounded-xs select-none hover:text-text-primary", FOCUS_RING)}>{IMPORT_API_COPY.details}</summary>
              <code className="mt-2 block rounded elev-sunk px-2 py-1 type-mono break-all whitespace-pre-wrap">
                {preview.acknowledgements.map((a) => `${a.op ?? "-"} ${a.code} ${a.pointer}`).join("\n")}
              </code>
            </details>
            <div data-testid="import-api-acknowledge">
              <Checkbox label={IMPORT_API_COPY.acknowledge} checked={acknowledged} onCheckedChange={onAcknowledgedChange} />
            </div>
          </div>
        )}
      </SheetSection>
    </div>
  );
}
