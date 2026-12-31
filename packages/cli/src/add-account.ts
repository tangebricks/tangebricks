// Story 15.12: `tangebricks account`, run in an app's folder. It adds ready-made account screens (screens/ in this
// package) as files of the app: account/ (TypeScript on the typed client) and public/account/ (the page and its styles).
//
// Only an app whose owner runs this gets them, and nothing it writes is written again: a file that is there is kept, and
// `tangebricks upgrade` does not know these files. Run again, it adds the screens of bricks the app got since.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ASSETS_BINDING, ASSETS_CONFIG } from "@tangebricks/assembler/assets";
import { ACCOUNT_SCRIPT, ASSETS_MODULE, accountCommand, assetsModule, wireAssets } from "./ejected-files.ts";
import { runNpm } from "./write.ts";

/**
 * The groups of screens (screens/groups.json; this command itself knows no brick). To add one: put its files in
 * screens/account/<folder>/ with a group.ts that exports `group`, and add an entry there. `needs` are routes the screens
 * call, as openapi.json names them; an app whose bricks are too old to describe their answers is told to upgrade first.
 * The first group is the sign-in, which every other one needs.
 */
interface ScreenGroupEntry {
  brick: string;
  folder: string;
  needs: string[];
  /** The folder of a group whose parts this one uses: it is added only together with that one. */
  with?: string;
  /** Names in the group's files, and the brick's setting that goes in their place. */
  fill?: Record<string, string>;
}

const HEADER = "// Added by `npx @tangebricks/cli account`. This code is yours to edit.";
const NAME = "__APP_NAME__";
const BUILD = `node ${ACCOUNT_SCRIPT}`;
const CHECK = `${BUILD} --check`;
const BUILT = "public/account/js/";
const HOME = "public/index.html";
/** The app's own code answers its home page, so a file there would never be shown. */
const HOME_ROUTE = /\.(?:get|all|on)\(\s*(?:"GET",\s*)?["'`]\/["'`]/;
/** Routes of the owner's at the top: one of them may be the home page. */
const HOME_ELSEWHERE = /\.route\(\s*["'`]\/["'`]/;
const GROUPS_FILE = "account/groups.ts";
/** Beside src/ and beside dist/ alike. */
const SCREENS = fileURLToPath(new URL("../screens/", import.meta.url));
const GROUPS_LIST = "groups.json";
const screenGroups = (): ScreenGroupEntry[] => JSON.parse(readFileSync(join(SCREENS, GROUPS_LIST), "utf8")) as ScreenGroupEntry[];

type Json = Record<string, unknown>;

/** The value of JSON with comments and trailing commas (wrangler.jsonc, tsconfig.json). */
function parseJsonc(name: string, text: string): Json {
  const { config, error } = ts.parseConfigFileTextToJson(name, text) as { config?: Json; error?: ts.Diagnostic };
  if (!config || error) throw new Error(`${name} cannot be read`);
  return config;
}

/** `text` with `key: value` as the first entry of the object at `path`; comments and everything else stay as they are. */
export function withEntry(name: string, text: string, path: readonly string[], key: string, value: unknown): string {
  const source = ts.parseJsonText(name, text);
  let at: ts.Expression | undefined = source.statements[0]?.expression;
  for (const step of path)
    at = (at as ts.ObjectLiteralExpression).properties
      .filter(ts.isPropertyAssignment)
      .find((property) => ts.isStringLiteral(property.name) && property.name.text === step)?.initializer;
  if (!at || !ts.isObjectLiteralExpression(at)) throw new Error(`${name} has no object at ${path.join(".") || "its top"}`);
  const open = at.getStart(source) + 1;
  const pad = "  ".repeat(path.length + 1);
  const entry = `${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replaceAll("\n", `\n${pad}`)}`;
  const last = at.properties.length === 0 ? `\n${pad.slice(2)}` : ",";
  return `${text.slice(0, open)}\n${pad}${entry}${last}${text.slice(open)}`;
}

/** account/groups.ts for these groups' folders. */
function groupsFile(folders: readonly string[]): string {
  const name = (folder: string) => folder.replace(/-(.)/g, (_, letter: string) => letter.toUpperCase());
  return [
    "// Which screens there are, in the order of the links on the first one. Take a line out to leave a group out.",
    'import type { ScreenGroup } from "./frame/app.ts";',
    ...folders.map((folder) => `import { group as ${name(folder)} } from "./${folder}/group.ts";`),
    "",
    `export const groups: ScreenGroup[] = [${folders.map(name).join(", ")}];`,
    "",
  ].join("\n");
}

/** The files under screens/, by their place in the app. */
function screenFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(SCREENS, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && entry.name !== GROUPS_LIST) {
      const full = join(entry.parentPath, entry.name);
      files[full.slice(SCREENS.length).replaceAll("\\", "/")] = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
    }
  return files;
}

/** wrangler.jsonc that serves public/ and builds the screens first. */
function withPages(text: string): { text: string; binding: string; notes: string[] } {
  const file = "wrangler.jsonc";
  const notes: string[] = [];
  const config = parseJsonc(file, text);
  const envs = Object.entries((config.env ?? {}) as Record<string, Json>);
  // An env has its own bindings and may have its own build, and wrangler.jsonc of `npm create` repeats them in each.
  const places: Array<{ path: string[]; at: Json }> = [...envs.map(([name, at]) => ({ path: ["env", name], at })), { path: [], at: config }];
  const top = config.assets as { binding?: unknown } | undefined;
  const binding = typeof top?.binding === "string" ? top.binding : ASSETS_BINDING;
  let out = text;
  for (const { path, at } of places) {
    const where = [...path, "assets"].join(".");
    const assets = at.assets as { directory?: unknown; binding?: unknown; run_worker_first?: unknown } | undefined;
    if (!assets) {
      // An env without assets takes those at the top.
      if (path.length === 0 || !top) out = withEntry(file, out, path, "assets", { directory: "public", binding, ...ASSETS_CONFIG });
      continue;
    }
    if (String(assets.directory).replace(/^\.\/|\/$/g, "") !== "public")
      throw new Error(`${file} serves the folder ${String(assets.directory)}; the screens need \`${where}.directory\` to be public`);
    if (assets.binding === undefined) out = withEntry(file, out, [...path, "assets"], "binding", binding);
    else if (assets.binding !== binding) notes.push(`${file}: ${where}.binding is not ${binding}, so the pages are not served there`);
    if (assets.run_worker_first !== true)
      notes.push(`${file}: set ${where}.run_worker_first to true, or the pages are served without the security headers of ${ASSETS_MODULE}`);
  }
  // With a build command wrangler watches only these folders: without src, `npm run dev` would no longer see changes to the app.
  if (!config.build) out = withEntry(file, out, [], "build", { command: BUILD, watch_dir: ["src", "account", "client"] });
  for (const { path, at } of places) {
    const build = at.build as { command?: unknown } | undefined;
    if (build && !String(build.command).includes(BUILD))
      notes.push(`${file} has a build command of its own at ${[...path, "build"].join(".")}: add \`${BUILD}\` to it, or the pages are not built`);
  }
  return { text: out, binding, notes };
}

/** package.json with the `account` script, and the screens in `npm run typecheck`. */
function withScripts(text: string): { text: string; notes: string[] } {
  const pkg = parseJsonc("package.json", text) as { scripts?: Record<string, string> };
  const scripts = { ...pkg.scripts };
  const notes: string[] = [];
  if (scripts.account === undefined) scripts.account = BUILD;
  else if (scripts.account !== BUILD) notes.push(`package.json has an "account" script of its own: run \`${BUILD}\` to build the pages`);
  if (scripts.typecheck === undefined) notes.push(`add \`${CHECK}\` to the check you run`);
  else if (!scripts.typecheck.includes(CHECK)) scripts.typecheck = `${scripts.typecheck} && ${CHECK}`;
  return { text: JSON.stringify(scripts) === JSON.stringify(pkg.scripts) ? text : `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`, notes };
}

/** tsconfig.json without account/: those files run in a browser and have a tsconfig of their own. */
function withoutAccount(text: string): string {
  const { exclude } = parseJsonc("tsconfig.json", text) as { exclude?: string[] };
  if (exclude?.some((one) => /^(?:\.\/)?account(?:\/|$)/.test(one))) return text;
  if (!exclude) return withEntry("tsconfig.json", text, [], "exclude", ["node_modules", "dist", ".wrangler", "public", "account"]);
  return text.replace(/("exclude"\s*:\s*\[)/, `$1${exclude.length > 0 ? '"account", ' : '"account"'}`);
}

/** Works out every file to write; throws, before anything is written, when the app cannot have the screens. */
function plan(folder: string): { files: Record<string, string>; kept: string[]; notes: string[] } {
  const has = (path: string) => existsSync(join(folder, path));
  const read = (path: string) => readFileSync(join(folder, path), "utf8").replace(/\r\n/g, "\n");
  const missing = ["package.json", "project.json", "openapi.json", "wrangler.jsonc", "tsconfig.json", "src/index.ts"].filter((path) => !has(path));
  if (missing.length > 0) throw new Error(`no ${missing.join(", no ")} here; run it in the folder of an app made by npm create or eject`);
  if (!has("client/api.ts") || !has("client/api.types.ts")) throw new Error("this app has no typed client yet; run `npx @tangebricks/cli@latest client` first");

  // A folder of that name with something else in it is not ours to fill, build and serve.
  const taken = (path: string) => new Error(`this app has a folder ${path}/ of its own, and the screens need that name; rename yours first`);
  const ours = ["account/main.ts", "account/frame/app.ts"].some((path) => has(path) && read(path).includes(HEADER));
  if (has("account") && !ours) throw taken("account");
  // js/ is built and not in git, so it can be left over from screens that were deleted.
  const pages = has("public/account") ? readdirSync(join(folder, "public/account")).filter((name) => name !== "js") : [];
  if (!ours && pages.length > 0 && !(has("public/account/links.js") && read("public/account/links.js").includes("reset-token"))) throw taken("public/account");

  const project = JSON.parse(read("project.json")) as { identity?: unknown; bricks?: Array<{ id: string; settings?: Json }> };
  const bricks = new Map((project.bricks ?? []).map((brick) => [brick.id, brick.settings ?? {}]));
  const every = screenGroups();
  const wantedGroups = every.filter((group) => bricks.has(group.brick));
  const groups = wantedGroups.filter((group) => !group.with || wantedGroups.some((other) => other.folder === group.with));
  if (groups[0] !== every[0]) throw new Error(`the screens sign people in with ${every[0]!.brick}, and this app does not have that brick`);
  if (typeof project.identity === "string" && project.identity !== every[0]!.brick)
    throw new Error(`the screens sign people in with ${every[0]!.brick}, and this app uses ${project.identity} for that`);
  const paths = (JSON.parse(read("openapi.json")) as { paths?: Record<string, Record<string, { responses?: Json }>> }).paths ?? {};
  for (const group of groups)
    for (const need of group.needs) {
      const [method, path] = need.split(" ") as [string, string];
      if (!Object.keys(paths[path]?.[method]?.responses ?? {}).some((status) => status.startsWith("2")))
        throw new Error(
          `openapi.json does not say what ${need} answers: the app's ${group.brick} is too old. Run \`npx @tangebricks/cli@latest upgrade --apply\` first`,
        );
    }

  const notes: string[] = [];
  for (const group of wantedGroups)
    if (!groups.includes(group))
      notes.push(`no screens for ${group.brick}: they need ${every.find((other) => other.folder === group.with)!.brick}, which this app does not have`);
  const files: Record<string, string> = {};
  const kept: string[] = [];
  const appName = String((JSON.parse(read("package.json")) as { name?: unknown }).name ?? "My app").replace(/[^\w .-]/g, "");
  const mine = new Set<string>(groups.map((group) => group.folder));
  const others = new Set<string>(every.map((group) => group.folder).filter((name) => !mine.has(name)));
  for (const [path, text] of Object.entries(screenFiles())) {
    if (others.has(path.split("/")[1]!)) continue;
    const group = groups.find(({ folder }) => path.startsWith(`account/${folder}/`));
    let filled = text.replaceAll(NAME, appName);
    for (const [name, setting] of Object.entries(group?.fill ?? {}))
      filled = filled.replaceAll(name, JSON.stringify(bricks.get(group!.brick)![setting] ?? null));
    const ours = `${path.endsWith(".ts") ? `${HEADER}\n` : ""}${filled}`;
    if (!has(path)) files[path] = ours;
    // Somebody who has a home page keeps it, without a word.
    else if (path !== HOME && read(path) !== ours) kept.push(path);
  }
  for (const [path, text] of Object.entries(accountCommand(HEADER))) if (!has(path)) files[path] = text;

  const folders = groups.map((group) => group.folder);
  const wanted = `${HEADER}\n${groupsFile(folders)}`;
  if (!has(GROUPS_FILE)) files[GROUPS_FILE] = wanted;
  else {
    const now = read(GROUPS_FILE);
    const absent = folders.filter((name) => !now.includes(`./${name}/group.ts`));
    const untouched = now === `${HEADER}\n${groupsFile(folders.filter((name) => !absent.includes(name)))}`;
    if (absent.length > 0 && untouched) files[GROUPS_FILE] = wanted;
    else
      for (const name of absent)
        if (files[`account/${name}/group.ts`]) notes.push(`you changed ${GROUPS_FILE}: add the group of ./${name}/group.ts to it to show those screens`);
  }

  const wrangler = withPages(read("wrangler.jsonc"));
  const scripts = withScripts(read("package.json"));
  notes.push(...wrangler.notes, ...scripts.notes);
  files["wrangler.jsonc"] = wrangler.text;
  files["package.json"] = scripts.text;
  files["tsconfig.json"] = withoutAccount(read("tsconfig.json"));
  const ignored = has(".gitignore") ? read(".gitignore") : "";
  if (!ignored.split("\n").includes(BUILT)) files[".gitignore"] = `${ignored}${ignored === "" || ignored.endsWith("\n") ? "" : "\n"}${BUILT}\n`;
  const entry = read("src/index.ts");
  if (!has(ASSETS_MODULE)) {
    // Somebody with a not-found handler of their own has put the call in it already, as docs/account-screens.md shows.
    const wired = entry.includes("serveAsset(") ? entry : wireAssets(entry, wrangler.binding);
    if (!wired)
      throw new Error(
        "src/index.ts was changed so that this command cannot add the serving of public/ to it (a not-found handler of your own, for example). docs/account-screens.md says what to add, then run this again",
      );
    files["src/index.ts"] = wired;
    files[ASSETS_MODULE] = assetsModule(HEADER);
  }
  // The app's emails link to the home page, with the token after the #.
  if (HOME_ROUTE.test(entry)) delete files[HOME];
  if (has(HOME) || HOME_ROUTE.test(entry) || HOME_ELSEWHERE.test(entry)) {
    const pagesText = (has("public") ? readdirSync(join(folder, "public"), { recursive: true, encoding: "utf8" }) : [])
      .filter((path) => /\.(?:html|m?js)$/.test(path) && !path.replaceAll("\\", "/").startsWith("account/"))
      .map((path) => read(join("public", path)));
    if (!pagesText.some((text) => text.includes("/account/links.js") || text.includes("reset-token")))
      notes.push(
        'emailed links open your home page: add <script src="/account/links.js"></script> to its <head>, so that it sends them on to the account screens',
      );
  }
  for (const path of Object.keys(files)) if (has(path) && read(path) === files[path]) delete files[path];
  return { files, kept, notes };
}

/** The command in `folder`; returns the exit code. */
export function addAccount(argv: readonly string[], folder: string, log: (line: string) => void = (l) => console.log(l)): number {
  const say = (line: string) => log(`tangebricks account: ${line}`);
  if (argv.length > 0) {
    log("usage: npx @tangebricks/cli@latest account   (in the app's folder)");
    return 2;
  }
  let planned: ReturnType<typeof plan>;
  try {
    planned = plan(folder);
  } catch (error) {
    say(`${(error as Error).message}; nothing was changed`);
    return 1;
  }
  const { files, kept, notes } = planned;
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    const crlf = existsSync(join(folder, path)) && readFileSync(join(folder, path), "utf8").includes("\r\n");
    writeFileSync(join(folder, path), crlf ? text.replaceAll("\n", "\r\n") : text);
  }
  const wrote = Object.keys(files).sort();
  say(wrote.length > 0 ? `wrote ${wrote.join(", ")}` : "the screens are there already; nothing was changed");
  for (const path of kept) say(`kept your ${path}`);
  for (const note of notes) say(note);
  if (existsSync(join(folder, "node_modules"))) {
    const built = runNpm("node", [ACCOUNT_SCRIPT], folder, "pipe");
    if (built.status !== 0) {
      log((built.output ?? built.error?.message ?? "").trim());
      say("the files are written, but the screens do not build yet; see above");
      return 1;
    }
  }
  log("Run `npm run dev` and open http://localhost:8787/account/. The code is in account/, the colours are in public/account/styles.css.");
  return 0;
}
