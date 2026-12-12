import { useEffect, useRef, useState } from "react";
import type { DataBrowserColumnPayload } from "../../api.ts";
import { RECORDS_COPY } from "../../copy/data.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import type { SheetConfirm } from "../../ui/sheet.tsx";

// Story 10.8 (EXPERIENCE.md Data, Records; component-specs 12): adding or editing one record. The fields Studio sets
// (id, workspace, timestamps) are shown, never edited. Save asks an inline confirm naming the record, the fields that
// change and the workspace; the write is sent only from there. An edit sends only the fields the user changed, so a
// change someone else made meanwhile to another field survives; if the record changed since it was opened, Save says so
// first (naming any field both people changed) and "Use latest" puts the user's changes on top of the current values.

export type RecordRow = Record<string, unknown>;

/** The columns Studio sets on every record; the data browser never takes them from a form. */
const STUDIO_SET = new Set(["id", "workspace_id", "created_at", "updated_at"]);

function editableColumns(columns: readonly DataBrowserColumnPayload[]): DataBrowserColumnPayload[] {
  return columns.filter((c) => !c.readOnly && !STUDIO_SET.has(c.name));
}

export function isNumericColumn(column: Pick<DataBrowserColumnPayload, "type">): boolean {
  const type = column.type.toUpperCase();
  return type.includes("INT") || type.includes("NUM") || type.includes("REAL") || type.includes("FLOA") || type.includes("DOUB");
}

/** A cell's value as text in a field (null and undefined are empty). */
export function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Decimal digits only, with an optional sign and decimal point: no hex, no exponent, no spaces inside. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const INTEGER = /^[+-]?\d+$/;

function isIntegerColumn(column: Pick<DataBrowserColumnPayload, "type">): boolean {
  return column.type.toUpperCase().includes("INT");
}

/**
 * What a field's text sends. Numbers: decimal only; an integer past the safe range goes as its digits (a string), which
 * SQLite's INTEGER affinity stores exactly. A cleared field sends null. On insert, an empty field is left out (undefined)
 * so the column's default applies; on edit, an empty NOT NULL field is refused before anything is sent.
 */
export function fromText(column: DataBrowserColumnPayload, raw: string, mode: "insert" | "update"): unknown {
  const text = raw.trim();
  if (text === "") return mode === "insert" ? undefined : null;
  if (!isNumericColumn(column)) return raw;
  if (isIntegerColumn(column) && INTEGER.test(text) && !Number.isSafeInteger(Number(text))) return text.replace(/^\+/, "");
  return Number(text);
}

/** Why a field's text can't be sent, or nothing. */
export function fieldProblem(column: DataBrowserColumnPayload, raw: string, mode: "insert" | "update"): string | undefined {
  const text = raw.trim();
  if (text === "") return mode === "update" && column.notNull ? RECORDS_COPY.sheet.enterValue : undefined;
  if (!isNumericColumn(column)) return undefined;
  if (!DECIMAL.test(text)) return RECORDS_COPY.sheet.enterNumber(column.name);
  if (isIntegerColumn(column) && !INTEGER.test(text)) return RECORDS_COPY.sheet.enterWholeNumber(column.name);
  if (!isIntegerColumn(column) && !Number.isFinite(Number(text))) return RECORDS_COPY.sheet.tooLarge(column.name);
  return undefined;
}

export type RecordSheetMode = { kind: "add" } | { kind: "edit"; rowId: string; base: RecordRow };

export type RecordSave = { operation: "insert"; row: RecordRow } | { operation: "update"; rowId: string; patch: RecordRow; fields: string[] };

export interface RecordSheetProps {
  mode: RecordSheetMode;
  table: string;
  workspace: string;
  columns: readonly DataBrowserColumnPayload[];
  /** The record's current values, read again just before Save; null when it is gone, undefined when unknown. */
  readLatest?: () => Promise<RecordRow | null | undefined>;
  /** Why the record can't be changed here; the sheet then only shows it. */
  readOnlyReason: string | null;
  /** Another write is still saving. */
  busy: boolean;
  /** A write is being sent from this sheet. */
  saving: boolean;
  /** The refusal of the last save from this sheet: the copy's sentence, and the code for Details. */
  failure: { text: string; details: string | null } | null;
  onSave: (save: RecordSave) => void;
  onClose: () => void;
}

function draftOf(columns: readonly DataBrowserColumnPayload[], row: RecordRow | null): Record<string, string> {
  const draft: Record<string, string> = {};
  for (const column of editableColumns(columns)) draft[column.name] = row ? asText(row[column.name]) : "";
  return draft;
}

export function RecordSheet({ mode, table, workspace, columns, readLatest, readOnlyReason, busy, saving, failure, onSave, onClose }: RecordSheetProps) {
  const editable = editableColumns(columns);
  const [base, setBase] = useState<RecordRow | null>(mode.kind === "edit" ? mode.base : null);
  const [draft, setDraft] = useState<Record<string, string>>(() => draftOf(columns, mode.kind === "edit" ? mode.base : null));
  const [confirm, setConfirm] = useState<SheetConfirm | null>(null);
  // The latest values of a record that changed since it was opened, once the user has been told.
  const [changed, setChanged] = useState<RecordRow | null>(null);
  const [gone, setGone] = useState(false);
  const [checking, setChecking] = useState(false);
  const [showProblems, setShowProblems] = useState(false);

  const writeMode = mode.kind === "add" ? "insert" : "update";
  const changedFields = base ? editable.filter((c) => draft[c.name] !== asText(base[c.name])).map((c) => c.name) : [];
  // On edit only the changed fields are sent, so only they are checked; on insert every filled field is.
  const checked = mode.kind === "add" ? editable : editable.filter((c) => changedFields.includes(c.name));
  const problems = checked.map((c) => fieldProblem(c, draft[c.name] ?? "", writeMode)).filter((p): p is string => Boolean(p));
  // Fields both people changed: shown in the conflict note.
  const [bothChanged, setBothChanged] = useState<string[]>([]);

  // The confirm sends through the latest onSave (its checks read the current lock, environment and workspace).
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  // A lock that appears while the confirm is open takes the confirm away.
  useEffect(() => {
    if (readOnlyReason) setConfirm(null);
  }, [readOnlyReason]);

  const saveReason = readOnlyReason
    ? readOnlyReason
    : busy && !saving
      ? RECORDS_COPY.busy
      : mode.kind === "edit" && changedFields.length === 0
        ? RECORDS_COPY.sheet.nothingChanged
        : gone
          ? RECORDS_COPY.sheet.goneTitle
          : undefined;

  const askConfirm = (save: RecordSave) => {
    const title = save.operation === "insert" ? RECORDS_COPY.confirm.addTitle(table) : RECORDS_COPY.confirm.editTitle(save.rowId);
    const consequence =
      save.operation === "insert" ? RECORDS_COPY.confirm.addConsequence(workspace) : RECORDS_COPY.confirm.editConsequence(save.fields, workspace);
    setConfirm({
      title,
      consequence,
      confirmLabel: save.operation === "insert" ? RECORDS_COPY.confirm.addLabel : RECORDS_COPY.confirm.editLabel,
      onCancel: () => setConfirm(null),
      onConfirm: () => {
        setConfirm(null);
        onSaveRef.current(save);
      },
    });
  };

  const save = async () => {
    if (saveReason) return;
    if (problems.length > 0) {
      setShowProblems(true);
      return;
    }
    if (mode.kind === "add") {
      const row: RecordRow = {};
      for (const column of editable) {
        const value = fromText(column, draft[column.name] ?? "", "insert");
        if (value !== undefined) row[column.name] = value;
      }
      askConfirm({ operation: "insert", row });
      return;
    }
    // Concurrent edits: read the record again; if it changed since it was opened (and the user hasn't seen that change
    // yet), say so before anything is sent.
    if (readLatest) {
      setChecking(true);
      let latest: RecordRow | null | undefined;
      try {
        latest = await readLatest();
      } finally {
        setChecking(false);
      }
      if (latest === null) {
        setGone(true);
        return;
      }
      if (latest && base) {
        const differs = editable.some((c) => asText(latest[c.name]) !== asText(base[c.name]));
        const alreadyTold = changed !== null && editable.every((c) => asText(latest[c.name]) === asText(changed[c.name]));
        if (differs && !alreadyTold) {
          setChanged(latest);
          setBothChanged(changedFields.filter((name) => asText(latest[name]) !== asText(base[name])));
          return;
        }
      }
    }
    const patch: RecordRow = {};
    const byName = new Map(editable.map((c) => [c.name, c]));
    for (const name of changedFields) patch[name] = fromText(byName.get(name)!, draft[name] ?? "", "update");
    askConfirm({ operation: "update", rowId: mode.rowId, patch, fields: changedFields });
  };

  // The latest values, with the user's own changes put back on top of them.
  const useLatest = () => {
    if (!changed) return;
    const next = draftOf(columns, changed);
    for (const name of changedFields) next[name] = draft[name] ?? "";
    setBase(changed);
    setDraft(next);
    setChanged(null);
    setBothChanged([]);
  };

  const title = mode.kind === "add" ? RECORDS_COPY.sheet.addTitle(table) : RECORDS_COPY.sheet.editTitle(mode.rowId);
  const shownRow = mode.kind === "edit" ? (base ?? mode.base) : null;
  const studioSet = shownRow ? columns.filter((c) => !editable.includes(c)) : [];

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={title}
      description={RECORDS_COPY.sheet.description(workspace)}
      confirm={confirm}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving} disabledReason={RECORDS_COPY.busy}>
            {RECORDS_COPY.sheet.cancel}
          </Button>
          <Button
            variant="primary"
            data-testid="record-sheet-save"
            loading={saving || checking}
            onClick={() => void save()}
            disabled={Boolean(saveReason)}
            disabledReason={saveReason ?? ""}
          >
            {saving ? RECORDS_COPY.sheet.saving : RECORDS_COPY.sheet.save}
          </Button>
        </>
      }
    >
      {failure ? (
        <div role="alert" data-testid="record-sheet-error">
          <Callout variant="danger" title={RECORDS_COPY.sheet.failedTitle} details={failure.details ?? undefined}>
            {failure.text}
          </Callout>
        </div>
      ) : null}
      {gone ? (
        <div data-testid="record-sheet-gone">
          <Callout variant="warn" title={RECORDS_COPY.sheet.goneTitle} />
        </div>
      ) : changed ? (
        <div data-testid="record-sheet-changed">
          <Callout variant="warn" title={RECORDS_COPY.sheet.changedTitle} action={{ label: RECORDS_COPY.sheet.useLatest, onClick: useLatest }}>
            {RECORDS_COPY.sheet.changedBody}
            {bothChanged.length > 0 ? <span data-testid="record-sheet-both"> {RECORDS_COPY.sheet.bothChanged(bothChanged)}</span> : null}
          </Callout>
        </div>
      ) : null}
      <SheetSection title={RECORDS_COPY.sheet.fields}>
        <div className="flex min-w-0 flex-col gap-4">
          {editable.map((column) => {
            const problem = checked.includes(column) ? fieldProblem(column, draft[column.name] ?? "", writeMode) : undefined;
            return (
              <Field
                key={column.name}
                label={column.name}
                helper={column.type.toLowerCase()}
                error={problem}
                showError={showProblems}
                {...(readOnlyReason ? { disabledReason: readOnlyReason } : {})}
              >
                <Input
                  mono
                  inputMode={isNumericColumn(column) ? "decimal" : undefined}
                  data-testid={`record-field-${column.name}`}
                  value={draft[column.name] ?? ""}
                  onChange={(event) => setDraft((prev) => ({ ...prev, [column.name]: event.target.value }))}
                />
              </Field>
            );
          })}
        </div>
      </SheetSection>
      {studioSet.length > 0 && shownRow ? (
        <SheetSection title={RECORDS_COPY.sheet.keptByStudio}>
          <dl className="grid min-w-0 grid-cols-3 gap-x-4 gap-y-2">
            {studioSet.map((column) => (
              <div key={column.name} className="contents">
                <dt className="type-caption text-text-secondary">{column.name}</dt>
                <dd className="col-span-2 min-w-0 truncate type-mono text-text-primary">{asText(shownRow[column.name])}</dd>
              </div>
            ))}
          </dl>
        </SheetSection>
      ) : null}
    </Sheet>
  );
}
