// Story 16.9: what a project's settings leave out of the data of its runs. Everything that stores runs, steps or logs in
// Studio goes through here first: runs in Studio, tests of a step, reports of deployed apps, what is pulled from one, logs.
import type { D1Like } from "@tangebricks/sdk";
import { REDACTED_PLACEHOLDER, insertStepEvent, insertStructuredLog, redactTelemetryPayload, upsertRunRecord } from "@tangebricks/telemetry";
import type { RawStructuredLogInput, RunRecord, StepEvent, StructuredLogEntry } from "@tangebricks/telemetry";
import { retentionSettingsOf } from "./retention-settings.ts";

export interface RunDataRules {
  /** "preview" or "production"; undefined when the sender did not say. */
  envName: "preview" | "production" | undefined;
  /** Whether the input and output of a step are stored. */
  keepStepData: boolean;
  /** Field names whose values are hidden, on top of those Studio always hides. */
  keys: string[];
}

/** The rules for data of one environment. An app deployed before 16.9 does not say which it is: then the stricter ones count. */
export async function runDataRules(db: D1Like, project: string, env: unknown): Promise<RunDataRules> {
  const settings = await retentionSettingsOf(db, project);
  const envName = env === "preview" || env === "production" ? env : undefined;
  return {
    envName,
    keepStepData: envName === "preview" || settings.production.captureStepIoInProd,
    keys: envName
      ? settings[envName].additionalRedactKeys
      : [...new Set([...settings.preview.additionalRedactKeys, ...settings.production.additionalRedactKeys])],
  };
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Hides the values of `keys` in a text, such as an error message, a body kept as text, or a preview that was cut off:
 * `"ssn":"1"`, `\"ssn\":\"1\"`, `ssn=1`, `ssn: 1`. Where a value ends cannot always be told, so more goes than the value: after
 * a name without quotes the rest of the line, and with an object, a list or a missing end the rest of the text.
 */
export function hideKeysInText(text: string, keys: readonly string[]): string {
  let out = text;
  for (const key of keys) {
    const name = escapeRegex(key);
    out = hideQuotedKey(out, new RegExp(`(?<!\\\\)(\\\\*)(["'])${name}\\1\\2\\s*(?:=>|[:=])\\s*`, "gi"));
    out = hideBareKey(out, new RegExp(`(?<![\\w"'-])${name}\\s*(?:=>|[:=])[^\\S\\n]*`, "gi"));
  }
  return out;
}

function hideBareKey(text: string, bareKey: RegExp): string {
  let out = "";
  let from = 0;
  for (let found = bareKey.exec(text); found; found = bareKey.exec(text)) {
    const start = found.index + found[0].length;
    out += text.slice(from, start) + REDACTED_PLACEHOLDER;
    const lineEnd = text.indexOf("\n", start);
    const line = text.slice(start, lineEnd === -1 ? undefined : lineEnd);
    const opened = /^(?:[{[]|$)|(?:[{[(]|[|>][+-]?)\s*$/.test(line) || (/^["'`]/.test(line) && line.indexOf(line[0]!, 1) === -1);
    if (lineEnd === -1 || (opened && !line.startsWith(REDACTED_PLACEHOLDER))) return out;
    from = lineEnd;
    bareKey.lastIndex = from;
  }
  return out + text.slice(from);
}

/** Whether a value that stops at `at` is really over there: `"ssn": 12 34` is not after the 12. */
function endsHere(text: string, at: number): boolean {
  const next = /[^\S\n]*(?:[,}\]\n]|$)/y;
  next.lastIndex = at;
  return next.test(text);
}

function hideQuotedKey(text: string, quotedKey: RegExp): string {
  let out = "";
  let from = 0;
  for (let found = quotedKey.exec(text); found; found = quotedKey.exec(text)) {
    const start = found.index + found[0].length;
    const quote = `${found[1]}${found[2]}`;
    out += `${text.slice(from, start)}${quote}${REDACTED_PLACEHOLDER}${quote}`;
    if (text.startsWith(quote, start)) {
      let end = text.indexOf(quote, start + quote.length);
      while (end !== -1 && text[end - 1] === "\\") end = text.indexOf(quote, end + 1);
      if (end === -1) return out;
      from = end + quote.length;
      if (!endsHere(text, from)) return out;
    } else {
      const plain = /[^\s,;}\]"'\\{[(|>]+/y;
      plain.lastIndex = start;
      if (!plain.test(text) || !endsHere(text, plain.lastIndex)) return out;
      from = plain.lastIndex;
    }
    quotedKey.lastIndex = from;
  }
  return out + text.slice(from);
}

function hideInTexts(value: unknown, keys: readonly string[]): unknown {
  if (typeof value === "string") return hideKeysInText(value, keys);
  if (Array.isArray(value)) return value.map((item) => hideInTexts(item, keys));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hideInTexts(item, keys)]));
  return value;
}

/** A value without the values of `keys`: by field name at every depth, and inside its texts. */
export const hideKeys = (value: unknown, keys: readonly string[]) =>
  keys.length === 0 ? value : hideInTexts(redactTelemetryPayload(value, { additionalRedactKeys: keys }), keys);

/** A step's input or output as it is stored: a JSON text, which may hold only the beginning of what the step had. */
function cleanPreview(text: string, rules: RunDataRules): string {
  if (!rules.keepStepData) return "{}";
  if (rules.keys.length === 0) return text;
  try {
    return JSON.stringify(hideKeys(JSON.parse(text), rules.keys)) ?? "{}";
  } catch {
    return hideKeysInText(text, rules.keys);
  }
}

const cleanText = (text: string | null | undefined, rules: RunDataRules) => (text ? hideKeysInText(text, rules.keys) : (text ?? null));

const UTC_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
/** A time the clean-up can compare. The sender writes these, so one that is no date, or lies ahead, becomes now. */
export function comparableTime(time: string, nowMs = Date.now()): string {
  const ms = Date.parse(time);
  if (!Number.isFinite(ms) || ms > nowMs + 86_400_000) return new Date(nowMs).toISOString();
  return UTC_TIME.test(time) ? time : new Date(ms).toISOString();
}

export function cleanRun(run: RunRecord, rules: RunDataRules): RunRecord {
  return {
    ...run,
    startedAt: comparableTime(run.startedAt),
    ...(run.endedAt ? { endedAt: comparableTime(run.endedAt) } : {}),
    errorStack: cleanText(run.errorStack, rules),
  };
}

export function cleanStep(step: StepEvent, rules: RunDataRules): StepEvent {
  return {
    ...step,
    createdAt: comparableTime(step.createdAt),
    inputPreview: cleanPreview(step.inputPreview ?? "{}", rules),
    outputPreview: cleanPreview(step.outputPreview ?? "{}", rules),
    errorStack: cleanText(step.errorStack, rules),
  };
}

export function cleanLog(log: RawStructuredLogInput, rules: RunDataRules): RawStructuredLogInput {
  const fields = log.fields && Object.keys(log.fields).length > 0 ? log.fields : fieldsIn(log.fieldsJson);
  return {
    ...log,
    ...(log.ts ? { ts: comparableTime(log.ts) } : {}),
    message: hideKeysInText(String(log.message ?? ""), rules.keys),
    fields: hideKeys(fields, rules.keys) as Record<string, unknown>,
    fieldsJson: undefined,
    errorStack: cleanText(log.errorStack, rules),
  };
}

function fieldsIn(json: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json || "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface RunData {
  run?: RunRecord | undefined;
  events: StepEvent[];
  logs: StructuredLogEntry[];
}

/** Stores a report of a run after cleaning it, and gives what was stored: only that may be passed on. */
export async function storeRunData(
  db: D1Like,
  project: string,
  rules: RunDataRules,
  data: { runs?: readonly RunRecord[]; events?: readonly StepEvent[]; logs?: readonly RawStructuredLogInput[] },
): Promise<RunData & { runs: RunRecord[] }> {
  const stamp = { projectId: project };
  const runs = (data.runs ?? []).map((run) => cleanRun(run, rules));
  for (const run of runs) {
    await upsertRunRecord(db, run, stamp);
    // Only its end needs it: how long a run is kept counts from there. So a report of each step costs no more.
    if (rules.envName && (run.status === "succeeded" || run.status === "failed")) await markRunEnv(db, project, run.runId, rules.envName);
  }
  const events: StepEvent[] = [];
  for (const step of data.events ?? []) events.push(await insertStepEvent(db, cleanStep(step, rules), stamp));
  const logs: StructuredLogEntry[] = [];
  for (const log of data.logs ?? [])
    logs.push(await insertStructuredLog(db, { ...cleanLog(log, rules), ...(rules.envName ? { envName: rules.envName } : {}) }, {}, stamp));
  return { run: runs[0], runs, events, logs };
}

async function markRunEnv(db: D1Like, project: string, runId: string, envName: string): Promise<void> {
  await db.prepare("UPDATE px_runs SET env_name = ?3 WHERE run_id = ?1 AND project_id = ?2 AND env_name IS NOT ?3").bind(runId, project, envName).run();
}
