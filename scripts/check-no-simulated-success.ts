// Story 11.20 (R16): no simulated success left in Studio. Studio once showed success it had not checked: the '4/4
// Verified' token line, the Case B preview widget (case-b-widget-preview, caseBPreviewStates), and client calls that
// could send the fake deploy client's test hooks (simulatedStatus, simulateOutOfBand). This check fails if any of them
// comes back, in studio-web's source and in its production bundle (a real `vite build`).
//
//   node scripts/check-no-simulated-success.ts             the source (apps/studio-web/src)
//   node scripts/check-no-simulated-success.ts --bundle    the source, then a production build into a temp dir
//   node scripts/check-no-simulated-success.ts --bundle-dir <dir>    the source and an existing build
//
// The hooks stay where they belong: studio-api honours them only with the fake deploy client (refused otherwise, see
// apps/studio-api/src/security/simulation-hooks.ts), and the tests that need them call the API directly. Tests and e2e
// specs are not scanned; only what ships is.
//
// A guard, not a proof: it catches these known fakes and close rewordings of them (any "N/N Verified", "N of N
// verified", any letter case), not every way a page could claim a success it did not check. The e2e spec
// no-simulated-success.spec.ts checks the rendered text as well.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const STUDIO_WEB = join(repoRoot, "apps", "studio-web");

export type SimulatedRule = "token-line" | "case-b-preview" | "simulation-hook";

export const SIMULATED_SUCCESS_RULES: ReadonlyArray<{ id: SimulatedRule; pattern: RegExp; why: string }> = [
  {
    id: "token-line",
    pattern: /\b\d+\s*\/\s*\d+\s*Verified\b|\bof\s+\d+\s+(?:permissions?\s+)?verified\b/i,
    why: "the token line claimed every permission verified without a check",
  },
  { id: "case-b-preview", pattern: /case-b-widget-preview|caseBPreviewStates/i, why: "the Case B preview showed connection states no API returned" },
  {
    id: "simulation-hook",
    pattern: /\bsimulatedStatus\b|\bsimulateOutOfBand\b/,
    why: "a test hook of the fake deploy client, never sent by shipped client code",
  },
];

export interface SimulatedFinding {
  file: string;
  line: number;
  rule: SimulatedRule;
  /** The match with a little context (a bundle's lines are long). */
  excerpt: string;
}

/** Every known fake in the given files. */
export function findSimulatedSuccess(files: ReadonlyArray<{ path: string; text: string }>): SimulatedFinding[] {
  const findings: SimulatedFinding[] = [];
  for (const file of files) {
    const lines = file.text.split("\n");
    lines.forEach((text, index) => {
      for (const rule of SIMULATED_SUCCESS_RULES) {
        const match = rule.pattern.exec(text);
        if (!match) continue;
        const from = Math.max(0, match.index - 40);
        findings.push({ file: file.path, line: index + 1, rule: rule.id, excerpt: text.slice(from, match.index + match[0].length + 40).trim() });
      }
    });
  }
  return findings;
}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".html"]);
const BUNDLE_EXTENSIONS = new Set([".js", ".mjs", ".html", ".css"]);

/** The files under `dir` with one of `extensions`, read, with paths relative to the repository. */
export function readTree(dir: string, extensions: ReadonlySet<string>): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (extensions.has(extname(name))) out.push({ path: relative(repoRoot, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(dir);
  return out;
}

/** studio-web's shipped source (the generated route tree included: it is code that ships). */
export function studioWebSource(): Array<{ path: string; text: string }> {
  return readTree(join(STUDIO_WEB, "src"), SOURCE_EXTENSIONS);
}

/** A production build of studio-web (its `build` script, `vite build`) into a temp dir; the caller removes it. */
function buildBundle(): string {
  const outDir = mkdtempSync(join(tmpdir(), "px-studio-web-bundle-"));
  // studio-web's own build script (`vite build`), into the temp dir.
  execFileSync("pnpm", ["run", "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"], {
    cwd: STUDIO_WEB,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, NODE_ENV: "production" },
  });
  return outDir;
}

function report(label: string, files: ReadonlyArray<{ path: string; text: string }>, minimum: number): boolean {
  if (files.length < minimum) {
    console.error(`[no-simulated-success] ${label}: only ${files.length} file(s) read (expected at least ${minimum}); nothing was really checked.`);
    return false;
  }
  const findings = findSimulatedSuccess(files);
  for (const f of findings) {
    const why = SIMULATED_SUCCESS_RULES.find((r) => r.id === f.rule)!.why;
    console.error(`[no-simulated-success] ${f.file}:${f.line} ${f.rule}: ${why}\n    ${f.excerpt}`);
  }
  if (findings.length === 0) console.log(`[no-simulated-success] ${label}: OK, ${files.length} files, no simulated success.`);
  return findings.length === 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ok = report("studio-web source", studioWebSource(), 100);
  const at = process.argv.indexOf("--bundle-dir");
  const given = at > 0 ? process.argv[at + 1] : undefined;
  if (given || process.argv.includes("--bundle")) {
    const dir = given ? resolve(given) : buildBundle();
    try {
      if (!existsSync(dir)) throw new Error(`no bundle at ${dir}`);
      const bundle = readTree(dir, BUNDLE_EXTENSIONS);
      // A real production build: its scripts, and the app's own words in them.
      const scripts = bundle.filter((f) => f.path.endsWith(".js") || f.path.endsWith(".mjs"));
      if (!scripts.some((f) => f.text.includes("Where your app runs"))) {
        console.error("[no-simulated-success] the bundle holds none of the Deploys page's words: not a studio-web build.");
        ok = false;
      }
      ok = report("studio-web production bundle", bundle, 2) && ok;
    } finally {
      if (!given) rmSync(dir, { recursive: true, force: true });
    }
  }
  process.exit(ok ? 0 : 1);
}
