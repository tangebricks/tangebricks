import { useMemo, useState } from "react";
import { FIELDS_COPY } from "../../copy/data.ts";
import { describeError } from "../../copy/errors.ts";
import { useCan } from "../../data/permissions.ts";
import { canvasLock, useStudioStore } from "../../store.ts";
import { computeBrickEnablePreview, getReservedEntityRoutePrefixes } from "../../types.ts";
import type { EntityField } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { turnOnOps } from "../_shared/turn-on.ts";
import { TypeSettings } from "./field-sheet.tsx";
import { fieldProblems, fieldsLockReason, normalizeField, tableNameProblem } from "./fields.ts";
import { DATA_TABLES_BRICK } from "./tables.ts";

// Story 10.9 (EXPERIENCE.md Data; R9, R13): a new data table, from the Data page's "New table". A table needs a name
// and at least one field, so the sheet asks for both; the rest are added under Fields. When the Data tables brick is
// off, creating the table turns it on (with the bricks it needs) in the same batch: one revision, one undo. AD-13: the
// page asks the role before opening it, and the sheet asks again before sending.

export interface NewTableSheetProps {
  onClose: () => void;
  /** The table was created; the page opens it. */
  onCreated: (table: string) => void;
}

export function NewTableSheet({ onClose, onCreated }: NewTableSheetProps) {
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const environment = useStudioStore((s) => s.view.environment);
  const isMutating = useStudioStore((s) => s.isMutating);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const commitOps = useStudioStore((s) => s.commitOps);
  const setMutationError = useStudioStore((s) => s.setMutationError);
  const canvas = useStudioStore((s) => canvasLock(s));
  const edit = useCan("edit_blueprint");

  const [name, setName] = useState("");
  const [field, setField] = useState<EntityField>({ name: "title", type: "text", required: true, maxLength: 500 });
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ text: string; details: string | null } | null>(null);

  const tables = useMemo(() => (projectState?.entities ?? []).map((e) => e.name), [projectState?.entities]);
  const reserved = useMemo(() => getReservedEntityRoutePrefixes(catalog), [catalog]);
  const brickOn = (projectState?.bricks ?? []).some((b) => b.id === DATA_TABLES_BRICK);

  const lock = fieldsLockReason({ environment, edit, canvas });
  const blocked = lock ?? (isMutating && !saving ? FIELDS_COPY.busy : null);
  const nameProblem = tableNameProblem(name, tables, reserved);
  const problems = fieldProblems(normalizeField(field), []);
  const firstProblem = nameProblem ?? problems.name ?? problems.values ?? problems.currencies ?? problems.relation;
  const reason = blocked ?? firstProblem ?? null;
  const disabled = blocked ? { disabledReason: blocked } : {};

  const create = async () => {
    setTried(true);
    if (reason || saving) return;
    // The send site asks again, with the values of now.
    const now = useStudioStore.getState();
    const nowLock = fieldsLockReason({ environment: now.view.environment, edit, canvas: canvasLock(now) });
    if (nowLock || now.isMutating) {
      setFailure({ text: nowLock ?? FIELDS_COPY.busy, details: null });
      return;
    }
    const table = name.trim();
    const stamp = Date.now();
    const addTable = {
      opId: `add-entity-${table}-${stamp}`,
      type: "add_entity",
      entity: { name: table, workspaceScoped: true, fields: [normalizeField(field)] },
    };
    const preview = brickOn ? null : computeBrickEnablePreview(DATA_TABLES_BRICK, projectState, catalog);
    const ops = preview ? turnOnOps(preview, projectState, [addTable], stamp) : [addTable];
    setFailure(null);
    setSaving(true);
    const res = await commitOps(ops, FIELDS_COPY.summary.newTable(table), { baseRevision: currentRevision, onStale: "refresh" });
    setSaving(false);
    if (res.ok) {
      onCreated(table);
      return;
    }
    // The sheet shows its own error, not the page's banner.
    setMutationError(null);
    setFailure(res.stale ? { text: FIELDS_COPY.staleBody, details: null } : describeError(Object.assign(new Error(res.error), { code: res.code })));
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={FIELDS_COPY.newTable.title}
      description={FIELDS_COPY.newTable.description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving} disabledReason={FIELDS_COPY.busy}>
            {FIELDS_COPY.newTable.cancel}
          </Button>
          <Button
            variant="primary"
            data-testid="new-table-create"
            loading={saving}
            onClick={() => void create()}
            disabled={Boolean(blocked) || (tried && Boolean(reason))}
            disabledReason={reason ?? ""}
          >
            {FIELDS_COPY.newTable.create}
          </Button>
        </>
      }
    >
      <div data-testid="new-table-sheet" className="contents">
        {failure ? (
          <div role="alert" data-testid="new-table-error">
            <Callout variant="danger" title={FIELDS_COPY.failedTitle} details={failure.details ?? undefined}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        {!brickOn ? (
          <div data-testid="new-table-brick-off">
            <Callout variant="info" title={FIELDS_COPY.newTable.brickOffTitle}>
              {FIELDS_COPY.newTable.brickOffBody}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={FIELDS_COPY.newTable.name}>
          <Field label={FIELDS_COPY.newTable.name} helper={FIELDS_COPY.newTable.nameHelper} error={nameProblem} showError={tried} {...disabled}>
            <Input mono autoComplete="off" spellCheck={false} data-testid="new-table-name" value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
        </SheetSection>
        <SheetSection title={FIELDS_COPY.newTable.firstField}>
          <div className="flex min-w-0 flex-col gap-4">
            <p className="type-body text-text-secondary">{FIELDS_COPY.newTable.firstFieldHelper}</p>
            <Field label={FIELDS_COPY.sheet.name} helper={FIELDS_COPY.sheet.nameHelper} error={problems.name} showError={tried} {...disabled}>
              <Input
                mono
                autoComplete="off"
                spellCheck={false}
                data-testid="new-table-field-name"
                value={field.name}
                onChange={(event) => setField((prev) => ({ ...prev, name: event.target.value }))}
              />
            </Field>
            <TypeSettings field={field} onChange={setField} tables={tables} problems={problems} showError={tried} disabledReason={blocked} />
            <Checkbox
              label={FIELDS_COPY.sheet.required}
              description={FIELDS_COPY.sheet.requiredHelp}
              checked={Boolean(field.required)}
              onCheckedChange={(on) => setField((prev) => ({ ...prev, required: on }))}
              {...disabled}
            />
          </div>
        </SheetSection>
      </div>
    </Sheet>
  );
}
