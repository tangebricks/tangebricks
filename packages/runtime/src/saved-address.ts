// Story 14.48: a saved key is used only for the address it was saved for. A connection's row keeps that address
// (`saved_for`), and every lookup of a key for an app step compares it with the API the step is about to call.
//
// What is kept: the API's base URL (scheme, host, port and path) and its allowed hosts. The path counts because some hosts serve
// many customers under one name. A key fits an API with the same origin, the same path or one below it, and no host more.
// An app of the shipped catalog has no address of its own here: a new version of the catalog may move it.
import type { ConnectionUse, D1Like } from "@tangebricks/sdk";
import { IntegrationCallError } from "./integration/errors.ts";

/** Saved for an app of the shipped catalog, wherever the catalog says it is. */
export const SAVED_FOR_CATALOG = "catalog";
/** Saved while neither the project nor the catalog had an API of that name. */
export const SAVED_FOR_NONE = "none";
export const CONNECTION_ADDRESS_CHANGED = "CONNECTION_ADDRESS_CHANGED";

type Addressed = Pick<ConnectionUse, "baseUrl" | "allowedHosts">;
interface Address {
  origin: string;
  path: string;
  hosts: string[];
}

function addressOf(api: Addressed): Address | null {
  try {
    const url = new URL(api.baseUrl);
    return { origin: url.origin, path: url.pathname.replace(/\/+$/, ""), hosts: [...new Set(api.allowedHosts.map((h) => h.toLowerCase()))].sort() };
  } catch {
    return null;
  }
}

/** What `saved_for` holds for a key saved for an API the project imported. */
export function savedForApi(api: Addressed): string {
  const address = addressOf(api);
  return address ? JSON.stringify({ baseUrl: `${address.origin}${address.path}`, hosts: address.hosts }) : SAVED_FOR_NONE;
}

/** The address in a `saved_for`, as people read it; null when it names none. */
export function addressText(savedFor: string | null | undefined): string | null {
  const saved = parsed(savedFor);
  if (!saved) return null;
  const others = saved.hosts.filter((h) => h !== new URL(saved.origin).hostname);
  return `${saved.origin}${saved.path}${others.length > 0 ? ` (and ${others.join(", ")})` : ""}`;
}

function parsed(savedFor: string | null | undefined): Address | null {
  if (!savedFor || savedFor === SAVED_FOR_CATALOG || savedFor === SAVED_FOR_NONE) return null;
  try {
    const { baseUrl, hosts } = JSON.parse(savedFor) as { baseUrl: string; hosts: string[] };
    return Array.isArray(hosts) ? addressOf({ baseUrl, allowedHosts: hosts }) : null;
  } catch {
    return null;
  }
}

/** Whether a key saved for `savedFor` may go to this API. A value that can't be read fits nothing. */
export function fitsAddress(savedFor: string | null | undefined, use: Pick<ConnectionUse, "baseUrl" | "allowedHosts" | "imported">): boolean {
  if (savedFor === SAVED_FOR_CATALOG) return !use.imported;
  const [saved, now] = [parsed(savedFor), addressOf(use)];
  if (!saved || !now) return false;
  const samePlace = now.origin === saved.origin && (now.path === saved.path || now.path.startsWith(`${saved.path}/`));
  return samePlace && now.hosts.every((h) => saved.hosts.includes(h));
}

/** Why a key is not used for an API, and what to do, in words for the person who runs the project. */
export function otherAddress(ref: string, savedFor: string | null | undefined, use: ConnectionUse, again = "save the key again in Connections"): string {
  const now = addressText(savedForApi(use)) ?? use.baseUrl;
  const before = addressText(savedFor);
  const saved = before
    ? `was saved for ${before}`
    : savedFor === SAVED_FOR_CATALOG
      ? `was saved for the built-in app ${use.app}`
      : "was saved without an address";
  return `the key "${ref}" ${saved}, and ${use.app} in this project now goes to ${now}. Nothing was sent. If you trust the new address, ${again}.`;
}

/**
 * Refuses a key saved for another address. Called before the key is opened, so it is never renewed or sent either. Every
 * operation of an API says its address (`use`), an imported one always; a brick's own code that asks for a connection has none.
 */
export function requireSavedFor(row: { ref: string; saved_for?: string | null }, use: ConnectionUse | undefined, required: boolean): void {
  if (!use || fitsAddress(row.saved_for, use)) return;
  // A host that does not keep addresses (an app with connections of its own making) has rows without one.
  if (!required && (row.saved_for === undefined || row.saved_for === null)) return;
  const why = otherAddress(row.ref, row.saved_for, use);
  throw new IntegrationCallError(`${CONNECTION_ADDRESS_CHANGED}: ${why}`, { code: CONNECTION_ADDRESS_CHANGED, retryable: false });
}

/**
 * Story 14.15: the same for a workspace's connection in a deployed app (`int_connections`, integration-connections 1.1.0). Who
 * connects a workspace signs in at a provider and names no API, so the address is noted when the API of that name first uses
 * the connection. That is also how a connection made before the column existed goes on working. Only the API of the
 * connection's own name counts: a step that names another provider's connection (one sign-in for several APIs) uses it as before.
 */
export async function requireWorkspaceSavedFor(
  db: D1Like,
  row: { workspace_id: string; provider: string; sealed_credentials: string; saved_for?: string | null },
  use: ConnectionUse | undefined,
): Promise<void> {
  // Without the column the app has not run the brick's migration yet.
  if (!use || use.app.toLowerCase() !== row.provider || row.saved_for === undefined) return;
  let savedFor = row.saved_for;
  if (savedFor === null) {
    try {
      // Another run may have noted one since the row was read, or somebody connected again: these credentials' row only.
      await db
        .prepare("UPDATE int_connections SET saved_for = ? WHERE workspace_id = ? AND provider = ? AND sealed_credentials = ? AND saved_for IS NULL")
        .bind(use.imported ? savedForApi(use) : SAVED_FOR_CATALOG, row.workspace_id, row.provider, row.sealed_credentials)
        .run();
      const now = await db
        .prepare("SELECT saved_for FROM int_connections WHERE workspace_id = ? AND provider = ?")
        .bind(row.workspace_id, row.provider)
        .first<{ saved_for: string | null }>();
      savedFor = now?.saved_for ?? null;
    } catch {
      return; // the next use notes it
    }
    if (savedFor === null) return;
  }
  if (fitsAddress(savedFor, use)) return;
  const why = otherAddress(row.provider, savedFor, use, "connect the workspace's account again");
  throw new IntegrationCallError(`${CONNECTION_ADDRESS_CHANGED}: ${why}`, { code: CONNECTION_ADDRESS_CHANGED, retryable: false });
}
