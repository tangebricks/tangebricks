// The values of a deploy's brick secrets, read again as the Worker is uploaded: each has to be for this environment still.
import type { StudioApiEnv } from "../blueprint-do.ts";
import { RESERVED_SECRET_NAMES } from "../reserved-secret-names.ts";
import { secretServes } from "../secret-scope.ts";
import type { DeployEnvName } from "../../../../packages/deploy/src/target.ts";
import { StudioDeployRefusal } from "./refusal.ts";
import { openVaultValue, SECRET_UNREADABLE } from "../root-keys.ts";

/** The vault's plaintext by secret name, sent only in each secret's own request body. `promoted`: as prepareRealWorkerUpload's. */
export async function secretsForUpload(
  env: StudioApiEnv,
  project: string,
  envName: DeployEnvName,
  configured: Record<string, string>,
  promoted: boolean,
): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(configured)) {
    if (!value.startsWith("sealed:")) continue;
    if (RESERVED_SECRET_NAMES.has(name)) continue; // story 14.45: a plan refuses it; a rollback to before that keeps Studio's own
    const ref = value.slice("sealed:".length);
    const row = await env.STUDIO_DB.prepare(
      "SELECT ciphertext_b64, iv_b64, env_scope FROM studio_secret_vault WHERE project_id = ? AND ref = ? AND status = 'valid' LIMIT 1",
    )
      .bind(project, ref)
      .first<{ ciphertext_b64: string; iv_b64: string; env_scope: string }>();
    if (!row) {
      throw new StudioDeployRefusal(
        "SECRET_NOT_IN_VAULT",
        `The secret ${name} is bound to ${ref}, which has no valid row in this project's vault: store it again before deploying.`,
        422,
      );
    }
    if (!secretServes(row.env_scope, envName, { promoted })) {
      throw new StudioDeployRefusal("SECRET_NOT_IN_VAULT", `The secret ${name} was saved for ${row.env_scope} only while this deploy ran: plan again.`, 422);
    }
    secrets[name] = await openVaultValue(env, row.ciphertext_b64, row.iv_b64).catch(() => {
      throw new StudioDeployRefusal(
        SECRET_UNREADABLE,
        `The secret ${name} is saved, but Studio has no key that opens it. Nothing was uploaded and the value was not changed: the people who run this Studio can set the key it was saved with (docs/running-a-studio.md, "Keys").`,
        500,
      );
    });
  }
  return secrets;
}
