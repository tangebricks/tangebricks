import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import type { DataBrowserAuditEntryPayload } from "../../api.ts";
import { RECORDS_COPY } from "../../copy/data.ts";
import { relativeAge } from "../../copy/time.ts";
import { Button } from "../../ui/button.tsx";
import { Sheet } from "../../ui/sheet.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";

// Story 10.8 (EXPERIENCE.md Data, Records; mockup key-screens Data): the latest audited change under the grid, and
// "Audit trail", a sheet listing the table's audited writes in the workspace, newest first. Read-only: the audit log is
// written by the server on every confirmed write.

/** The fields a write changed: an update's fields whose value differs, an insert's or a delete's fields. */
function changedFields(entry: Pick<DataBrowserAuditEntryPayload, "operation" | "beforeSnapshot" | "afterSnapshot">): string[] {
  const before = entry.beforeSnapshot ?? {};
  const after = entry.afterSnapshot ?? {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const skip = new Set(["id", "workspace_id", "created_at", "updated_at"]);
  return [...names].filter((name) => !skip.has(name) && (entry.operation !== "update" || JSON.stringify(before[name]) !== JSON.stringify(after[name])));
}

function actorName(actor: string, userId: string | null): string {
  return userId && actor === userId ? RECORDS_COPY.audit.you : actor;
}

/** "You changed inv_a_1 (title, amount_cents) · 2 min ago". */
function auditSentence(entry: DataBrowserAuditEntryPayload, userId: string | null, now: number = Date.now()): string {
  const fields = entry.operation === "update" ? changedFields(entry) : [];
  const what = RECORDS_COPY.audit.entry(actorName(entry.actor, userId), entry.operation, entry.rowId);
  return `${what}${fields.length > 0 ? ` (${fields.join(", ")})` : ""} · ${relativeAge(entry.createdAt, now)}`;
}

export function LatestAudit({
  entries,
  failed,
  userId,
  onOpen,
}: {
  entries: DataBrowserAuditEntryPayload[] | undefined;
  failed: boolean;
  userId: string | null;
  onOpen: () => void;
}) {
  const latest = entries?.[0];
  const text = failed ? RECORDS_COPY.audit.failed : latest ? auditSentence(latest, userId) : RECORDS_COPY.audit.none;
  return (
    <div data-testid="records-audit" className="flex min-w-0 items-center gap-3 rounded-md px-3 py-2 elev-1">
      <ClockCounterClockwiseIcon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
      <p data-testid="records-audit-latest" className="min-w-0 flex-1 truncate type-body text-text-secondary">
        {text}
      </p>
      <Button size="dense" variant="ghost" data-testid="records-audit-open" onClick={onOpen}>
        {RECORDS_COPY.audit.open}
      </Button>
    </div>
  );
}

export function AuditTrailSheet({
  table,
  workspace,
  entries,
  loading,
  failed,
  userId,
  onRetry,
  onClose,
}: {
  table: string;
  workspace: string;
  entries: DataBrowserAuditEntryPayload[];
  loading: boolean;
  failed: boolean;
  userId: string | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const now = Date.now();
  const columns: TableColumn<DataBrowserAuditEntryPayload>[] = [
    { id: "when", header: RECORDS_COPY.audit.columns.when, value: (e) => relativeAge(e.createdAt, now), sortable: false },
    { id: "who", header: RECORDS_COPY.audit.columns.who, value: (e) => actorName(e.actor, userId), sortable: false },
    { id: "change", header: RECORDS_COPY.audit.columns.change, value: (e) => RECORDS_COPY.audit.operation[e.operation], sortable: false },
    { id: "record", header: RECORDS_COPY.audit.columns.record, value: (e) => e.rowId, kind: "mono", sortable: false },
    { id: "fields", header: RECORDS_COPY.audit.columns.fields, value: (e) => changedFields(e).join(", "), sortable: false },
  ];
  return (
    <Sheet
      open
      width="wide"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={RECORDS_COPY.audit.title}
      description={RECORDS_COPY.audit.description(table, workspace)}
    >
      <div data-testid="records-audit-trail">
        <Table
          label={RECORDS_COPY.audit.listLabel}
          columns={columns}
          rows={entries}
          rowId={(e) => e.auditId}
          rowLabel={(e) => e.auditId}
          loading={loading}
          {...(failed ? { error: { sentence: RECORDS_COPY.audit.failed, onRetry } } : {})}
          empty={{ title: RECORDS_COPY.audit.none, body: RECORDS_COPY.audit.noneBody, action: { label: RECORDS_COPY.audit.close, onClick: onClose } }}
        />
      </div>
    </Sheet>
  );
}
