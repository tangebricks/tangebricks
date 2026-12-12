import { useQuery } from "@tanstack/react-query";
import { IntegrationImportApiError, previewIntegrationImport } from "../api.ts";
import type { IntegrationImportPreview, IntegrationImportRequest } from "../api.ts";

// Story 10.6 (AD-7): the import sheet's preview as server state. `POST /api/projects/:project/integrations/import/preview`
// reads the spec and answers its report; it changes nothing, so it is a query. Each "Preview" press is a run: the key is
// `['p', projectId, 'import-preview', run]` (the request itself can hold a 2 MiB spec, too big to hash into a key), the
// request is the one that run was asked with, and the abort signal goes to the fetch, so a closed sheet cancels it.

/** `['p', projectId, 'import-preview', run]`. */
function importPreviewKey(projectId: string, run: number) {
  return ["p", projectId, "import-preview", run] as const;
}

/** One preview run: the request, and the number that tells it from the last one. */
export interface ImportPreviewRun {
  run: number;
  request: IntegrationImportRequest;
}

let lastRun = 0;

/** A run number no earlier run used, so a sheet opened again never reads an old run's answer. */
export function nextImportPreviewRun(request: IntegrationImportRequest): ImportPreviewRun {
  lastRun += 1;
  return { run: lastRun, request };
}

/** Runs the preview; a failure without a code (the network) becomes REQUEST_FAILED, so the copy module words it (AD-10). */
async function loadPreview(projectId: string, request: IntegrationImportRequest, signal: AbortSignal): Promise<IntegrationImportPreview> {
  try {
    return (await previewIntegrationImport(projectId, request, signal)).preview;
  } catch (error) {
    if (error instanceof IntegrationImportApiError || signal.aborted) throw error;
    throw new IntegrationImportApiError("REQUEST_FAILED", error instanceof Error ? error.message : "The preview request failed", 0);
  }
}

/** The preview of `current`, or nothing before the first run. A refusal is not retried: the same spec is refused again. */
export function useImportPreview(projectId: string, current: ImportPreviewRun | null) {
  return useQuery({
    queryKey: importPreviewKey(projectId, current?.run ?? 0),
    queryFn: ({ signal }) => loadPreview(projectId, current!.request, signal),
    enabled: current !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
