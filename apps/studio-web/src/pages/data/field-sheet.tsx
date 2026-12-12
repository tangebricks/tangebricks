import { useState } from "react";
import type { ReactNode } from "react";
import { FIELDS_COPY } from "../../copy/data.ts";
import type { EntityField, EntityFieldType, WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import type { SheetConfirm } from "../../ui/sheet.tsx";
import { FIELD_TYPES, affectedWorkflows, fieldChange, fieldProblems, fieldRisks, fieldWithType, normalizeField, splitList } from "./fields.ts";

// Story 10.9 (EXPERIENCE.md Data, Fields; component-specs 12): adding or editing one field. The Type select lists the
// 12 types, the chosen one explained in a line under it; a type's own settings (values, currencies, the table it links
// to) follow. Save is one revision. Renaming or retyping a saved field drops its stored values, so Save first asks the
// sheet's inline confirm, which names the data lost and the workflows affected and waits for the field's name.

export type FieldSheetMode = { kind: "add"; field: EntityField } | { kind: "edit"; field: EntityField };

export interface FieldSheetProps {
  mode: FieldSheetMode;
  table: string;
  /** The table's other fields (a name must differ from theirs). */
  others: readonly EntityField[];
  /** The project's other tables, which a relation can link to. */
  tables: readonly string[];
  workflows: readonly WorkflowDefinition[];
  /** Why nothing can be saved now (the lock, or another change saving); the sheet is read-only with it. */
  blockedReason: string | null;
  saving: boolean;
  failure: { text: string; details: string | null } | null;
  /** The table changed under the sheet (a stale revision): Studio now shows the latest, and Save builds on it. */
  stale?: boolean;
  onSave: (field: EntityField) => void;
  onClose: () => void;
}

export function FieldSheet({ mode, table, others, tables, workflows, blockedReason, saving, failure, stale = false, onSave, onClose }: FieldSheetProps) {
  const [draft, setDraft] = useState<EntityField>(mode.field);
  const [asking, setAsking] = useState(false);
  const [tried, setTried] = useState(false);

  const problems = fieldProblems(normalizeField(draft), others);
  const firstProblem = problems.name ?? problems.values ?? problems.currencies ?? problems.relation;
  const unchanged = mode.kind === "edit" && JSON.stringify(normalizeField(draft)) === JSON.stringify(mode.field);
  const reason = blockedReason ?? firstProblem ?? (unchanged ? FIELDS_COPY.sheet.nothingChanged : null);
  const change = mode.kind === "edit" ? fieldChange(mode.field, draft) : null;
  // A change that keeps the values but may leave some records not fitting: a warning, not a typed confirm.
  const risks = mode.kind === "edit" ? fieldRisks(mode.field, normalizeField(draft)) : [];
  const setFlag = (flag: "required" | "unique" | "indexed", on: boolean) => setDraft((prev) => ({ ...prev, [flag]: on }) as EntityField);

  const save = () => {
    setTried(true);
    if (reason || saving) return;
    if (change) {
      setAsking(true);
      return;
    }
    onSave(normalizeField(draft));
  };

  let confirm: SheetConfirm | null = null;
  if (asking && change && mode.kind === "edit" && !blockedReason) {
    const before = mode.field.name;
    const after = draft.name.trim();
    const affected = affectedWorkflows(workflows, table, before);
    const c = FIELDS_COPY.confirm;
    confirm = {
      tone: "danger",
      objectName: before,
      typeToConfirm: true,
      title: change === "rename" ? c.renameTitle(before, after) : c.retypeTitle(before, draft.type),
      consequence: (
        <ImpactText lost={change === "rename" ? c.renameLost(table, before, after) : c.retypeLost(table, before)} workflows={affected} undo={c.undo} />
      ),
      confirmLabel: c.changeLabel,
      onConfirm: () => {
        setAsking(false);
        onSave(normalizeField(draft));
      },
      onCancel: () => setAsking(false),
    };
  }

  const disabled = blockedReason ? { disabledReason: blockedReason } : {};
  const title = mode.kind === "add" ? FIELDS_COPY.sheet.addTitle(table) : FIELDS_COPY.sheet.editTitle(mode.field.name);

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={title}
      description={FIELDS_COPY.sheet.description}
      confirm={confirm}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving} disabledReason={FIELDS_COPY.busy}>
            {FIELDS_COPY.sheet.cancel}
          </Button>
          <Button
            variant="primary"
            data-testid="field-sheet-save"
            loading={saving}
            onClick={save}
            disabled={Boolean(reason) && (tried || Boolean(blockedReason) || unchanged)}
            disabledReason={reason ?? ""}
          >
            {mode.kind === "add" ? FIELDS_COPY.sheet.add : FIELDS_COPY.sheet.save}
          </Button>
        </>
      }
    >
      <div data-testid="field-sheet" className="contents">
        {failure ? (
          <div role="alert" data-testid="field-sheet-error">
            <Callout variant="danger" title={FIELDS_COPY.failedTitle} details={failure.details ?? undefined}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        {risks.length > 0 ? (
          <div data-testid="field-sheet-risks">
            <Callout variant="warn" title={FIELDS_COPY.risks.title}>
              {risks.join(" ")} {FIELDS_COPY.risks.body}
            </Callout>
          </div>
        ) : null}
        {stale ? (
          <div data-testid="field-sheet-stale">
            <Callout variant="warn" title={FIELDS_COPY.staleTitle}>
              {FIELDS_COPY.staleBody}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={FIELDS_COPY.sheet.name}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={FIELDS_COPY.sheet.name} helper={FIELDS_COPY.sheet.nameHelper} error={problems.name} showError={tried} {...disabled}>
              <Input
                mono
                autoComplete="off"
                spellCheck={false}
                data-testid="field-sheet-name"
                value={draft.name}
                onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
              />
            </Field>
            <TypeSettings field={draft} onChange={setDraft} tables={tables} problems={problems} showError={tried} disabledReason={blockedReason} />
          </div>
        </SheetSection>
        <SheetSection title={FIELDS_COPY.sheet.required}>
          <div className="flex min-w-0 flex-col gap-3">
            <Checkbox
              label={FIELDS_COPY.sheet.required}
              description={FIELDS_COPY.sheet.requiredHelp}
              checked={Boolean(draft.required)}
              onCheckedChange={(on) => setFlag("required", on)}
              {...disabled}
            />
            <Checkbox
              label={FIELDS_COPY.sheet.unique}
              description={FIELDS_COPY.sheet.uniqueHelp}
              checked={Boolean(draft.unique)}
              onCheckedChange={(on) => setFlag("unique", on)}
              {...disabled}
            />
            <Checkbox
              label={FIELDS_COPY.sheet.indexed}
              description={FIELDS_COPY.sheet.indexedHelp}
              checked={Boolean(draft.indexed)}
              onCheckedChange={(on) => setFlag("indexed", on)}
              {...disabled}
            />
          </div>
        </SheetSection>
      </div>
    </Sheet>
  );
}

/**
 * The Type select (the 12 types, the chosen one explained under it) and the chosen type's own settings: the values of a
 * list, the currencies of money, the table a relation links to. Shared by the field sheet and the new table sheet.
 */
export function TypeSettings({
  field,
  onChange,
  tables,
  problems,
  showError,
  disabledReason,
}: {
  field: EntityField;
  onChange: (field: EntityField) => void;
  /** The tables a relation can link to. */
  tables: readonly string[];
  problems: ReturnType<typeof fieldProblems>;
  showError: boolean;
  disabledReason: string | null;
}) {
  const disabled = disabledReason ? { disabledReason } : {};
  const relationTargets = tables.map((t) => `${t}.id`);
  return (
    <>
      <Field label={FIELDS_COPY.sheet.type} helper={FIELDS_COPY.types[field.type]} {...disabled}>
        <Select
          options={FIELD_TYPES.map((type) => ({ value: type, label: type }))}
          value={field.type}
          onValueChange={(next) => {
            if (next) onChange(fieldWithType(field, next as EntityFieldType, tables));
          }}
        />
      </Field>
      {field.type === "enum" ? (
        <Field label={FIELDS_COPY.sheet.values} helper={FIELDS_COPY.sheet.valuesHelper} error={problems.values} showError={showError} {...disabled}>
          <ListInput testId="field-values" list={field.values} onChange={(values) => onChange({ ...field, values })} />
        </Field>
      ) : null}
      {field.type === "money" ? (
        <Field label={FIELDS_COPY.sheet.currencies} helper={FIELDS_COPY.sheet.currenciesHelper} error={problems.currencies} showError={showError} {...disabled}>
          <ListInput testId="field-currencies" list={field.currencies} onChange={(currencies) => onChange({ ...field, currencies })} />
        </Field>
      ) : null}
      {field.type === "relation" ? (
        <Field
          label={FIELDS_COPY.sheet.relation}
          helper={relationTargets.length === 0 ? FIELDS_COPY.sheet.relationNone : undefined}
          error={problems.relation}
          showError={showError}
          {...disabled}
        >
          <Select
            options={relationTargets.map((t) => ({ value: t, label: t }))}
            value={field.relation || null}
            onValueChange={(next) => onChange({ ...field, relation: next ?? "" })}
          />
        </Field>
      ) : null}
    </>
  );
}

/** A list typed as "a, b, c": the text is kept as typed (a trailing comma stays), the list is what it splits into. */
function ListInput({ list, onChange, testId }: { list: readonly string[]; onChange: (list: string[]) => void; testId: string }) {
  const [text, setText] = useState(list.join(", "));
  return (
    <Input
      mono
      autoComplete="off"
      spellCheck={false}
      data-testid={testId}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(splitList(event.target.value));
      }}
    />
  );
}

/** A destructive confirm's consequence: the data lost, then the workflows affected by name, then what Undo restores. */
export function ImpactText({ lost, workflows, undo }: { lost: string; workflows: ReadonlyArray<{ id: string; name: string }>; undo: string }): ReactNode {
  const c = FIELDS_COPY.confirm;
  return (
    <span data-testid="fields-impact" className="contents">
      {lost}{" "}
      {workflows.length === 0 ? (
        c.noWorkflows
      ) : (
        <>
          {c.workflowsLead(workflows.length)}{" "}
          {workflows.map((wf, i) => (
            <span key={wf.id}>
              <span data-testid={`fields-impact-workflow-${wf.id}`} className="type-label text-text-primary">
                {wf.name}
              </span>
              {i < workflows.length - 1 ? ", " : "."}
            </span>
          ))}
        </>
      )}{" "}
      {undo}
    </span>
  );
}
