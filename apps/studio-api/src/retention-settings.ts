// Story 16.9: a project's settings for how long its run data is kept and what is left out of it. The settings page reads and
// saves them (routes/project-settings.ts), every way in for run data follows them (run-data-rules.ts), and so does the daily
// clean-up (old-run-data.ts).
import type { D1Like } from "@tangebricks/sdk";

export type RetentionEnv = "default" | "preview" | "production";

interface RetentionSettingRow {
  org_id: string;
  env_name: string;
  run_retention_days: number;
  telemetry_retention_days: number;
  capture_step_io_in_prod: number;
  additional_redact_keys_json: string;
  updated_by: string;
  updated_at: string;
}

export interface RetentionSetting {
  orgId: string | null;
  envName: RetentionEnv;
  runRetentionDays: number;
  telemetryRetentionDays: number;
  captureStepIoInProd: boolean;
  additionalRedactKeys: string[];
  updatedBy: string;
  updatedAt: string | null;
}

function keysOf(json: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(json || "[]");
    return Array.isArray(parsed) ? parsed.map((key) => String(key).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** The settings of each environment: its own row, or else the `default` row, or else what the page shows as the default. */
export async function retentionSettingsOf(db: D1Like, project: string): Promise<Record<RetentionEnv, RetentionSetting>> {
  const rows = await db
    .prepare(
      `SELECT org_id, env_name, run_retention_days, telemetry_retention_days, capture_step_io_in_prod,
              additional_redact_keys_json, updated_by, updated_at
       FROM project_retention_settings WHERE project_id = ?`,
    )
    .bind(project)
    .all<RetentionSettingRow>();
  const saved = new Map((rows.results ?? []).map((row) => [row.env_name, row]));
  const settingOf = (envName: RetentionEnv): RetentionSetting => {
    const row = saved.get(envName) ?? saved.get("default");
    return {
      orgId: row?.org_id ?? null,
      envName,
      runRetentionDays: Number(row?.run_retention_days ?? 14),
      telemetryRetentionDays: Number(row?.telemetry_retention_days ?? 7),
      captureStepIoInProd: row ? Boolean(row.capture_step_io_in_prod) : true,
      additionalRedactKeys: keysOf(row?.additional_redact_keys_json),
      updatedBy: row?.updated_by ?? "system",
      updatedAt: row?.updated_at ?? null,
    };
  };
  return { default: settingOf("default"), preview: settingOf("preview"), production: settingOf("production") };
}
