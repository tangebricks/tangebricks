// Story 14.48: the address each saved key is for (px_connections.saved_for; what it holds: packages/runtime/src/saved-address.ts).
// A key gets it when a person saves it: the address the project's API of that name has at that moment.
//
// A key saved before addresses were kept has none. It is for the API the project had when this version first opened the
// project: the project's Durable Object notes those addresses then, before it handles anything else, and never again. So a
// change made afterwards, by whatever way, does not count, and it does not matter when such a key is first used.
import { catalog } from "@tangebricks/assembler/catalog";
import type { ProjectIntegration } from "@tangebricks/blueprint";
import { SAVED_FOR_CATALOG, SAVED_FOR_NONE, savedForApi } from "@tangebricks/runtime";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { getBlueprintStub } from "./blueprint-stub.ts";

/** An imported API's name to its address. */
export type ApiAddresses = Record<string, string>;
export const API_ADDRESSES_PATH = "/api-addresses";

export const addressesIn = (state: { integrations?: Readonly<Record<string, ProjectIntegration>> } | null | undefined): ApiAddresses =>
  Object.fromEntries(Object.entries(state?.integrations ?? {}).map(([app, { manifest }]) => [app, savedForApi(manifest)]));

type Sql = DurableObjectStorage["sql"];

/** In the project's Durable Object: notes the addresses of the version before, once, with the column they are kept in. */
export function noteAddressesAtUpgrade(sql: Sql): void {
  try {
    sql.exec("ALTER TABLE project_meta ADD COLUMN api_addresses_at_upgrade TEXT");
  } catch (error) {
    if (/duplicate column/i.test(error instanceof Error ? error.message : String(error))) return;
    throw error;
  }
  for (const row of sql.exec<{ project_id: string; current_state: string }>("SELECT project_id, current_state FROM project_meta").toArray()) {
    let addresses: ApiAddresses = {};
    try {
      addresses = addressesIn(JSON.parse(row.current_state) as { integrations?: Record<string, ProjectIntegration> });
    } catch {
      // No address can be read, so its keys have to be saved again.
    }
    sql.exec("UPDATE project_meta SET api_addresses_at_upgrade = ? WHERE project_id = ?", JSON.stringify(addresses), row.project_id);
  }
}

/** In the project's Durable Object: what was noted. Nothing for a project made later: each of its keys has an address. */
export function addressesAtUpgrade(sql: Sql): ApiAddresses {
  const text = sql.exec<{ noted: string | null }>("SELECT api_addresses_at_upgrade AS noted FROM project_meta LIMIT 1").toArray()[0]?.noted;
  return text ? (JSON.parse(text) as ApiAddresses) : {};
}

async function readAddresses(env: StudioApiEnv, project: string): Promise<{ now: ApiAddresses; atUpgrade: ApiAddresses }> {
  const response = await getBlueprintStub(env, project).fetch(`http://blueprint-do${API_ADDRESSES_PATH}?project=${encodeURIComponent(project)}`);
  if (!response.ok) throw new Error(`the addresses of the project's APIs could not be read (${response.status})`);
  return (await response.json()) as { now: ApiAddresses; atUpgrade: ApiAddresses };
}

/** The app a key is for. A key saved in a step's settings names the kind of step (`int:slack.post_message`): that is slack. */
export const appOfKey = (app: string): string => /^int:([^.]+)\./.exec(app.trim())?.[1] ?? app.trim();

function addressFor(app: string, addresses: ApiAddresses, catalogFirst: boolean): string {
  const name = appOfKey(app);
  const own = Object.hasOwn(addresses, name) ? addresses[name] : undefined;
  const shipped = Object.hasOwn(catalog.integrations ?? {}, name) ? SAVED_FOR_CATALOG : undefined;
  return (catalogFirst ? (shipped ?? own) : (own ?? shipped)) ?? SAVED_FOR_NONE;
}

/** The address a key saved now is for. Where the catalog has the name too, its app is the one the steps use. */
export const addressForNewKey = async (env: StudioApiEnv, project: string, app: string): Promise<string> =>
  addressFor(app, (await readAddresses(env, project)).now, true);

/**
 * Gives keys of before their address, in `rows` (as just read from px_connections) and in the database. Called before a key is
 * used or shown; it reads and writes nothing when every row has one.
 */
export async function fillKeyAddresses(
  env: StudioApiEnv,
  db: D1Like,
  project: string,
  rows: Array<{ ref: string; app: string; saved_for: string | null }>,
): Promise<void> {
  const without = rows.filter((row) => row.saved_for === null);
  if (without.length === 0) return;
  const { atUpgrade } = await readAddresses(env, project);
  for (const row of without) row.saved_for = addressFor(row.app, atUpgrade, false);
  await db.batch(
    without.map((row) =>
      db
        .prepare("UPDATE px_connections SET saved_for = ? WHERE project_id = ? AND ref = ? AND app = ? AND saved_for IS NULL")
        .bind(row.saved_for, project, row.ref, row.app),
    ),
  );
}
