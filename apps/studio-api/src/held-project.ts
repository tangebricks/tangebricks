// Story 14.37: a project as a request found it. What the request writes about its runs is stored only while the name is still
// that project's: each row is written in one transaction with that check, so a project that was deleted meanwhile, or the next
// one of the same name, never gets a row of it.
import { HTTPException } from "hono/http-exception";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import { shareTelemetryTables } from "@tangebricks/telemetry";
import { projectRemoved } from "./project-claim.ts";

export interface HeldProject {
  orgId: string;
  /** Answers the request 404 when the name is not this project's any more. */
  check(): Promise<void>;
  /** STUDIO_DB for whatever writes the project's runs, step events and logs: with `INSERT INTO`, not inside a batch. */
  telemetryDb(): Promise<D1Like>;
}

export function projectGone(project: string): HTTPException {
  const { status, error } = projectRemoved(project);
  return new HTTPException(status, { message: error.message, res: Response.json({ error }, { status }) });
}

const TELEMETRY_ROW = /^\s*INSERT INTO px_(runs|step_events|logs)\b/i;
const IS_THERE = "EXISTS (SELECT 1 FROM projects WHERE project_id = ?1 AND unique_id = ?2)";

export function heldProjectOf(db: D1Like, project: string, id: { orgId: string; uniqueId: string }): HeldProject {
  const check = async () => {
    const row = await db.prepare(`SELECT ${IS_THERE} AS hit`).bind(project, id.uniqueId).first<{ hit: number }>();
    if (Number(row?.hit) !== 1) throw projectGone(project);
  };
  const write = async <Row>(statement: D1Statement): Promise<D1Result<Row>> => {
    // Not valid JSON is an error, and an error in a batch undoes all of it.
    const stop = db.prepare(`SELECT json(CASE WHEN ${IS_THERE} THEN '1' ELSE 'the project is gone' END)`).bind(project, id.uniqueId);
    try {
      return (await db.batch([stop, statement]))[1] as D1Result<Row>;
    } catch (error) {
      await check();
      throw error;
    }
  };
  const guarded = (statement: D1Statement): D1Statement => ({
    bind: (...values) => guarded(statement.bind(...values)),
    run: () => write(statement),
    all: () => write(statement),
    first: async <Row>() => (await write<Row>(statement)).results[0] ?? null,
  });
  const guardedDb: D1Like = {
    prepare: (sql) => (TELEMETRY_ROW.test(sql) ? guarded(db.prepare(sql)) : db.prepare(sql)),
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
  return {
    orgId: id.orgId,
    check,
    telemetryDb: async () => {
      await shareTelemetryTables(guardedDb, db);
      return guardedDb;
    },
  };
}
