// Story 16.8: the file with what Studio keeps about a person, or of an organization, as one JSON document.
//
// It is written while it is read: one project in memory at a time, and each batch of reads first asks again whether the person
// may still see it. Which tables and columns go in is decided in export-tables.ts. Nothing here writes to the database.
//
// The last entry of every file is "end". It says whether the file is complete, and for what is missing, how to get it. A file
// without it was cut off, and is no valid JSON either.
import type { D1Like, D1Result } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { fieldName } from "./blueprint-export.ts";
import type { BlueprintList, BlueprintPart } from "./blueprint-export.ts";
import { getBlueprintStub } from "./blueprint-stub.ts";
import { EXPORT_BLUEPRINT_TABLES, EXPORT_OBJECTS, EXPORT_TABLES } from "./export-tables.ts";
import type { ExportPart } from "./export-tables.ts";
import { STORED_OBJECTS, STORED_TABLES } from "./stored-data.ts";
import { orgSuspendedSql, personSuspendedSql } from "./suspension-sql.ts";

/**
 * What one file takes at most. Cloudflare allows 1,000 queries and calls a request on its free plan; a project takes two. The
 * rest is for a download that a browser can hold.
 */
export const EXPORT_LIMITS = { calls: 900, projects: 200, bytes: 64_000_000 };
const ROWS = 200;

type Scope = "person" | "organization" | "project";
type Row = Record<string, unknown>;
type Piece = string | Uint8Array;
interface Listed extends ExportPart {
  table: string;
  scope: Scope;
}

const listedIn = (scope: Scope): Listed[] =>
  Object.entries(EXPORT_TABLES).flatMap(([table, decided]) => (decided[scope] ? [{ ...decided[scope], table, scope }] : []));
const LISTS: Record<Scope, Listed[]> = { person: listedIn("person"), organization: listedIn("organization"), project: listedIn("project") };
const BLUEPRINT_LISTS: BlueprintList[] = ["blueprint", "revisions", "proposals"];
/** Lists that can be asked for by themselves, with `before`. */
export const listNames = (scope: Scope): string[] => [
  ...LISTS[scope].filter((list) => !list.single).map((list) => list.name),
  ...(scope === "project" ? ["revisions", "proposals"] : []),
];

export interface ExportCaller {
  id: string;
  email: string;
  sessionId: string;
  /** An operator is never kept out by a suspension (auth.ts). */
  operator: boolean;
}

/** What is asked for: the whole file, or the rest of one that said what was missing. */
export interface ExportRequest {
  list?: string;
  before?: string;
  project?: string;
  /** Only projects whose name comes after this one. */
  after?: string;
}

interface Missing {
  what: string;
  why: string;
  /** The address that gives it. */
  get?: string;
}

interface Run {
  env: StudioApiEnv;
  db: D1Like;
  caller: ExportCaller;
  now: string;
  /** Tables made on first use that are there. */
  madeLater: Set<string>;
  used: { calls: number; bytes: number };
  missing: Missing[];
  deletedMeanwhile: string[];
}

/** The person was signed out, suspended, or lost the role, or the organization was suspended or deleted. */
export class ExportAccessEnded extends Error {}

const orgUrl = (orgId: string, query: Record<string, string> = {}) => {
  const text = new URLSearchParams(query).toString();
  return `/api/orgs/${encodeURIComponent(orgId)}/export${text ? `?${text}` : ""}`;
};

// ---- What a value looks like in the file -------------------------------------------------------------------------------

const ADDRESS = /[^\s@"'<>(),;:\\/[\]{}]{1,64}@[\p{L}\p{N}.-]{1,190}\.\p{L}{2,24}/gu;
/** Fields of a log entry's details that are not for a file: they lead to a secret, a person's address or their network. */
const NOT_FOR_A_FILE =
  /hash|digest|fingerprint|bookmark|workspace_?id|hint|last4|cipher|passw|verifier|e-?mail|address|user-?agent|^ip$|^token$|secret$|(access|refresh|bearer|id)token$|api_?key/i;

/** `value` without other people's email addresses, and without fields that are not for a file. */
function cleaned(value: unknown, own: string): unknown {
  if (typeof value === "string")
    return value.includes("@") ? value.replace(ADDRESS, (found) => (found.toLowerCase() === own.toLowerCase() ? found : "(email address)")) : value;
  if (Array.isArray(value)) return value.map((entry) => cleaned(entry, own));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !NOT_FOR_A_FILE.test(key))
        .map(([key, entry]) => [cleaned(key, own), cleaned(entry, own)]),
    );
  return value;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return "(not readable)";
  }
}

const entry = (row: Row, own: string): Row =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([column]) => !column.startsWith("_"))
      .map(([column, value]) => [fieldName(column), cleaned(column.endsWith("_json") && typeof value === "string" ? parsed(value) : value, own)]),
  );

const field = (name: string, value: unknown) => `${JSON.stringify(name)}: ${JSON.stringify(value)}`;
/** One entry a line. */
const listField = (name: string, rows: readonly Row[]) =>
  rows.length === 0 ? `${JSON.stringify(name)}: []` : `${JSON.stringify(name)}: [\n${rows.map((row) => JSON.stringify(row)).join(",\n")}\n]`;

// ---- Reading -----------------------------------------------------------------------------------------------------------

interface Place {
  orgId?: string;
  project?: string;
}
interface Page {
  rows: Row[];
  /** The `before` that gives what comes next; null at the end. */
  next: string | null;
}

const quoted = (name: string) => `"${name}"`;

function whereOf(list: Listed): string {
  if (list.where) return list.where;
  const stored = STORED_TABLES[list.table]!;
  if (list.scope === "person") return `t.${quoted(stored.person!)} = ?1`;
  if (list.scope === "organization") return `t.${quoted(stored.org!)} = ?2`;
  // A name of a project can be used again: also the organization must be the one of the row, and have the project now.
  return `t.${quoted(stored.project!)} = ?3${stored.org ? ` AND t.${quoted(stored.org)} = ?2` : ""}
    AND EXISTS (SELECT 1 FROM projects p WHERE p.project_id = ?3 AND p.org_id = ?2)`;
}

function pageStatement(run: Run, list: Listed, place: Place, before: string | null, rows: number) {
  const [at, row = ""] = (before ?? "").split("~");
  const order = list.by ? quoted(list.by) : "rowid";
  const from = before === null ? "" : list.by ? ` AND t.${order} <= ?6 AND (t.${order} < ?6 OR t.rowid > ?7)` : ` AND t.rowid < ?6`;
  const fields = [
    ...list.columns.map((column) => `t.${quoted(column)} AS ${quoted(column)}`),
    ...Object.entries(list.also ?? {}).map(([name, sql]) => `${sql} AS ${quoted(name)}`),
    `t.${order} AS "_by"`,
    `t.rowid AS "_row"`,
  ];
  return bound(
    run.db,
    `SELECT ${fields.join(", ")} FROM ${quoted(list.table)} t WHERE (${whereOf(list)})${from}
     ORDER BY t.${order} DESC${list.by ? ", t.rowid" : ""} LIMIT ${rows + 1}`,
    [run.caller.id, place.orgId ?? "", place.project ?? "", run.caller.email.toLowerCase(), run.now, list.by ? at : Number(at), Number(row)],
  );
}

/** Binds as many of `values` as `sql` names (?1 to ?n): D1 refuses more. */
function bound(db: D1Like, sql: string, values: unknown[]) {
  const named = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])));
  return db.prepare(sql).bind(...values.slice(0, named));
}

const accessStatement = (run: Run, orgId?: string) =>
  bound(
    run.db,
    `SELECT EXISTS (SELECT 1 FROM "session" s WHERE s."id" = ?2 AND s."userId" = ?1) AND (?3 OR NOT ${personSuspendedSql("?1")})
     ${orgId === undefined ? "" : `AND EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ?4 AND user_id = ?1 AND role = 'owner') AND NOT ${orgSuspendedSql("?4")}`} AS ok`,
    [run.caller.id, run.caller.sessionId, Number(run.caller.operator), orgId ?? ""],
  );

/** Reads in one transaction, and only while the person may see it. */
async function read(run: Run, orgId: string | undefined, statements: ReturnType<D1Like["prepare"]>[]): Promise<D1Result[]> {
  run.used.calls += 1;
  const [access, ...answers] = await run.db.batch([accessStatement(run, orgId), ...statements]);
  if (Number((access?.results?.[0] as { ok?: number } | undefined)?.ok) !== 1) throw new ExportAccessEnded();
  return answers;
}

function pageOf(run: Run, list: Listed, answer: D1Result | undefined, rows: number): Page {
  const found = (answer?.results ?? []) as Row[];
  const taken = found.slice(0, rows);
  const last = found.length > rows ? taken.at(-1) : undefined;
  return {
    rows: taken.map((row) => entry(row, run.caller.email)),
    next: last ? (list.by ? `${String(last._by)}~${String(last._row)}` : String(last._row)) : null,
  };
}

const older = (what: string, most: number, get: string): Missing => ({ what: `Older entries of ${what}`, why: `One file has the newest ${most}.`, get });

/** Lists that fit in one batch, as fields. */
async function fieldsOf(
  run: Run,
  lists: readonly Listed[],
  place: Place,
  more: (list: Listed, before: string) => Missing,
  extra: D1Statements = [],
  missing: Missing[] = run.missing,
) {
  const there = lists.filter((list) => !list.page && (!STORED_TABLES[list.table]?.madeLater || run.madeLater.has(list.table)));
  const answers = await read(run, place.orgId, [...there.map((list) => pageStatement(run, list, place, null, list.most ?? ROWS)), ...extra]);
  const single = new Map<string, Row | null>();
  const fields = there.map((list, i) => {
    const page = pageOf(run, list, answers[i], list.most ?? ROWS);
    if (list.single) {
      single.set(list.name, page.rows[0] ?? null);
      return field(list.name, page.rows[0] ?? null);
    }
    if (page.next) missing.push(more(list, page.next));
    return listField(list.name, page.rows);
  });
  return { fields, single, extra: answers.slice(there.length) };
}
type D1Statements = ReturnType<D1Like["prepare"]>[];

/** A long list, page by page. What can't be read any more is written down as missing; the list is closed in any case. */
async function* longList(run: Run, list: Listed, place: Place, first: string | null, url: (before?: string) => string): AsyncGenerator<Piece> {
  const most = list.most ?? ROWS;
  const size = Math.min(list.page ?? most, most);
  yield `${JSON.stringify(list.name)}: [`;
  let before = first;
  let count = 0;
  try {
    for (;;) {
      const page = pageOf(run, list, (await read(run, place.orgId, [pageStatement(run, list, place, before, size)]))[0], size);
      if (page.rows.length > 0) yield `${count > 0 ? "," : ""}\n${page.rows.map((row) => JSON.stringify(row)).join(",\n")}`;
      count += page.rows.length;
      before = page.next;
      if (before === null) break;
      if (count >= most) {
        run.missing.push(older(list.name, most, url(before)));
        break;
      }
    }
  } catch (error) {
    run.missing.push({ what: `The rest of ${list.name}`, ...unread(error), get: url(before ?? undefined) });
  }
  yield "\n]";
}

function unread(error: unknown): { why: string } {
  if (error instanceof ExportAccessEnded)
    return { why: "While this file was made, you were signed out, your role changed, or the organization was suspended or deleted." };
  console.error("a part of an export could not be read:", error instanceof Error ? error.message : error);
  return { why: "Studio could not read it just now." };
}

// ---- Projects and organizations ---------------------------------------------------------------------------------------

async function blueprintOf(run: Run, project: string, orgId: string, lists: readonly BlueprintList[], before: string | null) {
  run.used.calls += 1;
  const query = new URLSearchParams({ lists: lists.join(","), ...(before === null ? {} : { before }) });
  const answer = await getBlueprintStub(run.env, project).fetch(`http://blueprint-do/export-part?${query}`);
  const about = answer.headers.get("x-part");
  if (!answer.ok || !about) throw new Error(`the blueprint answered ${answer.status}`);
  const part = JSON.parse(about) as Omit<BlueprintPart, "text">;
  const text = new Uint8Array(await answer.arrayBuffer());
  // Deleted and made again by somebody else between the two reads.
  if (part.orgId !== null && part.orgId !== orgId) return null;
  return { ...part, text };
}

/** The project's revision, or null when the organization does not have it now: asked when something was not found, or might not have been. */
async function revisionNow(run: Run, orgId: string, project: string): Promise<number | null> {
  const [found] = await read(run, orgId, [
    run.db.prepare("SELECT current_revision AS revision FROM projects WHERE project_id = ? AND org_id = ?").bind(project, orgId),
  ]);
  const row = found?.results?.[0] as { revision: number } | undefined;
  return row ? Number(row.revision) : null;
}

const unreadable = (count: number, project: string): Missing => ({
  what: `${count} values of project ${project}`,
  why: "They are stored in a form Studio can't read.",
});

/** One project as an object, whole or not at all: null when it is not there any more. */
async function projectObject(run: Run, orgId: string, project: string): Promise<Piece[] | null> {
  const missing: Missing[] = [];
  const url = (list: string, before: string | number) => orgUrl(orgId, { project, list, before: String(before) });
  const of = `project ${project}`;
  const { fields, single } = await fieldsOf(
    run,
    LISTS.project,
    { orgId, project },
    (list, before) => older(`${list.name} of ${of}`, list.most ?? ROWS, url(list.name, before)),
    [],
    missing,
  );
  const row = single.get("project");
  if (!row) return null;
  const blueprint = await blueprintOf(run, project, orgId, BLUEPRINT_LISTS, null);
  const notFound = !blueprint || (!blueprint.exists && Number(row.currentRevision) > 0);
  if (notFound && (await revisionNow(run, orgId, project)) === null) return null;
  if (!blueprint) throw new Error("the blueprint names another organization");
  for (const [list, before] of Object.entries(blueprint.more))
    missing.push({ what: `Older ${list} of ${of}`, why: "One file has the newest of each project.", get: url(list, before) });
  if (blueprint.unreadable > 0) missing.push(unreadable(blueprint.unreadable, project));
  if (notFound) missing.push({ what: `The blueprint of ${of}`, why: "Studio did not find it. Please report this." });
  run.missing.push(...missing);
  return ["{\n", fields[0]!, ",\n", blueprint.text, ...fields.slice(1).map((text) => `,\n${text}`), "\n}"];
}

const roomFor = (run: Run, calls: number) => run.used.calls + calls <= EXPORT_LIMITS.calls && run.used.bytes < EXPORT_LIMITS.bytes;

async function* projectList(run: Run, orgId: string, projects: readonly string[], url: (after: string) => string): AsyncGenerator<Piece> {
  yield `"projects": [`;
  let first = true;
  let previous = "";
  for (const [i, project] of projects.entries()) {
    if (i >= EXPORT_LIMITS.projects || (i > 0 && !roomFor(run, 12))) {
      run.missing.push({ what: "The other projects", why: "They did not fit into one file.", get: url(previous) });
      break;
    }
    try {
      const pieces = await projectObject(run, orgId, project);
      if (pieces === null) run.deletedMeanwhile.push(project);
      else {
        yield first ? "\n" : ",\n";
        yield* pieces;
        first = false;
      }
    } catch (error) {
      if (error instanceof ExportAccessEnded) {
        run.missing.push({ what: `Project ${project} and all after it`, ...unread(error) });
        break;
      }
      run.missing.push({ what: `Project ${project}`, ...unread(error), get: orgUrl(orgId, { project }) });
    }
    previous = project;
  }
  yield "\n]";
}

const projectsAfter = (run: Run, orgId: string, after: string) =>
  run.db
    .prepare(`SELECT project_id FROM projects WHERE org_id = ? AND project_id > ? ORDER BY project_id LIMIT ${EXPORT_LIMITS.projects + 1}`)
    .bind(orgId, after);
const namesOf = (answer: D1Result | undefined) => ((answer?.results ?? []) as Array<{ project_id: string }>).map((row) => row.project_id);

/** The fields of a whole organization. Throws only before its first piece. */
async function* organizationFields(run: Run, orgId: string): AsyncGenerator<Piece> {
  const url = (list: string) => (before?: string) => orgUrl(orgId, { list, ...(before ? { before } : {}) });
  const { fields, extra } = await fieldsOf(
    run,
    LISTS.organization,
    { orgId },
    (list, before) => older(`${list.name} of organization ${orgId}`, list.most ?? ROWS, url(list.name)(before)),
    [projectsAfter(run, orgId, "")],
  );
  yield `${fields.join(",\n")},\n`;
  yield* projectList(run, orgId, namesOf(extra[0]), (after) => orgUrl(orgId, { after }));
  for (const list of LISTS.organization.filter((l) => l.page)) {
    yield ",\n";
    yield* longList(run, list, { orgId }, null, url(list.name));
  }
}

// ---- The file ---------------------------------------------------------------------------------------------------------

const HOW_TO_READ = [
  'The last entry is "end". If it is not there, the file was cut off: download it again.',
  '"complete": true in it means that nothing is missing. Otherwise "missing" says what, why, and with "get" the address in this Studio that gives it to you, also within ten minutes after you sign in.',
  "Times are in UTC. People and agents are named by their id; the members and agent tokens say who that is.",
  'In what is not part of a blueprint, email addresses other than your own are replaced by "(email address)".',
  "Values of secrets, tokens, passwords and keys are never in the file, only names. Studio does not show them to anybody either.",
  "A blueprint, its revisions and its proposals are in it as you made them, with every text in them.",
];
const NOT_IN_STUDIO = {
  what: "Your apps, their databases and files",
  why: "They are in your own Cloudflare account, not in Studio. Export them there.",
};

const words = (scopes: readonly Scope[]) => ({
  ...Object.fromEntries(scopes.flatMap((scope) => LISTS[scope].map((list) => [list.name, list.what]))),
  ...(scopes.includes("project")
    ? {
        projects: "Each project with everything Studio keeps of it",
        blueprint: "The project as it is now",
        revisions: "Every change that was made to the blueprint, newest first",
        proposals: "Changes that were suggested, and what became of them",
      }
    : {}),
});
const leftOut = () => [
  NOT_IN_STUDIO,
  ...Object.entries(EXPORT_TABLES).flatMap(([table, { leftOut: why }]) => (why ? [{ what: STORED_TABLES[table]?.holds ?? table, why }] : [])),
  ...Object.entries(EXPORT_OBJECTS).flatMap(([name, why]) => (why ? [{ what: STORED_OBJECTS[name] ?? name, why }] : [])),
  { what: "Outputs of test runs that were kept for the next test", why: EXPORT_BLUEPRINT_TABLES.pinned_outputs!.leftOut! },
];

function begin(run: Run, title: string, whole: Scope[] | null): string {
  const about = {
    file: title,
    madeAt: run.now,
    madeBy: run.caller.id,
    howToRead: HOW_TO_READ,
    ...(whole ? { whatEachPartIs: words(whole), notInThisFile: leftOut() } : {}),
  };
  return `{\n"about": ${JSON.stringify(about, null, 2)}`;
}

const end = (run: Run) =>
  `,\n"end": ${JSON.stringify(
    {
      complete: run.missing.length === 0,
      missing: run.missing,
      ...(run.deletedMeanwhile.length > 0 ? { projectsDeletedMeanwhile: run.deletedMeanwhile } : {}),
    },
    null,
    2,
  )}\n}\n`;

/** One list from `before` on, or one project, or the projects after one: what an earlier file said was missing. */
async function* restOf(run: Run, scope: "person" | "organization", orgId: string | undefined, ask: ExportRequest): AsyncGenerator<Piece> {
  const { project, after } = ask;
  const url = (query: Record<string, string>) => (orgId ? orgUrl(orgId, query) : `/api/me/export?${new URLSearchParams(query)}`);
  yield begin(run, "A part of an earlier file", null);
  yield ",\n";
  if (ask.list === undefined) {
    // Asked again even for one project, so that an ended access refuses the request.
    const names = namesOf((await read(run, orgId, [projectsAfter(run, orgId!, after ?? "")]))[0]);
    yield* projectList(run, orgId!, project === undefined ? names : [project], (next) => url({ after: next }));
  } else if (project !== undefined && (ask.list === "revisions" || ask.list === "proposals")) {
    await read(run, orgId, []);
    const part = await blueprintOf(run, project, orgId!, [ask.list], ask.before ?? null);
    // Before anything of the list is sent, so that what fails here is an error and not half a file.
    const revision = await revisionNow(run, orgId!, project);
    yield part?.text ?? listField(ask.list, []);
    if (part && part.unreadable > 0) run.missing.push(unreadable(part.unreadable, project));
    if (revision === null) run.deletedMeanwhile.push(project);
    else if (!part || (!part.exists && revision > 0))
      run.missing.push({ what: `The ${ask.list} of project ${project}`, why: "Studio could not read them just now." });
    const next = part?.more[ask.list];
    if (next !== undefined)
      run.missing.push({ what: `Older ${ask.list}`, why: "They did not fit.", get: url({ project, list: ask.list, before: String(next) }) });
  } else {
    const list = LISTS[project === undefined ? scope : "project"].find((l) => l.name === ask.list)!;
    const place = { ...(orgId ? { orgId } : {}), ...(project === undefined ? {} : { project }) };
    yield* longList(run, list, place, ask.before ?? null, (before) =>
      url({ list: list.name, ...(project === undefined ? {} : { project }), ...(before ? { before } : {}) }),
    );
    // Without the project its lists are empty, which must not look like the whole of them.
    if (project !== undefined && run.missing.length === 0)
      try {
        if ((await revisionNow(run, orgId!, project)) === null) run.deletedMeanwhile.push(project);
      } catch (error) {
        run.missing.push({ what: `Whether this is all of ${list.name}`, ...unread(error), get: url({ project, list: list.name }) });
      }
  }
  yield end(run);
}

async function* organizationFile(run: Run, orgId: string): AsyncGenerator<Piece> {
  yield begin(run, "What Studio keeps of your organization", ["organization", "project"]);
  yield ",\n";
  yield* organizationFields(run, orgId);
  yield end(run);
}

export interface OwnOrganization {
  id: string;
  name: string;
  /** Why its contents are not in the person's file; null when they are. */
  closed: string | null;
}

async function* personFile(run: Run, alone: readonly OwnOrganization[]): AsyncGenerator<Piece> {
  yield begin(run, "What Studio keeps about you", ["person", "organization", "project"]);
  const url = (list: string) => (before?: string) => `/api/me/export?${new URLSearchParams({ list, ...(before ? { before } : {}) })}`;
  const { fields } = await fieldsOf(run, LISTS.person, {}, (list, before) => older(list.name, list.most ?? ROWS, url(list.name)(before)));
  yield `,\n${fields.join(",\n")}`;
  for (const list of LISTS.person.filter((l) => l.page)) {
    yield ",\n";
    yield* longList(run, list, {}, null, url(list.name));
  }
  yield `,\n"organizationsYouAreAloneIn": [`;
  let first = true;
  for (const { id, name, closed } of alone) {
    const what = `Organization ${name}`;
    if (closed) {
      run.missing.push({ what, why: closed });
      continue;
    }
    if (!roomFor(run, 20)) {
      run.missing.push({ what, why: "It did not fit into one file.", get: orgUrl(id) });
      continue;
    }
    const pieces = organizationFields(run, id);
    let piece: IteratorResult<Piece>;
    try {
      piece = await pieces.next();
    } catch (error) {
      run.missing.push({ what, ...unread(error), get: orgUrl(id) });
      continue;
    }
    yield first ? "\n{\n" : ",\n{\n";
    first = false;
    for (; !piece.done; piece = await pieces.next()) yield piece.value;
    yield "\n}";
  }
  yield `\n],\n"organizationsWithOthers": ${JSON.stringify(
    "What an organization with other people holds belongs to all of them, so it is not in this file. An owner downloads it in the organization's own file.",
  )}`;
  yield end(run);
}

export type ExportOf = { kind: "person"; alone: readonly OwnOrganization[] } | { kind: "organization"; orgId: string };

/**
 * The file as a stream. The first reads are made before this returns, so that what fails at once is an error and no file:
 * ExportAccessEnded, or what the database says.
 */
export async function exportStream(env: StudioApiEnv, caller: ExportCaller, of: ExportOf, ask: ExportRequest = {}): Promise<ReadableStream<Uint8Array>> {
  const db = env.STUDIO_DB;
  const run: Run = {
    env,
    db,
    caller,
    now: new Date().toISOString(),
    madeLater: new Set(),
    // What the request asked before, with an entry in the log of each organization.
    used: { calls: 20 + (of.kind === "person" ? of.alone.length : 0), bytes: 0 },
    missing: [],
    deletedMeanwhile: [],
  };
  const later = Object.keys(STORED_TABLES).filter((table) => STORED_TABLES[table]!.madeLater);
  const { results } = await db
    .prepare("SELECT name, sql LIKE '%org_id%' AS owned FROM sqlite_master WHERE type = 'table' AND name IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(later))
    .all<{ name: string; owned: number }>();
  for (const { name, owned } of results ?? []) {
    if (owned) run.madeLater.add(name);
    // An older database has the restore points without org_id until its next deploy.
    else if (ask.list === undefined && (of.kind === "organization" || of.alone.length > 0) && EXPORT_TABLES[name]?.project)
      run.missing.push({
        what: STORED_TABLES[name]!.holds,
        why: "This Studio has not written down yet which organization they belong to. It does so with its next deploy of a project.",
      });
  }

  const orgId = of.kind === "organization" ? of.orgId : undefined;
  const part = ask.list !== undefined || ask.after !== undefined || ask.project !== undefined;
  const pieces = part ? restOf(run, of.kind, orgId, ask) : of.kind === "organization" ? organizationFile(run, of.orgId) : personFile(run, of.alone);
  // The beginning, a comma, and the first thing that is read.
  const ready = [await pieces.next(), await pieces.next(), await pieces.next()];
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = ready.shift() ?? (await pieces.next());
          if (done) return controller.close();
          const bytes = typeof value === "string" ? encoder.encode(value) : value;
          run.used.bytes += bytes.byteLength;
          controller.enqueue(bytes);
        } catch (error) {
          // No "end": whoever reads the file sees that it was cut off.
          console.error("an export was cut off:", error instanceof Error ? error.message : error);
          controller.error(error);
        }
      },
      async cancel() {
        await pieces.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}
