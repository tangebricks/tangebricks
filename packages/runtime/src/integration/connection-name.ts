// Story 14.33: which connection an app step names. A step that names one uses that one or fails; only a step that names none
// (or just its app) gets the connection saved for the app.
import type { IntegrationManifestFile, IntegrationOperation } from "@tangebricks/assembler";
import type { ExecutionContext } from "@tangebricks/sdk";
import { isPlainObject } from "./redaction.ts";
import { resolveParamValue } from "./request-build.ts";

/** The settings a step can name its connection in, in the order they count. */
const CONNECTION_FIELDS = ["connectionRef", "connection"] as const;

export type ConnectionChoice =
  /** No name: the app's connection. `given` is a name that only came with the data that reached the step: used when there is one. */
  | { kind: "app"; given?: string }
  | { kind: "project"; names: string[] }
  | { kind: "workspace"; app: string; name?: string; workspaceId?: string }
  /** Named by an expression, or in a form, that gives no name. */
  | { kind: "empty"; field: string };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
const sameApp = (name: string, app: string) => name.toLowerCase() === app.toLowerCase();

/** An operation's own parameter called `connection` (which login database to use, say) names no account. */
function isOwnParameter(field: string, operation: IntegrationOperation | undefined): boolean {
  return Boolean(operation?.params?.some((p) => p.name === field) || operation?.body?.fields?.some((f) => f.name === field));
}

export function connectionChoice(ctx: ExecutionContext, manifest: IntegrationManifestFile, operation?: IntegrationOperation): ConnectionChoice {
  const app = manifest.app;
  const own = CONNECTION_FIELDS.filter((field) => !isOwnParameter(field, operation) && Object.hasOwn(ctx.data, field));
  for (const field of own) {
    const value = ctx.data[field];
    // The expression in the setting found nothing (see markEmptyConnectionNames).
    if (value === undefined) return { kind: "empty", field };
    if (value === null || value === "" || (typeof value === "string" && value.trim() === "")) continue;
    if (typeof value === "string" || typeof value === "number") {
      const name = text(value);
      return sameApp(name, app) ? { kind: "app" } : { kind: "project", names: [name] };
    }
    if (!isPlainObject(value)) return { kind: "empty", field };
    const refApp = text(value.app);
    if (refApp && refApp !== app) throw new Error(`INTEGRATION_CONNECTION_MISMATCH: Connection reference targets app "${refApp}", expected "${app}"`);
    if (Object.hasOwn(value, "ref") && value.ref === undefined) return { kind: "empty", field };
    const names = [...new Set((text(value.ref) ? [value.ref] : [value.id, value.name]).map(text).filter(Boolean))];
    if (value.scope === "workspace") {
      return {
        kind: "workspace",
        app,
        ...(names[0] && !sameApp(names[0], app) ? { name: names[0] } : {}),
        ...(typeof value.workspaceId === "string" ? { workspaceId: value.workspaceId } : {}),
      };
    }
    return names.length === 0 || names.some((n) => sameApp(n, app)) ? { kind: "app" } : { kind: "project", names };
  }

  // The step's settings name none. A value that came with its data counts as before: used when there is such a connection.
  const given = resolveParamValue(ctx, "connectionRef") ?? resolveParamValue(ctx, "connection");
  if (isPlainObject(given)) {
    const refApp = text(given.app);
    if (refApp && refApp !== app) throw new Error(`INTEGRATION_CONNECTION_MISMATCH: Connection reference targets app "${refApp}", expected "${app}"`);
    if (given.scope === "workspace") return { kind: "workspace", app, ...(typeof given.workspaceId === "string" ? { workspaceId: given.workspaceId } : {}) };
    return { kind: "app", ...(text(given.ref) ? { given: text(given.ref) } : {}) };
  }
  return { kind: "app", ...(typeof given === "string" && given.trim() ? { given: given.trim() } : {}) };
}

/**
 * A step that names its connection with an expression that finds nothing names one that does not exist: it must not read as a
 * step that names none. The name becomes `undefined` in the resolved settings, which connectionChoice answers `empty` for.
 */
export function markEmptyConnectionNames(settings: unknown, resolved: unknown): void {
  if (!isPlainObject(settings) || !isPlainObject(resolved)) return;
  const field = "connectionRef";
  const isExpression = (value: unknown) => typeof value === "string" && value.includes("{{");
  const cameOutEmpty = (value: unknown) => value === undefined || value === null || (typeof value === "string" && value.trim() === "");
  if (isExpression(settings[field]) && cameOutEmpty(resolved[field])) resolved[field] = undefined;
  const [before, after] = [settings[field], resolved[field]];
  if (isPlainObject(before) && isPlainObject(after) && isExpression(before.ref) && cameOutEmpty(after.ref)) after.ref = undefined;
}
