// Story 15.11: `tangebricks client`, run in an app made before created apps came with a typed client. It writes client/
// and its command, puts the check in front of `npm run typecheck`, and describes the app's tables in openapi.json as
// this release does (older releases described their answers wrongly). A file that is there already is kept.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { API_TYPES, generatedTypes, main as writeTypes } from "./api-client.ts";
import { describeTables } from "./app-openapi.ts";
import { CLIENT_LIBRARY, CLIENT_SCRIPT, clientFiles, withClientScripts } from "./ejected-files.ts";
import { runNpm } from "./write.ts";

const HEADER = "// Added by `npx @tangebricks/cli client`. This code is yours to edit.";

/** The command in `folder`; returns the exit code. */
export function addClient(argv: readonly string[], folder: string, log: (line: string) => void = (l) => console.log(l)): number {
  if (argv.length > 0) {
    log("usage: npx @tangebricks/cli@latest client   (in the app's folder)");
    return 2;
  }
  const read = (path: string) => readFileSync(join(folder, path), "utf8");
  const missing = ["package.json", "openapi.json"].filter((path) => !existsSync(join(folder, path)));
  if (missing.length > 0) {
    log(`tangebricks client: no ${missing.join(" and no ")} here; run it in the folder of an app made by npm create or eject`);
    return 1;
  }
  const files: Record<string, string> = {};
  let notes: string[];
  try {
    const scripts = withClientScripts(read("package.json"));
    notes = scripts.notes;
    files["package.json"] = scripts.text;
    // A client/ of the user's own can have a file of that name.
    if (existsSync(join(folder, API_TYPES)) && !generatedTypes(folder))
      throw new Error(`${API_TYPES} is there already and is not the generated one; rename it first`);
    const entities = existsSync(join(folder, "src/entities.json")) ? (JSON.parse(read("src/entities.json")) as unknown) : undefined;
    const described = entities === undefined ? { text: read("openapi.json"), kept: [] } : describeTables(read("openapi.json"), entities);
    files["openapi.json"] = described.text;
    if (described.kept.length > 0)
      notes.push(`openapi.json has your own description of ${described.kept.join(", ")}: it was kept, so check that it says what the route answers`);
  } catch (error) {
    log(`tangebricks client: ${(error as Error).message}; nothing was changed`);
    return 1;
  }
  for (const [path, text] of Object.entries(clientFiles(HEADER)))
    if (!existsSync(join(folder, path))) files[path] = text;
    else log(`tangebricks client: kept your ${path}`);
  const wrote = Object.keys(files).filter((path) => !existsSync(join(folder, path)) || read(path) !== files[path]);
  for (const path of wrote) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), files[path]!);
  }
  if (wrote.length > 0) log(`tangebricks client: wrote ${wrote.join(", ")}`);
  for (const note of notes) log(`tangebricks client: ${note}`);
  // An app that had the client already checks its types with its own copy of the generator, so that one writes them.
  const own = !wrote.includes(CLIENT_LIBRARY);
  const ran = own ? runNpm("node", [CLIENT_SCRIPT], folder, "pipe") : undefined;
  if (ran) log((ran.output ?? ran.error?.message ?? "").trim());
  const status = ran ? (ran.status ?? 1) : writeTypes([], folder, log);
  if (status === 0) log(`Call the API with createClient() from client/api.ts. After openapi.json changes, \`npm run client\` writes ${API_TYPES} again.`);
  return status;
}
