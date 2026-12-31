// Story 14.15: the project's saved secrets as one run in Studio gets them: run, rerun and Test Step read them here.
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { FOR_PRODUCTION_ONLY, livePaymentKeyIn } from "./live-payment-check.ts";
import { openVaultValue } from "./root-keys.ts";
import { runPlace, secretServes, secretsLeftOutOfRun } from "./secret-scope.ts";

export interface RunSecrets {
  /** The bindings the run gets, for a blueprint with these secret refs: each by its ref and by the name it is bound to. */
  bindings(refs: ReadonlyArray<{ ref: string; secretName: string }>): Record<string, unknown>;
  /** Every saved value, also of those the run does not get: what the run must redact. */
  values: Set<string>;
  /** Why the run can't start: one of those it would get is a live payment key, and it is no production run. */
  live: string | null;
}

export async function secretsForRun(env: StudioApiEnv, db: D1Like, project: string, targetEnv: string): Promise<RunSecrets> {
  const { results } = await db
    .prepare("SELECT ref, label, app_or_brick, ciphertext_b64, iv_b64, env_scope FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
    .bind(project)
    .all<{ ref: string; label: string; app_or_brick: string; ciphertext_b64: string; iv_b64: string; env_scope: string }>();
  const rows = results ?? [];
  const byRef = new Map<string, string>();
  const values = new Set<string>();
  let live: string | null = null;
  for (const row of rows) {
    const value = await openVaultValue(env, row.ciphertext_b64, row.iv_b64).catch(() => null);
    if (value === null) continue; // one that can't be opened can't be used by the run either
    if (value.trim().length >= 3) values.add(value);
    if (!secretServes(row.env_scope, runPlace(targetEnv), { promoted: true })) continue; // story 14.27
    byRef.set(row.ref, value);
    if (targetEnv !== "production") live ??= livePaymentKeyIn(`${row.ref}:${row.label}:${row.app_or_brick}`, [value]);
  }
  return {
    bindings: (refs) => {
      const named = refs.filter((r) => byRef.has(r.ref)).map((r) => [r.secretName, byRef.get(r.ref)!] as const);
      return { ...Object.fromEntries(byRef), ...secretsLeftOutOfRun(rows, refs, targetEnv), ...Object.fromEntries(named) };
    },
    values,
    live: live && `${live} ${FOR_PRODUCTION_ONLY}`,
  };
}
