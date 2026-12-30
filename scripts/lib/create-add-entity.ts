// Story 4.18: create:check runs `npm run add-entity` in each app `npm create` installed, before it type-checks, builds
// and starts the app: the table must be written (its declaration and its migration), and a second run for the same
// name must fail, say why, and change no file. The started app then proves the rest: `npm run dev` applies the new
// migration and /readyz answers 200 (the migration is registered), and the agent-access probe creates a row of this
// table over /mcp with an API key and reads it back over REST (it is in tools/list and openapi.json, bound to the key's
// workspace), while a request with no credential is refused.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The table create:check adds to every created app, and the fields it gives it. */
export const ADDED_TABLE = "field_notes";
const ADDED_TABLE_ARGS = [ADDED_TABLE, "title:text!", "done:boolean"];

/** Every file of the app but node_modules/ and wrangler's state, with its bytes' sha256. */
function appSnapshot(folder: string, at = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(folder, at), { withFileTypes: true })) {
    if (!at && (entry.name === "node_modules" || entry.name === ".wrangler" || entry.name === "dist")) continue;
    const rel = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, appSnapshot(folder, rel));
    else
      out[rel] = createHash("sha256")
        .update(readFileSync(join(folder, rel)))
        .digest("hex");
  }
  return out;
}

/**
 * Runs the command twice in `folder` with `run` (npm run add-entity -- <args>, returning its status and output). The
 * problems found; none when the first run added the table and the second changed nothing.
 */
export function addEntityProblems(folder: string, run: (args: string[]) => { status: number | null; output: string }): string[] {
  const problems: string[] = [];
  const before = appSnapshot(folder);
  const first = run(ADDED_TABLE_ARGS);
  if (first.status !== 0) return [`npm run add-entity ${ADDED_TABLE_ARGS.join(" ")} exited ${first.status}:\n${first.output.slice(-2000)}`];
  const after = appSnapshot(folder);
  const changed = Object.keys(after).filter((f) => after[f] !== before[f]);
  const migration = readdirSync(join(folder, "migrations")).find((f) => f.endsWith(`_entity__${ADDED_TABLE}.sql`));
  if (!migration) problems.push(`npm run add-entity wrote no migrations/*_entity__${ADDED_TABLE}.sql`);
  for (const expected of ["src/entities.json", "src/index.ts", "openapi.json", "client/api.types.ts", ...(migration ? [`migrations/${migration}`] : [])])
    if (!changed.includes(expected)) problems.push(`npm run add-entity did not write ${expected}`);
  if (existsSync(join(folder, "src", "privacy.generated.ts")) && !changed.includes("src/privacy.generated.ts"))
    problems.push("npm run add-entity did not write src/privacy.generated.ts");
  const second = run([ADDED_TABLE, "body:text"]);
  if (second.status === 0) problems.push("npm run add-entity for a table that exists exited 0");
  if (!second.output.includes(`entity "${ADDED_TABLE}" already exists`))
    problems.push(`the second npm run add-entity did not say the table exists:\n${second.output.slice(-1000)}`);
  const again = appSnapshot(folder);
  const touched = Object.keys({ ...after, ...again }).filter((f) => after[f] !== again[f]);
  if (touched.length > 0) problems.push(`the second npm run add-entity changed ${touched.join(", ")}`);
  return problems;
}
