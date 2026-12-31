// Story 15.12: create:check adds the account screens to an app `npm create` installed, with the published
// `tangebricks account`. `accountScreenProblems` runs it and leaves the app with the screens but without their built
// files, so that `npm run dev` has to build them; `accountPageProblems` then asks the running app for them.
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

type Ran = { status: number | null; output: string };
type Run = (command: "npm" | "npx", args: string[]) => Ran;

const PLACES = ["account", "public/account"];
const BUILT = "public/account/js";
const MAIN = "account/main.js";

/** Adds the screens, type-checks and builds the app with them and without them. The problems found. */
export function accountScreenProblems(folder: string, run: Run): string[] {
  const problems: string[] = [];
  const must = (what: string, ran: Ran) => {
    if (ran.status !== 0) problems.push(`${what} exited ${ran.status}:\n${ran.output.slice(-2000)}`);
    return ran.status === 0;
  };
  if (!must("npx @tangebricks/cli@latest account", run("npx", ["@tangebricks/cli@latest", "account"]))) return problems;
  if (!existsSync(join(folder, BUILT, MAIN))) problems.push(`the command built no ${BUILT}/${MAIN}`);
  must("npm run typecheck with the screens", run("npm", ["run", "typecheck"]));

  // Deleting them is all it takes to be without them.
  // In node_modules, where neither tsc nor wrangler looks for the app's own files.
  const aside = (path: string) => join(folder, "node_modules", `.aside-${path.replaceAll("/", "-")}`);
  for (const path of PLACES) renameSync(join(folder, path), aside(path));
  try {
    must("npm run typecheck without the screens", run("npm", ["run", "typecheck"]));
    must("npm run build without the screens", run("npm", ["run", "build"]));
  } finally {
    for (const path of PLACES) {
      rmSync(join(folder, path), { recursive: true, force: true });
      renameSync(aside(path), join(folder, path));
    }
  }

  rmSync(join(folder, BUILT), { recursive: true, force: true });
  must("npm run build with the screens", run("npm", ["run", "build"]));
  if (!existsSync(join(folder, BUILT, MAIN))) problems.push("npm run build did not build the screens first");
  if (!readFileSync(join(folder, ".gitignore"), "utf8").includes(`${BUILT}/`)) problems.push(`.gitignore does not name ${BUILT}/`);
  rmSync(join(folder, BUILT), { recursive: true, force: true });
  return problems;
}

/** Asks the running app for the page and its first script; the problems found. */
export async function accountPageProblems(base: string): Promise<string[]> {
  const problems: string[] = [];
  for (const [path, type, text] of [
    ["/account/", "text/html", "/account/js/account/main.js"],
    [`/${BUILT.slice("public/".length)}/${MAIN}`, "text/javascript", "import "],
  ] as const) {
    const answer = await fetch(`${base}${path}`);
    const body = await answer.text();
    if (answer.status !== 200 || !answer.headers.get("content-type")?.startsWith(type) || !body.includes(text))
      problems.push(`GET ${path} answered ${answer.status} ${answer.headers.get("content-type")}, not the account screens`);
    if (!answer.headers.get("content-security-policy")?.includes("script-src 'self'")) problems.push(`GET ${path} has no content security policy`);
  }
  return problems;
}
