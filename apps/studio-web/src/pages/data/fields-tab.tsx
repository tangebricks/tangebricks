import { ArrowDownIcon, ArrowUpIcon, ListIcon, PencilSimpleIcon, PlusIcon, PuzzlePieceIcon, TrashIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { DATA_COPY, FIELDS_COPY } from "../../copy/data.ts";
import { describeError } from "../../copy/errors.ts";
import { useCan } from "../../data/permissions.ts";
import { canvasLock, useStudioStore } from "../../store.ts";
import type { EntityDefinition, EntityField } from "../../types.ts";
import { Callout } from "../../ui/callout.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableAction, TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import { TruncatedText } from "../../ui/truncated-text.tsx";
import { FieldSheet, ImpactText } from "./field-sheet.tsx";
import type { FieldSheetMode } from "./field-sheet.tsx";
import { MAX_FIELDS, affectedWorkflows, blankField, fieldDetails, fieldsLockReason, moveField, tablesLinkingTo, updateFieldsOp } from "./fields.ts";
import type { DataTableEntry } from "./tables.ts";

// Story 10.9 (EXPERIENCE.md Data, Fields; component-specs 10, 12; AD-10, AD-13; R9, R13): a table's fields. The ui
// Table lists them in order (name, type with its one-line explanation, required, details in words); "+ Add field" (at
// most 30) and a ⋯ menu per field (Edit, Move up, Move down, Remove field) change them, and Remove table removes the
// table. Each save is one commitOps batch on the revision shown (a stale base refreshes and says so): one revision, one
// Ctrl+Z. Removing a field or the table, and renaming or retyping a field, name the data lost and the workflows
// affected, and wait for the name to be typed. Viewers, Production, a replay, a comparison and a proposal preview see
// the lock and the reason; while a change saves, every edit says "Another change is still saving.". The table's routes,
// what uses it and its SQL are on the API tab (story 10.10).

export interface FieldsTabProps {
  table: DataTableEntry;
  /** The blueprint's table (while comparing, the compared state's). */
  entity?: EntityDefinition;
  /** The table was just created here: the tab says so. */
  saved?: boolean;
  onOpenBrick: (brickId: string) => void;
  onOpenRecords: () => void;
  /** The table was removed; the page selects another. */
  onTableRemoved: (table: string) => void;
}

export function FieldsTab({ table, entity, saved, onOpenBrick, onOpenRecords, onTableRemoved }: FieldsTabProps) {
  const source = table.source;
  if (source.kind === "blueprint" && entity) {
    return <FieldsEditor entity={entity} saved={saved ?? false} onTableRemoved={onTableRemoved} />;
  }
  if (source.kind === "brick" || source.kind === "ledger") {
    return (
      <div data-testid="data-fields-brick" className="rounded-md elev-1">
        <EmptyState
          title={DATA_COPY.brickFields(source.brickName)}
          body={DATA_COPY.brickFieldsBody}
          action={{ label: DATA_COPY.openBrick, icon: PuzzlePieceIcon, onClick: () => onOpenBrick(source.brickId) }}
        />
      </div>
    );
  }
  return (
    <div data-testid="data-fields-unknown" className="rounded-md elev-1">
      <EmptyState
        title={DATA_COPY.unknownFields}
        body={DATA_COPY.unknownFieldsBody}
        action={{ label: DATA_COPY.openRecords, icon: ListIcon, onClick: onOpenRecords }}
      />
    </div>
  );
}

type Failure = { text: string; details: string | null };

/** A refused commit in the copy's words, with the code under Details. */
function refusal(res: { error: string; code?: string }): Failure {
  const described = describeError(Object.assign(new Error(res.error), res.code ? { code: res.code } : {}));
  return { text: described.text, details: described.details };
}

/** Two fields alike in every setting, whatever order their keys were written in. */
function sameField(a: EntityField, b: EntityField): boolean {
  const canonical = (f: EntityField) => JSON.stringify(Object.fromEntries(Object.entries(f).sort(([x], [y]) => (x < y ? -1 : 1))));
  return canonical(a) === canonical(b);
}

function FieldsEditor({ entity, saved, onTableRemoved }: { entity: EntityDefinition; saved: boolean; onTableRemoved: (table: string) => void }) {
  const projectState = useStudioStore((s) => s.projectState);
  const environment = useStudioStore((s) => s.view.environment);
  const isMutating = useStudioStore((s) => s.isMutating);
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const commitOps = useStudioStore((s) => s.commitOps);
  const setMutationError = useStudioStore((s) => s.setMutationError);
  const canvas = useStudioStore((s) => canvasLock(s));
  const edit = useCan("edit_blueprint");

  const name = entity.name;
  const fields = entity.fields;
  const workflows = projectState?.workflows ?? [];
  // A relation can link to any table, this one included (a parent record, a manager).
  const tables = (projectState?.entities ?? []).map((e) => e.name);
  const linkedFrom = tablesLinkingTo(projectState?.entities ?? [], name);

  const lock = fieldsLockReason({ environment, edit, canvas });
  // True only while this tab's own commit is in flight; another change saving disables the edits instead.
  const [saving, setSaving] = useState(false);
  // This tab's own save shows its spinner, not "another change".
  const busyReason = isMutating && !saving ? FIELDS_COPY.busy : undefined;
  const blocked = lock ?? busyReason ?? null;

  const [sheet, setSheet] = useState<FieldSheetMode | null>(null);
  // The revision the open sheet was opened on: its save is sent on it, so a change made meanwhile (another tab, an
  // agent) is refused as stale instead of being overwritten.
  const [sheetBase, setSheetBase] = useState(0);
  // Bumped when a stale save restarts the open sheet from the latest field (a new draft).
  const [sheetRound, setSheetRound] = useState(0);
  const [sheetFailure, setSheetFailure] = useState<Failure | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removingTable, setRemovingTable] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [stale, setStale] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  /** Focus "Add field" (after the row that opened a removal is gone). */
  const focusAdd = () => {
    const add = Array.from(root.current?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent === FIELDS_COPY.addField);
    add?.focus();
  };

  /**
   * Sends one batch built from the table as it is now (`build` gets the latest fields), on the revision it was built
   * from. The send site asks again: the role, the environment, a lock, and a change still saving.
   */
  const commit = async (
    build: (latest: EntityDefinition) => Array<Record<string, unknown>> | null,
    summary: string,
    onFailure: (failure: Failure) => void,
    baseRevision?: number,
  ): Promise<"ok" | "stale" | "failed"> => {
    const now = useStudioStore.getState();
    const nowLock = fieldsLockReason({ environment: now.view.environment, edit, canvas: canvasLock(now) });
    if (nowLock || now.isMutating) {
      onFailure({ text: nowLock ?? FIELDS_COPY.busy, details: null });
      return "failed";
    }
    const latest = (now.projectState?.entities ?? []).find((e) => e.name === name);
    const ops = latest ? build(latest) : null;
    if (!ops) {
      setStale(true);
      return "stale";
    }
    setFailure(null);
    setStale(false);
    setSaving(true);
    const res = await commitOps(ops, summary, { baseRevision: baseRevision ?? now.currentRevision, onStale: "refresh" });
    setSaving(false);
    if (res.ok) return "ok";
    // The tab shows its own error, not the page's banner.
    setMutationError(null);
    if (res.stale) {
      setStale(true);
      return "stale";
    }
    onFailure(refusal(res));
    return "failed";
  };

  // AD-13: each sheet and confirm asks again where it opens.
  const openSheet = (mode: FieldSheetMode) => {
    if (mode.kind === "add" && (blocked || fields.length >= MAX_FIELDS)) return;
    setSheetFailure(null);
    setFailure(null);
    setStale(false);
    setSheetBase(useStudioStore.getState().currentRevision);
    setSheet(mode);
  };

  const saveField = async (field: EntityField) => {
    if (!sheet) return;
    const mode = sheet;
    setSheetFailure(null);
    const done = await commit(
      (latest) => {
        if (mode.kind === "add") return [updateFieldsOp(latest, [...latest.fields, field])];
        // The field by its saved name, wherever it is now; gone or changed means the table changed meanwhile.
        const at = latest.fields.findIndex((f) => f.name === mode.field.name);
        if (at < 0 || !sameField(latest.fields[at]!, mode.field)) return null;
        return [
          updateFieldsOp(
            latest,
            latest.fields.map((f, i) => (i === at ? field : f)),
          ),
        ];
      },
      mode.kind === "add" ? FIELDS_COPY.summary.add(name, field.name) : FIELDS_COPY.summary.edit(name, mode.field.name),
      setSheetFailure,
      sheetBase,
    );
    if (done === "ok") {
      setSheet(null);
      return;
    }
    if (done !== "stale") return;
    // The sheet stays open, starting again from the field as it is now (a draft built on the old one would put its old
    // settings back), with the "table changed" notice; its next save goes on the revision shown now.
    const now = useStudioStore.getState();
    setSheetBase(now.currentRevision);
    setSheetRound((n) => n + 1);
    if (mode.kind === "edit") {
      const current = now.projectState?.entities.find((e) => e.name === name)?.fields.find((f) => f.name === mode.field.name);
      if (current) setSheet({ kind: "edit", field: current });
    }
  };

  const move = (fieldName: string, by: -1 | 1) => {
    if (blocked) return;
    void commit(
      (latest) => {
        const at = latest.fields.findIndex((f) => f.name === fieldName);
        return at < 0 ? null : [updateFieldsOp(latest, moveField(latest.fields, at, by))];
      },
      FIELDS_COPY.summary.move(name, fieldName),
      setFailure,
    );
  };

  const removeField = async (fieldName: string) => {
    const done = await commit(
      (latest) => {
        const rest = latest.fields.filter((f) => f.name !== fieldName);
        return rest.length === latest.fields.length || rest.length === 0 ? null : [updateFieldsOp(latest, rest)];
      },
      FIELDS_COPY.summary.remove(name, fieldName),
      setFailure,
    );
    if (done === "ok") focusAdd();
  };

  const removeTable = async () => {
    const done = await commit(
      () => [{ opId: `remove-entity-${name}-${Date.now()}`, type: "remove_entity", name }],
      FIELDS_COPY.summary.removeTable(name),
      setFailure,
    );
    if (done === "ok") onTableRemoved(name);
  };

  // While comparing versions, each field says whether it was added or changed.
  const update = canvasVisualDiff?.diff.entities.updated.find((u) => u.name === name);
  const tableAdded = canvasVisualDiff?.diff.entities.added.some((a) => a.name === name) ?? false;
  const mark = (field: EntityField): "added" | "changed" | null =>
    tableAdded || update?.fieldsAdded.some((f) => f.name === field.name)
      ? "added"
      : update?.fieldsUpdated.some((f) => f.name === field.name)
        ? "changed"
        : null;

  const columns: TableColumn<EntityField>[] = [
    {
      id: "name",
      header: FIELDS_COPY.columns.name,
      kind: "mono",
      sortable: false,
      value: (f) => f.name,
      cell: (f) => {
        const m = mark(f);
        return (
          <span data-testid={`field-row-${f.name}`} className="flex min-w-0 items-center gap-2">
            <TruncatedText className="type-mono text-text-primary">{f.name}</TruncatedText>
            {m ? <Tag status={m === "added" ? "ok" : "warn"}>{DATA_COPY.review[m]}</Tag> : null}
          </span>
        );
      },
    },
    {
      id: "type",
      header: FIELDS_COPY.columns.type,
      sortable: false,
      value: (f) => f.type,
      cell: (f) => (
        <span data-testid={`field-type-${f.name}`} className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 type-mono text-text-primary">{f.type}</span>
          <TruncatedText className="type-caption text-text-secondary">{FIELDS_COPY.types[f.type]}</TruncatedText>
        </span>
      ),
    },
    { id: "required", header: FIELDS_COPY.columns.required, sortable: false, value: (f) => (f.required ? FIELDS_COPY.required : FIELDS_COPY.optional) },
    { id: "details", header: FIELDS_COPY.columns.details, sortable: false, value: (f) => fieldDetails(f) || null },
  ];

  const rowActions = (field: EntityField): TableAction[] => {
    const at = fields.findIndex((f) => f.name === field.name);
    return [
      { label: FIELDS_COPY.editField, icon: PencilSimpleIcon, onSelect: () => openSheet({ kind: "edit", field }) },
      {
        label: FIELDS_COPY.moveUp,
        icon: ArrowUpIcon,
        edits: true,
        onSelect: () => move(field.name, -1),
        disabledReason: busyReason ?? (at === 0 ? FIELDS_COPY.alreadyFirst : undefined),
      },
      {
        label: FIELDS_COPY.moveDown,
        icon: ArrowDownIcon,
        edits: true,
        onSelect: () => move(field.name, 1),
        disabledReason: busyReason ?? (at === fields.length - 1 ? FIELDS_COPY.alreadyLast : undefined),
      },
      {
        label: FIELDS_COPY.removeField,
        icon: TrashIcon,
        edits: true,
        danger: true,
        onSelect: () => {
          if (blocked || fields.length <= 1) return;
          setFailure(null);
          setRemoving(field.name);
        },
        disabledReason: busyReason ?? (fields.length <= 1 ? FIELDS_COPY.lastField : undefined),
      },
    ];
  };

  const removingField = removing ? fields.find((f) => f.name === removing) : undefined;

  return (
    <div ref={root} data-testid="fields-tab" data-read-only={lock ? "" : undefined} className="flex min-w-0 flex-col gap-4">
      {saved ? (
        <p role="status" data-testid="fields-created" className="type-body text-text-secondary">
          {FIELDS_COPY.created(name)}
        </p>
      ) : null}
      {failure ? (
        <div role="alert" data-testid="fields-error">
          <Callout variant="danger" title={FIELDS_COPY.failedTitle} details={failure.details ?? undefined}>
            {failure.text}
          </Callout>
        </div>
      ) : null}
      {stale ? (
        <div data-testid="fields-stale">
          <Callout variant="warn" title={FIELDS_COPY.staleTitle}>
            {FIELDS_COPY.staleBody}
          </Callout>
        </div>
      ) : null}
      <Table
        label={FIELDS_COPY.tableLabel(name)}
        columns={columns}
        rows={fields}
        rowId={(f) => f.name}
        rowLabel={(f) => FIELDS_COPY.fieldLabel(name, f.name)}
        onRowClick={(f) => openSheet({ kind: "edit", field: f })}
        rowActions={rowActions}
        toolbarActions={[
          {
            label: FIELDS_COPY.addField,
            icon: PlusIcon,
            edits: true,
            onSelect: () => openSheet({ kind: "add", field: blankField(fields) }),
            disabledReason: busyReason ?? (fields.length >= MAX_FIELDS ? FIELDS_COPY.atCap : undefined),
          },
          {
            label: FIELDS_COPY.removeTable,
            icon: TrashIcon,
            edits: true,
            onSelect: () => {
              if (blocked || linkedFrom.length > 0) return;
              setFailure(null);
              setRemovingTable(true);
            },
            disabledReason: busyReason ?? (linkedFrom.length > 0 ? FIELDS_COPY.linkedFrom(linkedFrom) : undefined),
          },
        ]}
        empty={{
          title: FIELDS_COPY.emptyTitle,
          body: FIELDS_COPY.emptyBody,
          action: {
            label: FIELDS_COPY.addField,
            icon: PlusIcon,
            onClick: () => openSheet({ kind: "add", field: blankField(fields) }),
            ...(busyReason ? { disabledReason: busyReason } : {}),
          },
        }}
        {...(lock ? { readOnlyReason: lock } : {})}
      />

      {sheet ? (
        <FieldSheet
          key={`${sheet.kind === "edit" ? `edit:${sheet.field.name}` : "add"}:${sheetRound}`}
          mode={sheet}
          table={name}
          others={fields.filter((f) => sheet.kind === "add" || f.name !== sheet.field.name)}
          tables={tables}
          workflows={workflows}
          blockedReason={lock ?? (isMutating && !saving ? FIELDS_COPY.busy : null)}
          saving={saving}
          failure={sheetFailure}
          stale={stale}
          onSave={(field) => void saveField(field)}
          onClose={() => setSheet(null)}
        />
      ) : null}

      {removingField ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setRemoving(null);
          }}
          tone="danger"
          objectName={removingField.name}
          typeToConfirm
          title={FIELDS_COPY.confirm.removeFieldTitle(name, removingField.name)}
          consequence={
            <ImpactText
              lost={FIELDS_COPY.confirm.fieldLost(name, removingField.name)}
              workflows={affectedWorkflows(workflows, name, removingField.name)}
              undo={FIELDS_COPY.confirm.undo}
            />
          }
          confirmLabel={FIELDS_COPY.confirm.removeFieldLabel}
          onConfirm={() => void removeField(removingField.name)}
        />
      ) : null}

      {removingTable ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setRemovingTable(false);
          }}
          tone="danger"
          objectName={name}
          typeToConfirm
          title={FIELDS_COPY.confirm.removeTableTitle(name)}
          consequence={
            <ImpactText
              lost={FIELDS_COPY.confirm.tableLost(name, fields.length)}
              workflows={affectedWorkflows(workflows, name)}
              undo={FIELDS_COPY.confirm.undoTable}
            />
          }
          confirmLabel={FIELDS_COPY.confirm.removeTableLabel}
          onConfirm={() => void removeTable()}
        />
      ) : null}
    </div>
  );
}
