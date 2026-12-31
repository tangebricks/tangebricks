// Story 14.15: the secrets a sandbox deploy hands over, those it leaves out, and the check for live payment keys.
import { ensureConnectionsTable } from "@tangebricks/runtime";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { textsIn } from "./live-payment-check.ts";
import { openConnection, openVaultValue } from "./root-keys.ts";
import { correctProductionConnections } from "./run-connections.ts";
import { secretServes } from "./secret-scope.ts";
import { isLivePaymentCredential } from "../../../packages/deploy/src/target.ts";

/** A stored secret the sandbox does not get: saved for another environment, or (`unreadable`) its value can't be opened. */
export interface SecretLeftOut {
  ref: string;
  savedFor: string;
  unreadable?: true;
}

/**
 * Checks for live payment keys exactly what the sandbox would get: the request's own values, the stored secrets saved for it,
 * and the connections a run on its data uses. A stored secret reaches the sandbox as its name only (`sealed:<ref>`); the runs
 * inside Studio open the value, by the same `secretServes`. So what is saved for production only can't get there by any of
 * these ways, and is not looked at.
 */
export async function secretsForSandbox(
  env: StudioApiEnv,
  project: string,
  asked: Record<string, string> = {},
): Promise<{ ok: true; secrets: Record<string, string>; leftOut: SecretLeftOut[] } | { ok: false; message: string }> {
  const db: D1Like = env.STUDIO_DB;
  const refused = (name: string, texts: string[]) => {
    const found = texts.map((text) => isLivePaymentCredential(name, text)).find((check) => check.blocked);
    return found && { ok: false as const, message: found.reason ?? "Live payment credentials are blocked in hosted sandboxes." };
  };
  for (const [name, value] of Object.entries(asked)) {
    const live = refused(name, [value]);
    if (live) return live;
  }

  const secrets = { ...asked };
  const leftOut: SecretLeftOut[] = [];
  const stored = await db
    .prepare("SELECT ref, label, app_or_brick, env_scope, ciphertext_b64, iv_b64 FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
    .bind(project)
    .all<{ ref: string; label: string; app_or_brick: string; env_scope: string; ciphertext_b64: string; iv_b64: string }>();
  for (const row of stored.results ?? []) {
    if (!secretServes(row.env_scope, "sandbox")) {
      leftOut.push({ ref: row.ref, savedFor: row.env_scope });
      continue;
    }
    const value = await openVaultValue(env, row.ciphertext_b64, row.iv_b64).catch(() => null);
    if (value === null) {
      leftOut.push({ ref: row.ref, savedFor: row.env_scope, unreadable: true });
      continue;
    }
    const live = refused(`${row.ref}:${row.label}:${row.app_or_brick}`, [value]);
    if (live) return live;
    secrets[row.ref] = `sealed:${row.ref}`;
  }

  await ensureConnectionsTable(db);
  await correctProductionConnections(db, project);
  const connections = await db
    .prepare(
      "SELECT ref, app, label, ciphertext_b64, iv_b64 FROM px_connections WHERE project_id = ? AND env_name <> 'production' AND COALESCE(status, '') <> 'revoked'",
    )
    .bind(project)
    .all<{ ref: string; app: string; label: string; ciphertext_b64: string; iv_b64: string }>();
  for (const row of connections.results ?? []) {
    // One that can't be opened can't be used by a run either.
    const credentials = await openConnection(env, row).catch(() => null);
    const live = refused(`${row.ref}:${row.app}:${row.label}`, textsIn(credentials));
    if (live) return live;
  }
  return { ok: true, secrets, leftOut };
}

/** The sentence for the build's step; empty when nothing was left out. */
export function leftOutOfSandbox(leftOut: readonly SecretLeftOut[]): string {
  if (leftOut.length === 0) return "";
  const each = leftOut.map((s) => `${s.ref} (${s.unreadable ? "its saved value can't be read, save it again" : `saved for ${s.savedFor} only`})`);
  return `. Not given to the sandbox: ${each.join(", ")}`;
}
