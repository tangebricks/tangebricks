// Story 16.10: replacing one of Studio's root keys (docs/running-a-studio.md, "Keys").
//
// The operator sets the new key and keeps the old one beside it, as PX_VAULT_KEY_OLD, PX_CONN_KEY_OLD or PX_TOKEN_KEK_OLD.
// New values are sealed with the new key only. A stored value is opened with the new key and then with the older ones:
// AES-GCM says for certain when a key is not the right one, so a wrong key gives an error and never a wrong value.
// resealStoredValues then writes what an older key sealed again, and says when no value needs that key any more.
//
// Some values were sealed with another key because their own was not set (PX_CONN_KEY, then PX_VAULT_KEY, then
// BETTER_AUTH_SECRET). Those keys open them too, so setting the own key later makes nothing unreadable.
import { deriveConnectionVaultKey, unsealConnectionCredentials } from "@tangebricks/runtime";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { decryptSecretValue, deriveAesGcmVaultKey } from "./secrets-vault.ts";
import { changedRows, currentKekVersionOf } from "./security/token-vault.ts";

type Env = Pick<
  StudioApiEnv,
  | "PX_VAULT_KEY"
  | "PX_VAULT_KEY_OLD"
  | "PX_CONN_KEY"
  | "PX_CONN_KEY_OLD"
  | "PX_TOKEN_KEK"
  | "PX_TOKEN_KEK_OLD"
  | "PX_TOKEN_KEK_MAP"
  | "PX_TOKEN_KEK_VERSION"
  | "BETTER_AUTH_SECRET"
>;

interface RootKeys {
  /** What new values are sealed with. */
  current: string | undefined;
  /** What may have sealed an older value, by the name of its setting. Without the current key. */
  older: Array<{ setting: string; key: string }>;
}

/** `own` is the first setting that is set; the others open what was sealed before it was. */
function keysFrom(env: Env, own: Array<"PX_CONN_KEY" | "PX_VAULT_KEY" | "PX_TOKEN_KEK" | "BETTER_AUTH_SECRET">): RootKeys {
  const current = own.map((name) => env[name]).find((key) => key !== undefined && key !== null);
  const all = own.flatMap((name): Array<[string, string | undefined]> => {
    if (name === "BETTER_AUTH_SECRET") return [[name, env[name]]];
    return [
      [`${name}_OLD`, env[`${name}_OLD`]],
      [name, env[name]],
    ];
  });
  const map = own.includes("PX_TOKEN_KEK") && typeof env.PX_TOKEN_KEK_MAP === "object" ? Object.values(env.PX_TOKEN_KEK_MAP ?? {}) : [];
  const older: RootKeys["older"] = [];
  for (const [setting, value] of [...all, ...map.map((key): [string, string] => ["PX_TOKEN_KEK_MAP", key])]) {
    const key = value?.trim();
    if (key && key !== current?.trim() && !older.some((o) => o.key === key)) older.push({ setting, key });
  }
  return { current, older };
}

const vaultKeys = (env: Env) => keysFrom(env, ["PX_VAULT_KEY", "BETTER_AUTH_SECRET"]);
/** A connected project's status key was never sealed with a fallback. */
const statusKeys = (env: Env) => keysFrom(env, ["PX_VAULT_KEY"]);
const connectionKeys = (env: Env) => keysFrom(env, ["PX_CONN_KEY", "PX_VAULT_KEY", "BETTER_AUTH_SECRET"]);
const tokenKeys = (env: Env) => keysFrom(env, ["PX_TOKEN_KEK"]);

/** What a new vault value, and a new connection, is sealed with. */
export const vaultKeyOf = (env: Env): string | undefined => vaultKeys(env).current;
export const connectionKeyOf = (env: Env): string | undefined => connectionKeys(env).current;

export const SECRET_UNREADABLE = "SECRET_UNREADABLE";

/** Kinds of values this copy of the Worker has reported: one line each is enough to be seen. */
const reported = new Set<string>();

/** Some callers go on without the value, so the log has to say it: whoever runs this Studio may have a key to set. */
function reportUnreadable(what: string): void {
  if (reported.has(what)) return;
  reported.add(what);
  console.error(`${SECRET_UNREADABLE}: a ${what} could not be opened with any key Studio has`);
}

/** Opens with the current key, then with each older one; `setting` names the older one that did it. */
async function openWith<T>(
  what: string,
  { current, older }: RootKeys,
  open: (key: string | undefined) => Promise<T>,
): Promise<{ value: T; setting: string | null }> {
  if (!current?.trim()) {
    reportUnreadable(what);
    return { value: await open(current), setting: null }; // throws, naming the setting that is missing
  }
  for (const { setting, key } of [{ setting: null, key: current }, ...older]) {
    try {
      return { value: await open(key), setting };
    } catch {
      // Not this key.
    }
  }
  reportUnreadable(what);
  throw new Error(`${SECRET_UNREADABLE}: Studio has no key that opens this stored value. The value was not changed.`);
}

export const openVaultValue = async (env: Env, ciphertextB64: string, ivB64: string): Promise<string> =>
  (await openWith("saved secret", vaultKeys(env), (key) => decryptSecretValue(ciphertextB64, ivB64, key))).value;

export const openStatusKey = async (env: Env, ciphertextB64: string, ivB64: string): Promise<string> =>
  (await openWith("status key", statusKeys(env), (key) => decryptSecretValue(ciphertextB64, ivB64, key))).value;

const openConnectionWithSetting = (env: Env, row: { ciphertext_b64: string; iv_b64: string }) =>
  openWith("connection", connectionKeys(env), (key) => unsealConnectionCredentials(row.ciphertext_b64, row.iv_b64, key));

export const openConnection = async (env: Env, row: { ciphertext_b64: string; iv_b64: string }) => (await openConnectionWithSetting(env, row)).value;

/**
 * Opens a stored connection for a run. The run opens it once more itself and has the current key only, so a value an older
 * key sealed is sealed again first.
 */
export async function openConnectionForRun(env: Env, db: D1Like, row: { id: number; ciphertext_b64: string; iv_b64: string }) {
  const { value, setting } = await openConnectionWithSetting(env, row);
  if (setting !== null) {
    const ring = await importedKeys(CONNECTIONS, env);
    const again = await sealedAgain(ring, { id: row.id, sealed: row.ciphertext_b64, iv: row.iv_b64 });
    if (again && again !== "current" && again.sealed !== null) await writeStatement(db, CONNECTIONS, env, again).run();
  }
  return value;
}

// --- Sealing again ---

interface SealedColumn {
  table: string;
  sealed: string;
  iv: string;
  keys: (env: Env) => RootKeys;
  derive: (key?: string) => Promise<CryptoKeyLike>;
  /** Other columns that go with the key. */
  also?: (env: Env) => { sql: string; values: unknown[] };
}
type CryptoKeyLike = Awaited<ReturnType<typeof deriveAesGcmVaultKey>>;
type SealedRow = { id: number; sealed: string; iv: string };

const CONNECTIONS: SealedColumn = {
  table: "px_connections",
  sealed: "ciphertext_b64",
  iv: "iv_b64",
  keys: connectionKeys,
  derive: deriveConnectionVaultKey,
};

/**
 * Every column that is sealed with a root key: all are in Studio's own database. A Durable Object holds none: a project's
 * keeps names of secrets only, and a sandbox has random keys of its own. test/root-keys.test.ts fails when a table with
 * sealed columns is missing here.
 */
export const SEALED_COLUMNS: readonly SealedColumn[] = [
  { table: "studio_secret_vault", sealed: "ciphertext_b64", iv: "iv_b64", keys: vaultKeys, derive: deriveAesGcmVaultKey },
  { table: "studio_oauth_clients", sealed: "ciphertext_b64", iv: "iv_b64", keys: vaultKeys, derive: deriveAesGcmVaultKey },
  { table: "connected_projects", sealed: "status_key_ciphertext", iv: "status_key_iv", keys: statusKeys, derive: deriveAesGcmVaultKey },
  CONNECTIONS,
  // Only the token's own key is wrapped with PX_TOKEN_KEK, so the token's text stays as it is. Rows of every status: an
  // expired token can be checked again.
  {
    table: "deploy_tokens",
    sealed: "wrapped_dek",
    iv: "dek_iv",
    keys: tokenKeys,
    derive: deriveAesGcmVaultKey,
    also: (env) => ({ sql: ", kek_version = ?", values: [currentKekVersionOf(env)] }),
  },
];

interface ImportedKeys {
  /** Null when it is not set: then nothing can be sealed, but an older key may still be needed. */
  current: CryptoKeyLike | null;
  older: Array<{ setting: string; key: CryptoKeyLike }>;
}

async function importedKeys(column: SealedColumn, env: Env): Promise<ImportedKeys> {
  const { current, older } = column.keys(env);
  return {
    current: current?.trim() ? await column.derive(current) : null,
    older: await Promise.all(older.map(async ({ setting, key }) => ({ setting, key: await column.derive(key) }))),
  };
}

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

/** `sealed` is null when there is no current key to seal it with. */
type SealedAgain = { row: SealedRow; sealed: string | null; setting: string };

/**
 * "current" when the current key opens it, null when no key does. The iv stays the same, which is safe because the key is
 * another one. It has to stay: everybody who writes one of these rows asks for the iv they read, and the renewal of a
 * sign-in, whose refresh token works only once, would lose its new tokens if the iv had changed meanwhile.
 */
async function sealedAgain(ring: ImportedKeys, row: SealedRow): Promise<"current" | SealedAgain | null> {
  const open = async (key: CryptoKeyLike) => {
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(row.iv) }, key, fromBase64(row.sealed)));
    } catch {
      return null;
    }
  };
  if (ring.current && (await open(ring.current))) return "current";
  for (const { setting, key } of ring.older) {
    const plain = await open(key);
    if (!plain) continue;
    if (!ring.current) return { row, sealed: null, setting };
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: fromBase64(row.iv) }, ring.current, plain));
    plain.fill(0);
    return { row, sealed: toBase64(sealed), setting };
  }
  return null;
}

/** Written only over the sealed text that was read: a value saved or renewed meanwhile stays. */
function writeStatement(db: D1Like, column: SealedColumn, env: Env, { row, sealed }: SealedAgain) {
  const also = column.also?.(env);
  return db
    .prepare(`UPDATE ${column.table} SET ${column.sealed} = ?${also?.sql ?? ""} WHERE rowid = ? AND ${column.sealed} = ?`)
    .bind(sealed, ...(also?.values ?? []), row.id, row.sealed);
}

const ROWS_PER_READ = 200;
/** What one call writes at most; the rest is counted. */
const ROWS_PER_CALL = 1000;

interface Count {
  /** Sealed again with the current key by this call. */
  moved: number;
  /** Still sealed with an older key that Studio has. */
  left: number;
  /** Opened by no key Studio has. Nothing was changed. */
  unreadable: number;
}

export interface ResealReport extends Count {
  /** The older settings a stored value still needs. */
  stillNeeded: string[];
  /** The same counts by table, without tables that have nothing to say. */
  tables: Record<string, Count>;
}

/**
 * Tries every sealed value with the current key and seals up to `limit` of the others again (0: only counts). It reads the
 * whole of every table each time, because a Studio of the version before may have saved a value with the old key at any
 * moment, and only trying tells. It may stop anywhere, and two at once write the same thing.
 */
export async function resealStoredValues(env: Env & { STUDIO_DB: D1Like }, limit = ROWS_PER_CALL): Promise<ResealReport> {
  const db = env.STUDIO_DB;
  const needed = new Set<string>();
  const report: ResealReport = { moved: 0, left: 0, unreadable: 0, stillNeeded: [], tables: {} };
  for (const column of SEALED_COLUMNS) {
    const ring = await importedKeys(column, env);
    const count: Count = { moved: 0, left: 0, unreadable: 0 };
    for (let after = -1; ;) {
      const page = await db
        .prepare(
          `SELECT rowid AS id, ${column.sealed} AS sealed, ${column.iv} AS iv FROM ${column.table}
           WHERE rowid > ? AND ${column.sealed} IS NOT NULL ORDER BY rowid LIMIT ${ROWS_PER_READ}`,
        )
        .bind(after)
        .all<SealedRow>();
      const rows = page.results ?? [];
      const writes: SealedAgain[] = [];
      for (const row of rows) {
        const again = await sealedAgain(ring, row);
        if (again === "current") continue;
        if (again === null) count.unreadable += 1;
        else if (again.sealed !== null && report.moved + count.moved + writes.length < limit) writes.push(again);
        else {
          count.left += 1;
          needed.add(again.setting);
        }
      }
      if (writes.length > 0) {
        const results = await db.batch(writes.map((write) => writeStatement(db, column, env, write)));
        results.forEach((result, i) => {
          if (changedRows(result) > 0) return void (count.moved += 1);
          // Saved, renewed or deleted meanwhile. By which key is not known, so it counts as left until the next call.
          count.left += 1;
          needed.add(writes[i]!.setting);
        });
      }
      if (rows.length < ROWS_PER_READ) break;
      after = rows.at(-1)!.id;
    }
    if (count.moved + count.left + count.unreadable > 0) report.tables[column.table] = count;
    report.moved += count.moved;
    report.left += count.left;
    report.unreadable += count.unreadable;
  }
  report.stillNeeded = [...needed].sort();
  return report;
}

const OLD_SETTINGS = ["PX_VAULT_KEY_OLD", "PX_CONN_KEY_OLD", "PX_TOKEN_KEK_OLD"] as const;

/** The older keys that are set beside the current ones. */
export const oldKeysSet = (env: Env): string[] => OLD_SETTINGS.filter((name) => env[name]?.trim());

/**
 * Of those, the ones with the same text as the key that seals now, which may be a fallback key: it was not replaced yet, so
 * its text must not go.
 */
export function oldKeysInUse(env: Env): string[] {
  const sealsNow = { PX_VAULT_KEY_OLD: vaultKeyOf(env), PX_CONN_KEY_OLD: connectionKeyOf(env), PX_TOKEN_KEK_OLD: tokenKeys(env).current };
  return OLD_SETTINGS.filter((name) => env[name]?.trim() && env[name].trim() === sealsNow[name]?.trim());
}
