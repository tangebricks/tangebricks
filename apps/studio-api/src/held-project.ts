// Stories 14.37 and 14.42: a project as a request found it. A run keeps to the project it began in: what the request reads or
// writes of it goes through `db`, which does each statement in one transaction with a check that the name is still that
// project's. So nothing is read after a project was deleted, and the next one of the same name is never read or changed.
import { HTTPException } from "hono/http-exception";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import { shareTelemetryTables } from "@tangebricks/telemetry";
import { projectRemoved } from "./project-claim.ts";

export interface HeldProject {
  project: string;
  orgId: string;
  /** `projects.unique_id`: it goes with the row, so a later project of the same name has another one. */
  uniqueId: string;
  /** Answers the request 404 when the name is not this project's any more. */
  check(): Promise<void>;
  /** STUDIO_DB for this project only: every statement but one that makes or alters a table is refused once it is gone. */
  db: D1Like;
  /** The same database, with the tables of runs, step events and logs there. */
  telemetryDb(): Promise<D1Like>;
}

export function projectGone(project: string): HTTPException {
  const { status, error } = projectRemoved(project);
  return new HTTPException(status, { message: error.message, res: Response.json({ error }, { status }) });
}

/** Tables belong to Studio, not to a project. */
const TABLE_STATEMENT = /^\s*(CREATE|ALTER|DROP|PRAGMA)\b/i;
const IS_THERE = "EXISTS (SELECT 1 FROM projects WHERE project_id = ?1 AND unique_id = ?2)";

export function heldProjectOf(studioDb: D1Like, project: string, id: { orgId: string; uniqueId: string }): HeldProject {
  const check = async () => {
    const row = await studioDb.prepare(`SELECT ${IS_THERE} AS hit`).bind(project, id.uniqueId).first<{ hit: number }>();
    if (Number(row?.hit) !== 1) throw projectGone(project);
  };
  const inOneStep = async <Row>(statements: D1Statement[]): Promise<D1Result<Row>[]> => {
    // Not valid JSON is an error, and an error in a batch undoes all of it.
    const stop = studioDb.prepare(`SELECT json(CASE WHEN ${IS_THERE} THEN '1' ELSE 'the project is gone' END)`).bind(project, id.uniqueId);
    try {
      return (await studioDb.batch([stop, ...statements])).slice(1) as D1Result<Row>[];
    } catch (error) {
      await check();
      throw error;
    }
  };
  const bare = new WeakMap<D1Statement, D1Statement>();
  const guarded = (statement: D1Statement): D1Statement => {
    const one = async <Row>() => (await inOneStep<Row>([statement]))[0]!;
    const wrapped: D1Statement = {
      bind: (...values) => guarded(statement.bind(...values)),
      run: () => one(),
      all: () => one(),
      first: async <Row>() => (await one<Row>()).results[0] ?? null,
    };
    bare.set(wrapped, statement);
    return wrapped;
  };
  const db: D1Like = {
    prepare: (sql) => (TABLE_STATEMENT.test(sql) ? studioDb.prepare(sql) : guarded(studioDb.prepare(sql))),
    batch: (statements) => inOneStep(statements.map((s) => bare.get(s) ?? s)),
    exec: (sql) => guarded(studioDb.prepare(sql)).run(),
  };
  return {
    project,
    orgId: id.orgId,
    uniqueId: id.uniqueId,
    check,
    db,
    telemetryDb: async () => {
      await shareTelemetryTables(db, studioDb);
      return db;
    },
  };
}
