// The names a project has a key or an account saved under, whatever its state.
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema } from "./blueprint-do.ts";

export async function savedKeyNames(db: D1Like, project: string): Promise<Set<string>> {
  await ensureStudioD1Schema(db);
  const tables = ["studio_secret_vault", "studio_connections_metadata", "px_connections"];
  const read = await db.batch(tables.map((table) => db.prepare(`SELECT ref FROM ${table} WHERE project_id = ?`).bind(project)));
  return new Set(read.flatMap((r) => (r.results ?? []).map((row) => (row as { ref: string }).ref)));
}
