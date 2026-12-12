/** HMAC-SHA256 (keyed by the root secret) of each secret's name and value: what Studio keeps to know a secret changed. */
export async function secretValueHashes(
  rootSecret: string,
  project: string,
  envName: string,
  secrets: Record<string, string>,
): Promise<Record<string, string>> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(rootSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    // project and environment are in the message, so one value in two environments never gives the same hash
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`px-worker-secret/v1\n${project}\n${envName}\n${name}\n${value}`));
    out[name] = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return out;
}

/**
 * Story 11.26: the names of the secrets Studio deployed before with another value (by its kept hashes). When the Worker
 * is uploaded they ride on the upload as secret_text bindings instead of one secret put each; a secret not carried keeps its
 * value. Only names, never values, leave this function.
 */
export async function changedUploadSecrets(
  rootSecret: string,
  project: string,
  envName: string,
  secrets: Record<string, string>,
  previousHashes: Record<string, string> | undefined,
): Promise<string[]> {
  const hashes = await secretValueHashes(rootSecret, project, envName, secrets);
  // Only a secret an earlier deploy bound (it has a hash) counts as changed: a held secret with no hash keeps going by a
  // secret put, so a carried secret is an update exactly when it has an earlier hash.
  return Object.keys(hashes).filter((name) => previousHashes?.[name] !== undefined && previousHashes[name] !== hashes[name]);
}
