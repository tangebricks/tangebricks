// Story 4.25: the AGENTS.md and CLAUDE.md eject writes into every app (and so every npm create template).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { planEject } from "../src/index.ts";
import { AGENTS_FILE, CLAUDE_FILE, agentsMd, withMigratingDev } from "../src/agents-md.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DATE = "2026-12-20";
/** The presets `npm create @tangebricks` offers (packages/create/scripts/build-templates.ts OFFERED_PRESETS). */
const OFFERED = ["reference-ai-saas", "b2b-workspace-app"];
/** Paths AGENTS.md names that the folder does not hold until the user or a command makes them. */
const MADE_LATER = new Set([".dev.vars", "dist/"]);

const blueprintOf = (preset: string) =>
  JSON.parse(readFileSync(join(repoRoot, "presets", `${preset}.blueprint.json`), "utf8")) as { bricks: Array<string | { id: string }> };

function eject(preset: string, mode: "registry" | "vendor") {
  const plan = planEject({ blueprint: blueprintOf(preset), catalog, repoRoot, date: DATE, mode });
  if (!plan.ok) throw new Error(`${preset} (${mode}): ${plan.errors.join("\n")}`);
  return plan.files;
}

/** Inline code spans outside fenced blocks. */
function inlineCode(markdown: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    else if (!fenced) for (const m of line.matchAll(/`([^`]+)`/g)) out.push(m[1]!);
  }
  return out;
}

/** The problems with an app's AGENTS.md and CLAUDE.md, against the app's own files. */
function guideProblems(files: Record<string, string>): string[] {
  const problems: string[] = [];
  const guide = files[AGENTS_FILE];
  if (!guide) return ["no AGENTS.md"];
  if (!files[CLAUDE_FILE]?.startsWith("@AGENTS.md\n")) problems.push("CLAUDE.md does not import AGENTS.md on its first line");
  const scripts = (JSON.parse(files["package.json"]!) as { scripts: Record<string, string> }).scripts;
  for (const m of guide.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)) if (!Object.hasOwn(scripts, m[1]!)) problems.push(`npm run ${m[1]} is not a script`);
  // Story 4.26: `npm test` (npm's own shorthand for `npm run test`) names a script too.
  if (/`npm test`/.test(guide) && !Object.hasOwn(scripts, "test")) problems.push("npm test is not a script");
  for (const span of inlineCode(guide)) {
    if (!/^\.?[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_.-]+)*\/?$/.test(span) || !/[./]/.test(span)) continue; // not a path
    if (span.startsWith("node_modules/") || MADE_LATER.has(span)) continue;
    const path = span.replace(/\/$/, "");
    if (!Object.hasOwn(files, path) && !Object.keys(files).some((f) => f.startsWith(`${path}/`))) problems.push(`${span} is not in the app`);
  }
  for (const m of guide.matchAll(/https:\/\/github\.com\/tangebricks\/tangebricks\/blob\/main\/([^\s)#]+)(?:#([^\s)]+))?/g)) {
    const target = join(repoRoot, m[1]!);
    if (!existsSync(target)) problems.push(`${m[1]} is not in the repository`);
    else if (
      m[2] &&
      !readFileSync(target, "utf8")
        .split("\n")
        .some((l) => /^#+ /.test(l) && l.replace(/^#+ /, "").toLowerCase().replace(/\s+/g, "-") === m[2])
    )
      problems.push(`${m[1]} has no heading #${m[2]}`);
  }
  if (guide.includes("Do not edit")) problems.push('says "Do not edit" (the self-check refuses it)');
  return problems;
}

describe("story 4.25: AGENTS.md and CLAUDE.md in an ejected app", () => {
  test("withMigratingDev (npm create's dev applies the local migrations): rewrites the dev line and the new-table step, or throws", () => {
    const guide = eject("reference-ai-saas", "registry")[AGENTS_FILE]!;
    const rewired = withMigratingDev(guide);
    expect(rewired).toContain("- `npm run dev`: applies the migrations to a local D1 database, then runs the app on http://localhost:8787.");
    expect(rewired).toContain("Restart `npm run dev` to apply its migration.");
    expect(rewired).not.toContain("does not apply the migrations");
    expect(() => withMigratingDev(rewired)).toThrow("no plain npm run dev line");
  });

  test.each(OFFERED)("%s (registry mode, as npm create bakes it): every brick with its version and settings, real scripts and paths", (preset) => {
    const files = eject(preset, "registry");
    expect(guideProblems(files)).toEqual([]);
    const guide = files[AGENTS_FILE]!;
    const lock = JSON.parse(files["project.json"]!) as { project: string; bricks: Array<{ id: string; version: string; settings: Record<string, unknown> }> };
    for (const entry of blueprintOf(preset).bricks) {
      const id = typeof entry === "string" ? entry : entry.id;
      const brick = lock.bricks.find((b) => b.id === id)!;
      expect(brick, id).toBeDefined();
      const row = guide.split("\n").find((l) => l.startsWith(`| ${id} | `));
      expect(row, id).toBeDefined();
      expect(row).toContain(`| ${id} | ${catalog.bricks[id]!.manifest.version} |`);
      for (const [key, value] of Object.entries(brick.settings))
        expect(row, `${id}.${key}`).toContain(`${key}=${typeof value === "string" ? JSON.stringify(value) : String(value)}`);
      // Registry mode installs only published packages, and each published brick has a reference page.
      expect(row).toContain(`node_modules/${catalog.bricks[id]!.manifest.worker.package}/README.md`);
      expect(row).toContain(`docs/bricks/${id}.md`);
    }
    // The rules the issue names; the scoped() and permission rules the bricks follow; no app name (templates rename it).
    for (const phrase of [
      "Ask the user before every `npm run deploy`",
      "Never commit secrets or `.dev.vars`",
      "Test keys only",
      "Never edit files under `node_modules/`",
      "--vendor",
      "Never change a migration that has already run",
      "scoped(",
      "requirePermission",
      "npm run add-entity",
      "/mcp",
      "docs/start.txt",
      // Story 4.26: the tests, how they run, and that a failing one stops the deploy.
      "- `npm test`: runs the app's tests",
      "Run it after every change, and add a test for each route you add",
      "docs/test-your-app.md",
      "a failing test stops the deploy",
      "`test/app.test.ts`",
      // Story 4.28: how a failing request is found, and what never goes in a log.
      "Every response carries `x-request-id`; look that ID up in Workers Logs. Never log secrets, tokens, codes, emails or bodies.",
    ])
      expect(guide, phrase).toContain(phrase);
    expect(guide).not.toContain(lock.project);
    // Plain eject's `npm run dev` is `wrangler dev` alone: the guide says it applies no migration, and how a new table's
    // migration runs; the --vendor advice says it needs a checkout of the repository.
    expect(guide).toContain("It does not apply the migrations");
    expect(guide).toContain('Apply its migration locally (README.md, "Run locally"), then restart `npm run dev`.');
    expect(guide).not.toContain("Restart `npm run dev` to apply");
    expect(guide).toContain("from a checkout of the Tangebricks");
  });

  test("--vendor: the brick READMEs are the copies under vendor/, and the guide says to change the packages there", () => {
    const files = eject("reference-ai-saas", "vendor");
    expect(guideProblems(files)).toEqual([]);
    const guide = files[AGENTS_FILE]!;
    expect(guide).toContain("copies under `vendor/`");
    expect(guide).not.toContain("node_modules/@tangebricks/");
    expect(guide).toMatch(/`vendor\/[a-z-]+\/README\.md`/);
    // No add-entity script with --vendor (it needs the installed SDK): the guide gives the steps by hand instead.
    expect(guide).not.toContain("npm run add-entity");
    expect(guide).toContain("docs/add-a-table.md#by-hand");
  });

  test("every other preset that ejects gets a guide that passes the same checks", () => {
    const others = readdirSync(join(repoRoot, "presets"))
      .filter((f) => f.endsWith(".blueprint.json"))
      .map((f) => f.slice(0, -".blueprint.json".length))
      .filter((p) => !OFFERED.includes(p));
    const ejected: string[] = [];
    for (const preset of others) {
      const plan = planEject({ blueprint: blueprintOf(preset), catalog, repoRoot, date: DATE, mode: "vendor", allowStubIdentity: true });
      if (!plan.ok) continue; // refused naming the brick (eject.node.test.ts covers that)
      ejected.push(preset);
      expect(guideProblems(plan.files), preset).toEqual([]);
    }
    expect(ejected.length).toBeGreaterThan(0);
  });

  test("an app without /mcp, add-entity or a deploy-on-push workflow gets no section about them; a setting with | stays one cell", () => {
    const guide = agentsMd({
      files: { "package.json": JSON.stringify({ scripts: { dev: "wrangler dev", deploy: "wrangler deploy" } }), "src/index.ts": "" },
      bricks: [{ id: "some-brick", version: "1.0.0", settings: { list: "a|b", tick: "x`y" } }],
      packageOf: () => "@tangebricks/some-brick",
      mode: "registry",
      published: new Set(),
      binding: "DB",
    });
    expect(guide).not.toContain("/mcp");
    expect(guide).not.toContain("npm run add-entity");
    expect(guide).not.toContain("npm run typecheck");
    expect(guide).not.toContain("Pushing to main");
    expect(guide).toContain('| some-brick | 1.0.0 | `list="a\\|b"` `` tick="x`y" `` | `node_modules/@tangebricks/some-brick/README.md` |');
  });
});
