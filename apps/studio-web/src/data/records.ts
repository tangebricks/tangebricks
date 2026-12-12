import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  StudioApiError,
  fetchDataBrowserAuditLog,
  fetchDataBrowserRows,
  fetchDataBrowserTables,
  fetchDataBrowserWorkspaces,
  mutateDataBrowserRow,
} from "../api.ts";
import type { DataBrowserAuditEntryPayload, DataBrowserRowsResponse, DataBrowserTablePayload, DataBrowserWriteResponse } from "../api.ts";
import { useStudioStore } from "../store.ts";

// Story 10.8 (AD-7; EXPERIENCE.md Data, Records): a data table's records as server state, for the Data page's Records
// tab. Every key starts `['p', projectId, 'records', env, ...]`, so an answer for another project or environment lands
// in its own entry and is never shown here; a superseded request is aborted. The data-browser endpoints and their write
// rules (Preview only, non-viewers, entity tables only, confirmed, audited) are the server's and are unchanged: a write
// sends `confirmWrite` only after the user confirmed it.

export type RecordsEnv = "preview" | "production";

/** The server's page cap: Records loads a window this size, and the ui Table pages 25 at a time within it. */
export const RECORDS_WINDOW = 100;

export type RecordFilterOp = "eq" | "contains" | "gt" | "lt";

export interface RecordFilter {
  col: string;
  op: RecordFilterOp;
  val: string;
}

/** `['p', projectId, 'records']`: every records query of the project (rows, tables, workspaces, audit). */
function recordsKey(projectId: string) {
  return ["p", projectId, "records"] as const;
}

function envKey(projectId: string, env: RecordsEnv) {
  return [...recordsKey(projectId), env] as const;
}

/** The workspaces that hold records in this environment. */
export function useRecordWorkspaces(projectId: string, env: RecordsEnv, orgId: string | undefined) {
  return useQuery({
    queryKey: [...envKey(projectId, env), "workspaces", orgId ?? ""],
    queryFn: async ({ signal }) => (await fetchDataBrowserWorkspaces(projectId, env, orgId, signal)).workspaces ?? [],
    enabled: Boolean(projectId),
  });
}

/** The environment's tables (with their columns) as the data browser lists them for a workspace. */
export function useRecordTables(projectId: string, env: RecordsEnv, workspaceId: string, orgId: string | undefined) {
  return useQuery({
    queryKey: [...envKey(projectId, env), "tables", workspaceId, orgId ?? ""],
    queryFn: async ({ signal }): Promise<DataBrowserTablePayload[]> =>
      (await fetchDataBrowserTables(projectId, env, { workspaceId: workspaceId || undefined, orgId }, signal)).tables ?? [],
    enabled: Boolean(projectId) && Boolean(workspaceId),
  });
}

export interface RecordsRequest {
  table: string;
  workspaceId: string;
  filter: RecordFilter | null;
  /** The window's first record (a multiple of RECORDS_WINDOW). */
  offset: number;
}

/** A window of the table's records in one workspace, sorted by id; the last window stays on screen while the next loads. */
export function useRecords(projectId: string, env: RecordsEnv, orgId: string | undefined, request: RecordsRequest, enabled = true) {
  const { table, workspaceId, filter, offset } = request;
  return useQuery({
    queryKey: [...envKey(projectId, env), "rows", workspaceId, table, filter?.col ?? "", filter?.op ?? "", filter?.val ?? "", offset, orgId ?? ""],
    queryFn: ({ signal }): Promise<DataBrowserRowsResponse> =>
      fetchDataBrowserRows(
        projectId,
        env,
        table,
        {
          workspaceId,
          orgId,
          ...(filter ? { filterCol: filter.col, filterOp: filter.op, filterVal: filter.val } : {}),
          sortCol: "id",
          sortDir: "asc",
          limit: RECORDS_WINDOW,
          offset,
        },
        signal,
      ),
    enabled: enabled && Boolean(projectId) && Boolean(workspaceId) && Boolean(table),
    placeholderData: keepPreviousData,
  });
}

/**
 * One record read by its id (`id = rowId`, limit 1, no window, no filter): the record, or null when the table answers
 * that it has none. A failed read rejects, so the caller never takes an error for a deleted record.
 */
export async function readRecord(target: RecordWriteTarget, rowId: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const res = await fetchDataBrowserRows(
    target.projectId,
    target.env,
    target.table,
    { workspaceId: target.workspaceId, orgId: target.orgId, filterCol: "id", filterOp: "eq", filterVal: rowId, limit: 1, offset: 0 },
    signal,
  );
  return (res.rows ?? []).find((row) => String(row.id) === rowId) ?? null;
}

/** The table's audited writes in one workspace, newest first. */
export function useRecordAudit(projectId: string, env: RecordsEnv, orgId: string | undefined, table: string, workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: [...envKey(projectId, env), "audit", workspaceId, table, orgId ?? ""],
    queryFn: async ({ signal }): Promise<DataBrowserAuditEntryPayload[]> =>
      (await fetchDataBrowserAuditLog(projectId, env, { workspaceId, tableName: table, orgId }, signal)).entries ?? [],
    enabled: enabled && Boolean(projectId) && Boolean(workspaceId) && Boolean(table),
  });
}

export type RecordWrite =
  | { operation: "insert"; row: Record<string, unknown> }
  | { operation: "update"; rowId: string; patch: Record<string, unknown> }
  | { operation: "delete"; rowId: string };

export interface RecordWriteTarget {
  projectId: string;
  env: RecordsEnv;
  orgId: string | undefined;
  table: string;
  workspaceId: string;
}

/** Thrown when a write's answer comes back after the page moved to another project: the caller shows nothing. */
export class StaleProjectError extends Error {
  constructor() {
    super("The project changed while the record was saving.");
    this.name = "StaleProjectError";
  }
}

const METHOD = { insert: "POST", update: "PATCH", delete: "DELETE" } as const;

/**
 * One confirmed, audited write (insert, update or delete). A refusal rejects with a StudioApiError carrying the wire
 * code; a success marks the project's records and audit stale, so the grid and the audit trail load again.
 */
export function useWriteRecord() {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["records", "write"],
    mutationFn: async ({ target, write }: { target: RecordWriteTarget; write: RecordWrite }): Promise<DataBrowserWriteResponse> => {
      const result = await mutateDataBrowserRow(target.projectId, target.env, target.table, {
        method: METHOD[write.operation],
        workspaceId: target.workspaceId,
        confirmWrite: true,
        ...(write.operation === "insert" ? { row: write.row } : { rowId: write.rowId }),
        ...(write.operation === "update" ? { patch: write.patch } : {}),
        orgId: target.orgId,
      });
      // The answer belongs to the project the write was sent for; the page may have moved on meanwhile.
      if (useStudioStore.getState().activeProjectId !== target.projectId) throw new StaleProjectError();
      if (!result.ok) {
        throw new StudioApiError(result.status ?? 0, result.error?.code ?? "DATA_BROWSER_WRITE_FAILED", result.error?.message ?? "");
      }
      return result;
    },
    onSettled: (_data, _error, { target }) => {
      void client.invalidateQueries({ queryKey: recordsKey(target.projectId) });
    },
  });
}
