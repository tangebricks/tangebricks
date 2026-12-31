// Issue #218: a project's sandbox as the environments page and the sandbox routes show it, moved from index.ts.
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import type { SandboxPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import { SANDBOX_D1_MAX_BYTES, SANDBOX_D1_MAX_ROWS, SANDBOX_DAILY_REQUEST_LIMIT } from "../../../packages/deploy/src/target.ts";

export interface StudioSandboxSummary {
  sandboxId: string;
  projectId: string;
  orgId: string;
  dispatchNamespace: string;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  deployedRev: number;
  previewUrl: string;
  url: string;
  status: "active" | "expired" | "promoted" | "destroyed";
  createdAt: string;
  expiresAt: string;
  destroyedAt: string | null;
  remainingDays: number;
  isExpired: boolean;
  /** Its live usage could not be read: `quotas` holds what was last recorded. */
  usageNotRead?: true;
  quotas: {
    dailyRequestLimit: number;
    dailyRequestsUsed: number;
    d1MaxRows: number;
    d1RowsUsed: number;
    d1MaxBytes: number;
    d1BytesUsed: number;
  };
}

export async function loadProjectSandboxSummary(
  db: D1Like,
  project: string,
  platformFor: () => SandboxPlatform,
  nowMs: number = Date.now(),
): Promise<StudioSandboxSummary | null> {
  await ensureStudioD1Schema(db);
  const row = await db
    .prepare(
      `SELECT sandbox_id, project_id, org_id, dispatch_namespace, build_hash, code_hash, graph_hash,
              deployed_rev, preview_url, status, daily_requests_used, d1_rows_used, d1_bytes_used,
              created_at, expires_at, destroyed_at
       FROM studio_sandboxes
       WHERE project_id = ?
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at DESC, expires_at DESC
       LIMIT 1`,
    )
    .bind(project)
    .first<{
      sandbox_id: string;
      project_id: string;
      org_id: string;
      dispatch_namespace: string;
      build_hash: string;
      code_hash: string;
      graph_hash: string;
      deployed_rev: number;
      preview_url: string;
      status: "active" | "expired" | "promoted" | "destroyed";
      daily_requests_used: number;
      d1_rows_used: number;
      d1_bytes_used: number;
      created_at: string;
      expires_at: string;
      destroyed_at: string | null;
    }>();

  if (!row) return null;

  let dailyRequestsUsed = Number(row.daily_requests_used ?? 0);
  let d1RowsUsed = Number(row.d1_rows_used ?? 0);
  let d1BytesUsed = Number(row.d1_bytes_used ?? 0);
  let usageNotRead = false;

  // Story 8.15: one call to the sandbox's platform (its Durable Object in a deployed Studio) for its live usage.
  if (row.status === "active") {
    const usage = await (async () => platformFor().getSandboxUsage(row.sandbox_id, nowMs))().catch((cause: unknown) => {
      console.error("a sandbox's usage could not be read:", row.sandbox_id, cause instanceof Error ? cause.message : cause);
      return null;
    });
    usageNotRead = usage === null;
    if (usage?.hasWorker) {
      dailyRequestsUsed = Math.max(dailyRequestsUsed, usage.dailyRequestsUsed);
    }
    if (usage?.storage) {
      d1RowsUsed = Math.max(d1RowsUsed, usage.storage.totalRows);
      d1BytesUsed = Math.max(d1BytesUsed, usage.storage.totalBytes);
    }
  }

  const expMs = Date.parse(row.expires_at);
  const diffMs = Number.isFinite(expMs) ? expMs - nowMs : 0;
  const remainingDays = Math.max(0, Math.min(7, Math.ceil(diffMs / (24 * 60 * 60 * 1000))));
  const isExpired = row.status === "expired" || (Number.isFinite(expMs) && expMs <= nowMs);

  return {
    sandboxId: row.sandbox_id,
    projectId: row.project_id,
    orgId: row.org_id,
    dispatchNamespace: row.dispatch_namespace,
    buildHash: row.build_hash,
    codeHash: row.code_hash,
    graphHash: row.graph_hash,
    deployedRev: Number(row.deployed_rev),
    previewUrl: row.preview_url,
    url: row.preview_url,
    status: isExpired && row.status === "active" ? "expired" : row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    destroyedAt: row.destroyed_at,
    remainingDays,
    isExpired,
    ...(usageNotRead ? { usageNotRead: true as const } : {}),
    quotas: {
      dailyRequestLimit: SANDBOX_DAILY_REQUEST_LIMIT,
      dailyRequestsUsed,
      d1MaxRows: SANDBOX_D1_MAX_ROWS,
      d1RowsUsed,
      d1MaxBytes: SANDBOX_D1_MAX_BYTES,
      d1BytesUsed,
    },
  };
}
