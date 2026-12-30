// Story 14.33: which connection an app step names. A step that names one uses that one or fails; only a step that names none
// (or just its app) gets the connection saved for the app.
import type { IntegrationManifestFile, IntegrationOperation } from "@tangebricks/assembler";
import type { ExecutionContext } from "@tangebricks/sdk";
import { isPlainObject } from "./redaction.ts";
import { resolveParamValue } from "./request-build.ts";

/** The settings a step can name its connection in, in the order they count. */
const CONNECTION_FIELDS = ["connectionRef", "connection"] as const;

export type ConnectionChoice =
  /**
   * No name: the app's connection. `given` is looked at first: a name that came with the data that reached the step, or
   * (`own`) the app's name as the settings spell it, which a saved connection can have too.
   */
  | { kind: "app"; given?: string; own?: boolean }
  | { kind: "project"; names: string[] }
  | { kind: "workspace"; app: string; name?: string; workspaceId?: string }
  /** Named by an expression, or in a form, that gives no name. */
  | { kind: "empty"; field: string };

type Fields = Record<string, unknown>;
/** The fields of a connection reference that say something about it; `ref`, `id` and `name` name it. */
const NAME_FIELDS = ["ref", "id", "name"] as const;
const REFERENCE_FIELDS: readonly string[] = [...NAME_FIELDS, "app", "scope", "workspaceId"];

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
const isBlank = (value: unknown): boolean => value === undefined || value === null || (typeof value === "string" && value.trim() === "");
const isExpression = (value: unknown): boolean => typeof value === "string" && value.includes("{{");
const isAppName = (name: string, app: string) => name.replace(/^project:/, "").toLowerCase() === app.toLowerCase();

/** An operation's own parameter called `connection` (which login database to use, say) names no account. */
function isOwnParameter(field: string, operation: IntegrationOperation | undefined): boolean {
  return Boolean(operation?.params?.some((p) => p.name === field) || operation?.body?.fields?.some((f) => f.name === field));
}

/** The settings of a step whose connection is named by an expression: the whole setting, or a name inside a reference. */
const namedByExpression = new WeakMap<object, ReadonlyMap<string, "whole" | "part">>();

/**
 * Notes which connection settings hold an expression. One that finds nothing names a connection that does not exist, and must
 * not read as a step that names none; the resolved settings alone do not tell the two apart.
 */
export function noteConnectionExpressions(settings: unknown, resolved: unknown): void {
  if (!isPlainObject(settings) || !isPlainObject(resolved)) return;
  const noted = new Map<string, "whole" | "part">();
  for (const field of CONNECTION_FIELDS) {
    const value = settings[field];
    if (isExpression(value)) noted.set(field, "whole");
    else if (isPlainObject(value) && NAME_FIELDS.some((name) => isExpression(value[name]))) noted.set(field, "part");
  }
  if (noted.size > 0) namedByExpression.set(resolved, noted);
}

function mismatch(refApp: string, app: string): Error {
  return new Error(`INTEGRATION_CONNECTION_MISMATCH: Connection reference targets app "${refApp}", expected "${app}"`);
}

/** The names, of those given, that are more than the app's own; none of them: the app's connection. */
function choiceOf(names: string[], app: string): ConnectionChoice {
  const others = names.filter((name) => !isAppName(name, app));
  if (others.length > 0) return { kind: "project", names: others };
  const spelled = names.map((name) => name.replace(/^project:/, "")).find((name) => name !== app);
  return { kind: "app", ...(spelled ? { given: spelled, own: true } : {}) };
}

function referenceChoice(value: Fields, app: string, field: string, expression: "whole" | "part" | undefined): ConnectionChoice {
  const refApp = text(value.app);
  if (refApp && refApp !== app) throw mismatch(refApp, app);
  const names = [...new Set([text(value.ref) || text(value.id) || text(value.name)].filter(Boolean))];
  const unreadable =
    NAME_FIELDS.some((name) => !isBlank(value[name]) && !text(value[name])) ||
    (Object.keys(value).length > 0 && !Object.keys(value).some((key) => REFERENCE_FIELDS.includes(key)));
  if (names.length === 0 && (unreadable || expression === "part" || (expression === "whole" && !refApp))) return { kind: "empty", field };
  if (value.scope !== "workspace") return choiceOf(names, app);
  const name = names.find((n) => !isAppName(n, app));
  return {
    kind: "workspace",
    app,
    ...(name ? { name } : {}),
    ...(typeof value.workspaceId === "string" ? { workspaceId: value.workspaceId } : {}),
  };
}

export function connectionChoice(ctx: ExecutionContext, manifest: IntegrationManifestFile, operation?: IntegrationOperation): ConnectionChoice {
  const app = manifest.app;
  const noted = namedByExpression.get(ctx.data);
  for (const field of CONNECTION_FIELDS) {
    if (isOwnParameter(field, operation)) continue;
    const value = ctx.data[field];
    const expression = noted?.get(field);
    if (isBlank(value)) {
      if (expression) return { kind: "empty", field };
      continue;
    }
    if (isPlainObject(value)) return referenceChoice(value, app, field, expression);
    const name = text(value);
    return name ? choiceOf([name], app) : { kind: "empty", field };
  }

  // The step's settings name none. A value that came with its data counts as before: used when there is such a connection.
  const given = resolveParamValue(ctx, "connectionRef") ?? resolveParamValue(ctx, "connection");
  if (isPlainObject(given)) {
    const refApp = text(given.app);
    if (refApp && refApp !== app) throw mismatch(refApp, app);
    if (given.scope === "workspace") return { kind: "workspace", app, ...(typeof given.workspaceId === "string" ? { workspaceId: given.workspaceId } : {}) };
    return { kind: "app", ...(text(given.ref) ? { given: text(given.ref) } : {}) };
  }
  return { kind: "app", ...(typeof given === "string" && given.trim() ? { given: given.trim() } : {}) };
}
