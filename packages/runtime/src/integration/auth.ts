import type { IntegrationManifestFile, IntegrationOperation } from "@tangebricks/assembler";
import type { ConnectionUse, ExecutionContext } from "@tangebricks/sdk";
import { IntegrationCallError } from "./errors.ts";
import { collectConnectionSecretValues, isPlainObject } from "./redaction.ts";
import { connectionChoice } from "./connection-name.ts";
import { CONNECTION_ADDRESS_CHANGED } from "../saved-address.ts";

export async function resolveConnectionForOperation(
  ctx: ExecutionContext,
  manifest: IntegrationManifestFile,
  trackedSecrets: Set<string>,
  operation?: IntegrationOperation,
  imported = false,
): Promise<Record<string, unknown> | null> {
  if (manifest.auth.type === "none") {
    return null;
  }

  if (typeof ctx.connection !== "function") {
    throw new Error(`INTEGRATION_CONNECTION_MISSING: ExecutionContext does not provide ctx.connection() for integration "${manifest.app}"`);
  }

  const use: ConnectionUse = { app: manifest.app, imported, baseUrl: manifest.baseUrl, allowedHosts: manifest.allowedHosts };
  const choice = connectionChoice(ctx, manifest, operation);
  if (choice.kind === "empty") {
    throw missingConnection(
      `the connection step "${ctx.nodeId}" names came out empty or can't be read (its ${choice.field} setting), so it was given none. Nothing was sent. Name a saved connection there, or clear the setting to use the one saved for ${manifest.app}.`,
      true,
    );
  }

  if (choice.kind === "workspace") {
    let resolvedWorkspaceConn: Record<string, unknown> | undefined;
    try {
      const candidate = await ctx.connection<Record<string, unknown>>(
        {
          scope: "workspace",
          app: choice.app,
          ...(choice.name ? { ref: choice.name } : {}),
          ...(choice.workspaceId !== undefined ? { workspaceId: choice.workspaceId } : {}),
        },
        use,
      );
      if (isPlainObject(candidate)) {
        resolvedWorkspaceConn = candidate;
      }
    } catch (err) {
      if (err instanceof Error && KEPT_ERRORS.some((code) => err.message.startsWith(code))) throw err;
      throw new Error(`WORKSPACE_CONNECTION_NOT_FOUND: ${err instanceof Error ? err.message : `No workspace connection found for "${choice.app}"`}`);
    }

    if (!resolvedWorkspaceConn) {
      throw new Error(`WORKSPACE_CONNECTION_NOT_FOUND: No workspace connection found for "${choice.app}"`);
    }
    return checkedConnection(manifest, resolvedWorkspaceConn, trackedSecrets);
  }

  const names = choice.kind === "project" ? choice.names : [...(choice.spelled ? [choice.spelled] : []), manifest.app];
  let resolvedConn: Record<string, unknown> | undefined;
  let lastError: unknown;
  for (const name of names) {
    try {
      const candidate = await ctx.connection<Record<string, unknown>>(
        // Exactly that one, or the app's name below: the app's last saved account comes after both.
        choice.kind === "app" && name === choice.spelled ? { scope: "project", ref: name, app: manifest.app } : name,
        use,
      );
      if (isPlainObject(candidate)) {
        resolvedConn = candidate;
        break;
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (KEPT_ERRORS.some((code) => err.message.startsWith(code)) ||
          // The named connection exists and is kept for production: never another account of the same app in its place.
          err.message.includes("is saved for production only"))
      ) {
        throw err;
      }
      lastError = err;
      // Saved under the app's name as the step spells it, and it can't be used: not another account in its place.
      if (choice.kind === "app" && choice.spelled && !isNotFound(err)) break;
    }
  }

  if (!resolvedConn) {
    const detail = lastError instanceof Error ? lastError.message : `connection for "${manifest.app}" not found`;
    if (choice.kind === "app") throw missingConnection(detail);
    const named = choice.names.map((n) => `"${n}"`).join(" or ");
    const found = lastError !== undefined && !isNotFound(lastError);
    throw missingConnection(
      found
        ? `step "${ctx.nodeId}" names the connection ${named}, which could not be used: ${detail}. Nothing was sent. Save the connection again, or name another one in the step's connectionRef setting.`
        : `step "${ctx.nodeId}" names the connection ${named}, and there is no such connection for it to use. Nothing was sent. Add it under that name (in Studio: Connections), or name another one in the step's connectionRef setting.`,
      !found,
    );
  }
  return checkedConnection(manifest, resolvedConn, trackedSecrets);
}

const isNotFound = (error: unknown) => error instanceof Error && /was not found in px_connections|was not provided$/.test(error.message);

/** Lookup errors that say what is wrong with the connection itself: passed on as they are. */
const KEPT_ERRORS = [
  "OAUTH_CLIENT_UNREADABLE:",
  "CONNECTION_EXPIRED:",
  "CONNECTION_NOT_CONFIRMED:",
  `${CONNECTION_ADDRESS_CHANGED}:`,
  "WORKSPACE_CONNECTION_NOT_FOUND:",
  "WORKSPACE_CREDENTIAL_INTEGRITY_ERROR:",
];

/** `final`: the name is wrong or not saved, so trying the step again can't help. */
const missingConnection = (detail: string, final = false) =>
  new IntegrationCallError(`INTEGRATION_CONNECTION_MISSING: ${detail}`, { code: "INTEGRATION_CONNECTION_MISSING", ...(final ? { retryable: false } : {}) });

function checkedConnection(manifest: IntegrationManifestFile, conn: Record<string, unknown>, trackedSecrets: Set<string>): Record<string, unknown> {
  collectConnectionSecretValues(conn, trackedSecrets);
  if (typeof conn.app === "string" && conn.app.trim().length > 0 && appOfConnection(conn.app) !== manifest.app) {
    throw new Error(`INTEGRATION_CONNECTION_MISMATCH: Connection belongs to app "${conn.app}", expected "${manifest.app}"`);
  }
  return conn;
}

/** The app a connection is for. Studio's step settings save a key for a step's type (`int:slack.post_message`): that is slack. */
const appOfConnection = (app: string): string => /^int:([^.]+)\./.exec(app.trim())?.[1] ?? app.trim();

export function applyConnectionAuth(
  manifest: IntegrationManifestFile,
  conn: Record<string, unknown> | null,
  headers: Record<string, string>,
  targetUrl: URL,
  trackedSecrets: Set<string>,
  secretFieldNames: Set<string>,
): void {
  if (!conn || manifest.auth.type === "none") return;

  if (manifest.auth.headerName) {
    secretFieldNames.add(manifest.auth.headerName.toLowerCase());
  }
  if (typeof conn.headerName === "string" && conn.headerName.trim()) {
    secretFieldNames.add(conn.headerName.trim().toLowerCase());
  }

  if (manifest.auth.type === "headers") {
    const templateHeaders = manifest.auth.headers ?? {};
    const templateRegex = /\{\{conn\.([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;

    for (const [headerName, template] of Object.entries(templateHeaders)) {
      let containsConnPlaceholder = false;
      const rendered = template.replace(templateRegex, (_match, field) => {
        containsConnPlaceholder = true;
        const val = conn[field];
        if (val === undefined || val === null || val === "") {
          throw new IntegrationCallError(`INTEGRATION_CONNECTION_INCOMPLETE: missing conn.${field}`, { code: "INTEGRATION_CONNECTION_INCOMPLETE" });
        }
        if (typeof val === "string" && val.length >= 3) {
          trackedSecrets.add(val);
        }
        return String(val);
      });

      headers[headerName] = rendered;
      if (containsConnPlaceholder) {
        secretFieldNames.add(headerName.toLowerCase());
        if (rendered.length >= 3) {
          trackedSecrets.add(rendered);
        }
      }
    }
    return;
  }

  if (manifest.auth.type === "oauth2") {
    const headerName = (typeof conn.headerName === "string" && conn.headerName.trim()) || manifest.auth.headerName || "Authorization";
    const prefix = typeof conn.prefix === "string" ? conn.prefix : (manifest.auth.prefix ?? "Bearer");
    const rawToken = String(conn.accessToken ?? conn.token ?? conn.apiKey ?? conn.secret ?? "");
    const headerValue =
      typeof conn.authHeader === "string" && conn.authHeader.trim() ? conn.authHeader.trim() : `${prefix ? `${prefix.trim()} ` : ""}${rawToken}`;
    headers[headerName] = headerValue;
    if (rawToken.length >= 3) trackedSecrets.add(rawToken);
    if (headerValue.length >= 3) trackedSecrets.add(headerValue);
    return;
  }

  if (manifest.auth.type === "apiKey") {
    const rawKey = String(conn.apiKey ?? conn.token ?? conn.accessToken ?? conn.secret ?? "");
    if (rawKey.length >= 3) trackedSecrets.add(rawKey);
    const placement = (typeof conn.in === "string" ? conn.in : manifest.auth.in) ?? "header";
    if (placement === "query") {
      const queryParam = (typeof conn.queryParam === "string" && conn.queryParam.trim()) || manifest.auth.queryParam || manifest.auth.headerName || "api_key";
      secretFieldNames.add(queryParam.toLowerCase());
      targetUrl.searchParams.set(queryParam, rawKey);
      return;
    }
    const headerName = (typeof conn.headerName === "string" && conn.headerName.trim()) || manifest.auth.headerName || "X-API-Key";
    const prefix = typeof conn.prefix === "string" ? conn.prefix : (manifest.auth.prefix ?? "");
    const headerValue =
      typeof conn.authHeader === "string" && conn.authHeader.trim() ? conn.authHeader.trim() : `${prefix ? `${prefix.trim()} ` : ""}${rawKey}`;
    headers[headerName] = headerValue;
    if (headerValue.length >= 3) trackedSecrets.add(headerValue);
    return;
  }

  if (manifest.auth.type === "basic") {
    const headerName = (typeof conn.headerName === "string" && conn.headerName.trim()) || manifest.auth.headerName || "Authorization";
    let headerValue: string;
    if (typeof conn.authHeader === "string" && conn.authHeader.trim()) {
      headerValue = conn.authHeader.trim();
    } else if (typeof conn.username === "string" || typeof conn.password === "string") {
      const user = typeof conn.username === "string" ? conn.username : "";
      const pass = typeof conn.password === "string" ? conn.password : "";
      if (pass.length >= 3) trackedSecrets.add(pass);
      const encoded = btoa(`${user}:${pass}`);
      if (encoded.length >= 3) trackedSecrets.add(encoded);
      headerValue = `Basic ${encoded}`;
    } else {
      const rawBasic = String(conn.basicToken ?? conn.token ?? conn.apiKey ?? conn.secret ?? "");
      if (rawBasic.length >= 3) trackedSecrets.add(rawBasic);
      const encoded = rawBasic.includes(":") ? btoa(rawBasic) : rawBasic;
      if (encoded.length >= 3) trackedSecrets.add(encoded);
      headerValue = `Basic ${encoded}`;
    }
    headers[headerName] = headerValue;
    if (headerValue.length >= 3) trackedSecrets.add(headerValue);
  }
}

export function resolveOperationAuth(
  manifest: IntegrationManifestFile,
  operation: IntegrationOperation,
  connection: Record<string, unknown> | null | undefined,
  requestHeaders: Record<string, string>,
  targetUrl: URL,
  trackedSecrets: Set<string>,
  secretFieldNames: Set<string>,
): Set<string> {
  const effectiveSecurity = operation.security !== undefined ? operation.security : (manifest.auth?.requirements ?? undefined);
  const skipAuth = effectiveSecurity !== undefined && effectiveSecurity.length === 0;

  const authHeaderNames = new Set<string>();
  if (!skipAuth) {
    if (manifest.auth.headerName) {
      authHeaderNames.add(manifest.auth.headerName.toLowerCase());
    }
    if (manifest.auth.type === "oauth2" || manifest.auth.type === "basic") {
      authHeaderNames.add("authorization");
    }
    if (manifest.auth.type === "headers" && manifest.auth.headers) {
      for (const k of Object.keys(manifest.auth.headers)) {
        authHeaderNames.add(k.toLowerCase());
      }
    }
    if (manifest.auth.type === "apiKey") {
      const h = (typeof connection?.headerName === "string" && connection.headerName.trim()) || manifest.auth.headerName || "x-api-key";
      authHeaderNames.add(h.toLowerCase());
    }
    if (connection && typeof connection.headerName === "string" && connection.headerName.trim()) {
      authHeaderNames.add(connection.headerName.trim().toLowerCase());
    }

    if (connection) {
      if (typeof connection.app === "string" && connection.app.trim() && appOfConnection(connection.app) !== manifest.app) {
        throw new IntegrationCallError(`INTEGRATION_CONNECTION_MISMATCH: Connection belongs to app "${connection.app}", expected "${manifest.app}"`, {
          code: "INTEGRATION_CONNECTION_MISMATCH",
        });
      }
      collectConnectionSecretValues(connection, trackedSecrets);
      applyConnectionAuth(manifest, connection, requestHeaders, targetUrl, trackedSecrets, secretFieldNames);
    } else if (manifest.auth.type !== "none") {
      throw new IntegrationCallError(`INTEGRATION_CONNECTION_MISSING: Missing connection for integration "${manifest.app}"`, {
        code: "INTEGRATION_CONNECTION_MISSING",
      });
    }
  }

  return authHeaderNames;
}
