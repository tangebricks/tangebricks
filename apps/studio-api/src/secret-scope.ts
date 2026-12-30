// Story 14.27: which environments a stored secret is for, and what a deploy, a sandbox or a Studio run is given.
import type { D1Like } from "@tangebricks/sdk";
import { z } from "zod";
import type { ProvisionerPlanResult } from "../../../packages/deploy/src/target.ts";

/** The environments a secret can be saved for. "all" is every one of them, and what a new secret gets when none is named. */
const SECRET_SCOPES = ["all", "preview", "production", "sandbox"] as const;

export const SecretScopeSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.enum(SECRET_SCOPES, { error: `envScope must be one of ${SECRET_SCOPES.join(", ")}` }));

export type SecretPlace = "preview" | "production" | "sandbox";

/** A stored scope as Studio compares it: rows saved before scopes were checked can hold "Production". */
export const normalScope = (scope: string) => scope.trim().toLowerCase();
const normal = normalScope;

/** The environment a connection's row is kept under: production's own, or the preview one every other scope uses. */
export const connectionEnvOf = (scope: string): "production" | "preview" => (normal(scope) === "production" ? "production" : "preview");

/**
 * Whether a secret saved for `scope` is given to `place`. The sandbox (and a run inside Studio, which works on the sandbox's
 * data) is a preview, so it gets preview's secrets too. A production deploy gets a preview secret only when it promotes what
 * preview runs (`promoted`), as story 1.19 decided. An environment Studio does not know is given to nothing.
 */
export function secretServes(scope: string, place: SecretPlace, options: { promoted?: boolean } = {}): boolean {
  const s = normal(scope);
  if (s === "all" || s === place) return true;
  if (s !== "preview") return false;
  return place === "sandbox" || (place === "production" && options.promoted === true);
}

/** The place a run inside Studio stands for: production when it was asked for, otherwise the sandbox's preview. */
export const runPlace = (targetEnv: string): SecretPlace => (targetEnv === "production" ? "production" : "sandbox");

interface VaultRowName {
  ref: string;
  label: string;
  env_scope: string;
}

/** A required secret whose only stored value is for another environment. */
export interface SecretSavedElsewhere {
  name: string;
  ref: string;
  savedFor: string;
}

/**
 * Finds the stored row of each required secret among those given to `place`: the blueprint's own binding wins over any row
 * that merely shares the name; without a binding a row matches by label or ref spelling, one saved for exactly this
 * environment first. A requirement with a stored value for another environment only is in `elsewhere`, never just absent.
 */
export function matchSecretsFor<R extends VaultRowName>(
  requirements: ReadonlyArray<{ name: string; ref?: string }>,
  rows: readonly R[],
  place: SecretPlace,
  options: { promoted?: boolean } = {},
): { matched: Map<string, R>; elsewhere: SecretSavedElsewhere[] } {
  const exactFirst = [...rows].sort((a, b) => Number(normal(b.env_scope) === place) - Number(normal(a.env_scope) === place));
  const served = exactFirst.filter((r) => secretServes(r.env_scope, place, options));
  const matched = new Map<string, R>();
  const elsewhere: SecretSavedElsewhere[] = [];
  for (const req of requirements) {
    const suggestedRef = `sec_${req.name
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")}`;
    const isRowOf = (r: R) =>
      req.ref
        ? r.ref === req.ref
        : r.label.toUpperCase() === req.name.toUpperCase() || r.ref.toLowerCase() === req.name.toLowerCase() || r.ref.toLowerCase() === suggestedRef;
    const row = served.find(isRowOf);
    if (row) {
      matched.set(req.name, row);
      continue;
    }
    const other = exactFirst.find(isRowOf);
    if (other) elsewhere.push({ name: req.name, ref: other.ref, savedFor: other.env_scope });
  }
  return { matched, elsewhere };
}

/**
 * The plan with each secret saved for another environment shown as missing (an optional one as not set), with `savedFor`,
 * even when the Worker still holds a value an earlier deploy gave it or Studio could generate one. A required one blocks.
 */
export function planWithSecretScopes(plan: ProvisionerPlanResult, envName: string, elsewhere: readonly SecretSavedElsewhere[]): ProvisionerPlanResult {
  if (elsewhere.length === 0) return plan;
  const byName = new Map(elsewhere.map((e) => [e.name, e]));
  const secrets = plan.secrets.map((s) => {
    const other = byName.get(s.name);
    return other ? { ...s, status: s.optional ? ("optional_missing" as const) : ("missing" as const), savedFor: other.savedFor } : s;
  });
  const missingSecrets = secrets.filter((s) => s.status === "missing").map((s) => s.name);
  const blocking = elsewhere.filter((e) => missingSecrets.includes(e.name));
  if (blocking.length === 0) return { ...plan, secrets, missingSecrets };
  const why = blocking.map((e) => `${e.name} is saved as ${e.ref} for ${e.savedFor} only, so ${envName} does not get it.`).join(" ");
  const first = plan.blockers.find((b) => b.code === "MISSING_REQUIRED_SECRETS");
  const blocker = {
    code: "MISSING_REQUIRED_SECRETS" as const,
    message: `Missing required secrets: ${missingSecrets.join(", ")}. ${why}`,
    remediation: `Add a value for ${envName} in Studio (Connections) and bind it, or save the secret again for every environment (envScope "all").${first ? ` ${first.remediation}` : ""}`,
  };
  return {
    ...plan,
    secrets,
    missingSecrets,
    blockers: first ? plan.blockers.map((b) => (b === first ? blocker : b)) : [...plan.blockers, blocker],
  };
}

/**
 * Story 14.15: a promotion's plan names the secrets that are kept for Preview and that Production gets with it (story 1.19), so
 * nobody has to guess: they stay "present", with `savedFor`.
 */
export function planWithPreviewSecrets(plan: ProvisionerPlanResult, envName: string, matched: ReadonlyMap<string, VaultRowName>): ProvisionerPlanResult {
  if (envName !== "production") return plan;
  const ofPreview = (name: string) => normal(matched.get(name)?.env_scope ?? "") === "preview";
  return { ...plan, secrets: plan.secrets.map((s) => (s.status === "present" && ofPreview(s.name) ? { ...s, savedFor: "preview" } : s)) };
}

/** The names of those secrets, for an approval's summary and what it is bound to; nothing when there are none. */
export function secretsFromPreview(plan: Pick<ProvisionerPlanResult, "secrets">): { secretsFromPreview?: string[] } {
  const names = plan.secrets.filter((s) => s.status === "present" && (s as { savedFor?: string }).savedFor === "preview").map((s) => s.name);
  return names.length > 0 ? { secretsFromPreview: names.sort() } : {};
}

/** What a Studio run is told about the secrets it was not given (see leftOutNote in the runtime): names and environments only. */
export function secretsLeftOutOfRun(
  rows: ReadonlyArray<{ ref: string; env_scope: string }>,
  refs: ReadonlyArray<{ ref: string; secretName: string }>,
  targetEnv: string,
): { PX_SECRETS_LEFT_OUT?: string } {
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (secretServes(row.env_scope, runPlace(targetEnv), { promoted: true })) continue;
    out[row.ref] = row.env_scope;
    for (const r of refs) if (r.ref === row.ref) out[r.secretName] = row.env_scope;
  }
  return Object.keys(out).length > 0 ? { PX_SECRETS_LEFT_OUT: JSON.stringify(out) } : {};
}

/** A secret a rollback does not give the Worker, so the value there stays as it is. */
export interface SecretLeftByRollback {
  name: string;
  ref: string;
  /** The environment its saved value is for, or null when the project no longer has that secret. */
  savedFor: string | null;
}

/**
 * The secrets of the last deploy (`refs`: each name and the ref it came from) as a rollback finds them: `given` is
 * `sealed:<ref>` for each one still saved for this environment, `left` names the others. A rollback never deletes a secret.
 */
export async function secretsOfRollback(
  db: D1Like,
  project: string,
  envName: SecretPlace,
  refs: Record<string, string> | undefined,
): Promise<{ given: Record<string, string>; left: SecretLeftByRollback[] }> {
  const given: Record<string, string> = {};
  const left: SecretLeftByRollback[] = [];
  for (const [name, ref] of Object.entries(refs ?? {})) {
    const row = await db
      .prepare("SELECT env_scope FROM studio_secret_vault WHERE project_id = ? AND ref = ? AND status = 'valid' LIMIT 1")
      .bind(project, ref)
      .first<{ env_scope: string }>();
    if (row && secretServes(row.env_scope, envName)) given[name] = `sealed:${ref}`;
    else left.push({ name, ref, savedFor: row ? normal(row.env_scope) : null });
  }
  return { given, left };
}

/** One sentence for the rollback's answer; empty when nothing was left. */
export function secretsLeftNote(left: readonly SecretLeftByRollback[]): string {
  if (left.length === 0) return "";
  const each = left.map((s) => (s.savedFor ? `${s.name} (${s.ref} is saved for ${s.savedFor} only)` : `${s.name} (${s.ref} is no longer saved)`));
  return `. Left as the app already had ${left.length === 1 ? "it" : "them"}: ${each.join(", ")}`;
}
