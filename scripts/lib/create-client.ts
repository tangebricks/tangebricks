// Story 15.11: create:check uses the typed API client of an app `npm create` installed, after `npm run add-entity` added
// a table. `typedClientProblems` type-checks code that calls the new table, then the same code with a field the table
// does not have, then with an openapi.json that changed since the types were written: only the first may pass.
// `clientCallProblems` calls the running app with the app's own client/api.ts, once with an API key and once with a
// signed-in user's session cookie.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Ran = { status: number | null; output: string };
const PROBE = "client/create-check.ts";

/** Code that creates a row of `table` with `field` and reads the answer. */
const probe = (table: string, field: string) =>
  [
    'import { createClient } from "./api";',
    "",
    `export async function firstTitle(workspaceId: string): Promise<string | undefined> {`,
    "  const api = createClient({ workspaceId });",
    `  const made = await api.post("/api/${table}", { body: { ${field} } });`,
    "  if (!made.ok) throw new Error(made.error.message);",
    `  const rows = await api.get("/api/${table}", { query: { limit: 1 } });`,
    "  return rows.ok ? rows.data.items[0]?.title : undefined;",
    "}",
    "",
  ].join("\n");

/** Runs `npm run typecheck` (`run`) three times in `folder`, which it leaves as it was. The problems found. */
export function typedClientProblems(folder: string, table: string, run: () => Ran): string[] {
  const problems: string[] = [];
  const at = join(folder, PROBE);
  const openapiPath = join(folder, "openapi.json");
  const openapi = readFileSync(openapiPath, "utf8");
  try {
    writeFileSync(at, probe(table, 'title: "a", done: true'));
    const good = run();
    if (good.status !== 0) problems.push(`code that calls the added table does not type-check:\n${good.output.slice(-2000)}`);
    writeFileSync(at, probe(table, 'title: "a", colour: "red"'));
    const bad = run();
    if (bad.status === 0) problems.push("a field the table does not have passed npm run typecheck");
    else if (!/create-check\.ts.*TS2353.*colour/.test(bad.output))
      problems.push(`a wrong field failed npm run typecheck for another reason:\n${bad.output.slice(-2000)}`);
    rmSync(at);
    const doc = JSON.parse(openapi) as { paths: Record<string, unknown> };
    delete doc.paths[`/api/${table}/{id}`];
    writeFileSync(openapiPath, JSON.stringify(doc, null, 2));
    const old = run();
    if (old.status === 0) problems.push("npm run typecheck passed with types older than openapi.json");
    else if (!old.output.includes("Run `npm run client`")) problems.push(`old types: npm run typecheck does not say what to run:\n${old.output.slice(-1000)}`);
  } finally {
    rmSync(at, { force: true });
    writeFileSync(openapiPath, openapi);
  }
  return problems;
}

interface Answer {
  ok: boolean;
  status: number;
  data?: { item?: Record<string, unknown>; items?: Array<Record<string, unknown>>; total?: number; deleted?: boolean };
  error?: { code: string; message: string };
}
type Call = (path: string, options?: object) => Promise<Answer>;
interface Client {
  get: Call;
  post: Call;
  patch: Call;
  delete: Call;
}

/** Calls the running app with the client in `folder`, as each of `callers` (client options); the problems found. */
export async function clientCallProblems(folder: string, table: string, callers: Record<string, object>): Promise<string[]> {
  const { createClient } = (await import(pathToFileURL(join(folder, "client/api.ts")).href)) as { createClient: (options: object) => Client };
  const problems: string[] = [];
  for (const [who, options] of Object.entries(callers)) {
    const expect = (what: string, answer: Answer, right: boolean) => {
      if (!right) problems.push(`the client with ${who}: ${what} answered ${answer.status} ${JSON.stringify(answer.data ?? answer.error)}`);
    };
    const api = createClient(options);
    const made = await api.post(`/api/${table}`, { body: { title: `from the client, with ${who}` } });
    const fields = Object.keys(made.data?.item ?? {})
      .sort()
      .join();
    expect("a create", made, made.status === 201 && made.data?.item?.done === null && fields === "created_at,done,id,title,updated_at");
    const path = { id: String(made.data?.item?.id) };
    const changed = await api.patch(`/api/${table}/{id}`, { path, body: { done: true } });
    expect("an update", changed, changed.ok && changed.data?.item?.done === true);
    const rows = await api.get(`/api/${table}`, { query: { limit: 1 } });
    expect("a list", rows, rows.ok && rows.data?.items?.length === 1 && typeof rows.data.total === "number");
    const refused = await api.post(`/api/${table}`, { body: { title: 1 } });
    expect("a create with a wrong type", refused, refused.status === 400 && refused.error?.code === "VALIDATION_ERROR");
    const gone = await api.delete(`/api/${table}/{id}`, { path });
    expect("a delete", gone, gone.data?.deleted === true);
    const missing = await api.get(`/api/${table}/{id}`, { path });
    expect("a read of a deleted row", missing, missing.status === 404 && missing.error?.code === "NOT_FOUND");
  }
  return problems;
}
