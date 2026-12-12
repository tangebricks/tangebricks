import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchAuditLogPage, fetchProjectRetentionSettings, updateProjectRetentionSettings } from "../api.ts";
import type { ProjectRetentionSettingsPayload } from "../api.ts";

// Story 8.7 (AD-7): the project's audit log and its data retention settings, for History's Audit log and Data retention
// tabs. The audit endpoint pages by limit only (newest first, at most 500), so "Show more" asks for a larger page. The
// retention settings keep the legacy view's behaviour: a read that falls back to the defaults, and a save after which
// the audit log is read again (the save is audited).

/** How many audit entries a page adds. */
export const AUDIT_PAGE = 50;
/** The most the server returns. */
export const AUDIT_MAX = 500;

/** `['p', projectId, 'audit', { limit }]`; without a limit, the prefix every page shares. */
export function auditKey(projectId: string, limit?: number) {
  return limit === undefined ? (["p", projectId, "audit"] as const) : (["p", projectId, "audit", { limit }] as const);
}

/** The newest `limit` audit entries; while a larger page loads, the last one stays on screen. */
export function useAuditLog(projectId: string, limit: number) {
  return useQuery({
    queryKey: auditKey(projectId, limit),
    queryFn: () => fetchAuditLogPage(projectId, { limit }),
    enabled: Boolean(projectId),
    placeholderData: keepPreviousData,
  });
}

function retentionKey(projectId: string) {
  return ["p", projectId, "retention"] as const;
}

/** The retention settings; the read falls back to the defaults when the server has none (the legacy behaviour). */
export function useRetentionSettings(projectId: string) {
  return useQuery({ queryKey: retentionKey(projectId), queryFn: () => fetchProjectRetentionSettings(projectId), enabled: Boolean(projectId) });
}

export type RetentionUpdate = Pick<
  ProjectRetentionSettingsPayload,
  "runRetentionDays" | "telemetryRetentionDays" | "captureStepIoInProd" | "additionalRedactKeys"
>;

export function useSaveRetention(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["p", projectId, "retention", "save"],
    mutationFn: (update: RetentionUpdate) => updateProjectRetentionSettings(projectId, update),
    onSuccess: (saved) => {
      client.setQueryData(retentionKey(projectId), saved);
      void client.invalidateQueries({ queryKey: auditKey(projectId) });
    },
  });
}
