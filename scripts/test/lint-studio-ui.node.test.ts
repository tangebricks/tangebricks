import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { checkStudioUi, lintStudioUiSource, loadStudioUiScale } from "../lint-studio-ui.ts";
import type { StudioUiRule } from "../lint-studio-ui.ts";
import {
  baselineGrowth,
  compareWithBaseline,
  loadBaseBaseline,
  lowerBaseline,
  parseUiBaseline,
  readUiBaseline,
  rekeyTells,
  serializeUiBaseline,
} from "../lib/ui-baseline.ts";
import type { UiBaseline } from "../lib/ui-baseline.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STUDIO_WEB = join(ROOT, "apps", "studio-web");
const TOKENS_JSON = join(STUDIO_WEB, "src", "design", "tokens.json");
const scale = loadStudioUiScale(TOKENS_JSON);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A throwaway studio-web: src files plus the real tokens.json. */
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "studio-ui-lint-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src", "design"), { recursive: true });
  writeFileSync(join(dir, "src", "design", "tokens.json"), readFileSync(TOKENS_JSON, "utf8"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

const empty = (): UiBaseline => ({ lint: {}, tells: {} });

function rulesOf(file: string, text: string): StudioUiRule[] {
  return lintStudioUiSource(file, text, scale).map((v) => v.rule);
}

describe("lint-studio-ui rules", () => {
  const seeded: Array<[StudioUiRule, string, string]> = [
    ["arbitrary-value", "src/pages/x/index.tsx", `export const A = () => <div className="bg-[#123456] p-2" />;`],
    ["arbitrary-value", "src/pages/x/index.tsx", `export const A = () => <div className="h-[13px]" />;`],
    ["arbitrary-value", "src/ui/x.ts", `export const c = cn("flex", "md:[mask-type:alpha]");`],
    ["raw-color", "src/pages/x/index.tsx", `export const A = () => <div style={{ color: "#fff" }} />;`],
    ["raw-color", "src/pages/x/index.tsx", `export const A = () => <svg fill="oklch(0.7 0.1 250)" />;`],
    ["off-scale-height", "src/ui/x.tsx", `export const A = () => <div className="h-7" />;`],
    ["off-scale-height", "src/ui/x.tsx", "export const A = ({ on }: { on: boolean }) => <div className={`flex ${on ? 'x' : ''} max-h-72 w-full`} />;"],
    ["off-scale-radius", "src/ui/x.tsx", `const tone = { ok: "rounded-lg bg-surface-1" };\nexport const A = () => <div className={tone.ok} />;`],
    ["off-scale-radius", "src/ui/x.tsx", `export const A = () => <div className="hover:rounded-t-xl" />;`],
    ["banned-import", "src/ui/x.tsx", `import * as Dialog from "@radix-ui/react-dialog";\nexport { Dialog };`],
    ["banned-import", "src/ui/x.tsx", `import { Check } from "lucide-react";\nexport { Check };`],
    ["banned-import", "src/routes/x.tsx", `import { createServerFn } from "@tanstack/react-start";\nexport { createServerFn };`],
    ["banned-import", "src/routes/x.tsx", `export const load = () => import("@tanstack/start-client-core");`],
    ["url-access", "src/pages/x/index.tsx", `export const q = () => new URLSearchParams(window.location.search);`],
    ["url-access", "src/pages/x/index.tsx", `export const r = () => window.history.replaceState({}, "", "/");`],
    ["url-access", "src/pages/x/index.tsx", `export const q = () => location.search;`],
    ["url-access", "src/pages/x/index.tsx", `export const b = () => history.back();`],
    [
      "url-access",
      "src/pages/x/index.tsx",
      `export const q = () => {
  const { location } = window;
  return location;
};`,
    ],
    [
      "url-access",
      "src/pages/x/index.tsx",
      `const { history: h } = globalThis;
export { h };`,
    ],
  ];
  test.each(seeded)("flags %s in %s: %s", (rule, file, text) => {
    expect(rulesOf(file, text)).toContain(rule);
  });

  test("an arbitrary value inside a variant is flagged; named breakpoints and attribute variants pass", () => {
    for (const cls of [
      "max-[1180px]:hidden",
      "min-[900px]:flex",
      "@min-[400px]:grid",
      "[&>svg]:size-4",
      "hover:supports-[display:grid]:grid",
      "nth-[3]:hidden",
    ]) {
      expect(rulesOf("src/ui/x.tsx", `export const A = () => <kbd className="${cls}" />;`), cls).toEqual(["arbitrary-value"]);
    }
    const ok = `export const A = () => <kbd className="max-hints:hidden md:flex data-[side=top]:translate-y-1 aria-[sort=ascending]:text-text-primary data-danger:text-status-danger" />;`;
    expect(rulesOf("src/ui/x.tsx", ok)).toEqual([]);
  });

  test("a violation names the file, line and rule", () => {
    const [v] = lintStudioUiSource("src/pages/x/index.tsx", `export const a = 1;\n\nexport const A = () => <div className="rounded-xl" />;\n`, scale);
    expect(v).toMatchObject({ file: "src/pages/x/index.tsx", line: 3, rule: "off-scale-radius" });
    expect(v!.message).toBe("apps/studio-web/src/pages/x/index.tsx:3 off-scale-radius: `rounded-xl` is not a radius tier in tokens.json (rounded)");
  });

  test("token utilities, keywords and on-scale values pass", () => {
    const text = `
      import { Check } from "@phosphor-icons/react";
      import { Link } from "@tanstack/react-router";
      export const A = () => (
        <Link to="/" className="flex h-control-height min-h-0 max-h-full h-8 size-5 rounded rounded-md rounded-t-sm rounded-full rounded-l-none bg-surface-1 text-text-primary hover:elev-2 w-1/2 h-1/2">
          <Check /> Accept 3 changes · #42
        </Link>
      );
      const location = { search: "" };
      export const s = location.search;
    `;
    expect(lintStudioUiSource("src/ui/x.tsx", text, scale)).toEqual([]);
  });

  test("raw colours are a .tsx rule; module specifiers, keys and partial template classes are not read as classes", () => {
    expect(rulesOf("src/data/colours.ts", `export const c = "#ffffff";`)).toEqual([]);
    expect(rulesOf("src/ui/x.tsx", "export const c = (n: number) => `h-${n} rounded-${'md'}`;")).toEqual([]);
    expect(rulesOf("src/ui/x.tsx", `export const m = { "rounded-lg": 1 };`)).toEqual([]);
  });

  test("keys of an object passed to a call are class lists: cn({ ... }) does not escape", () => {
    expect(rulesOf("src/ui/x.tsx", `export const c = (active: boolean) => cn({ "rounded-lg bg-[#123]": active });`).sort()).toEqual([
      "arbitrary-value",
      "off-scale-radius",
      "raw-color",
    ]);
  });

  test("the scale comes from tokens.json: a new spacing token makes its height on scale", () => {
    const dir = appWith({ "src/ui/x.tsx": `export const A = () => <div className="h-7 rounded-lg" />;` });
    const tokensPath = join(dir, "src", "design", "tokens.json");
    expect(checkStudioUi({ appDir: dir, baseline: empty() }).violations.map((v) => v.rule)).toEqual(["off-scale-height", "off-scale-radius"]);
    const tokens = JSON.parse(readFileSync(tokensPath, "utf8"));
    tokens.spacing["7"] = { $value: { value: 28, unit: "px" } };
    tokens.rounded.lg = { $value: { value: 8, unit: "px" } };
    writeFileSync(tokensPath, JSON.stringify(tokens));
    expect(checkStudioUi({ appDir: dir, baseline: empty() }).violations).toEqual([]);
  });
});

describe("lint-studio-ui baseline", () => {
  const legacy = `export const A = () => <div className="rounded-lg h-7" />;\nexport const q = () => window.location.search;\n`;

  test("a clean tree passes with an empty baseline", () => {
    const dir = appWith({ "src/ui/button.tsx": `export const B = () => <button className="h-control-height rounded platinum">Deploy</button>;` });
    const result = checkStudioUi({ appDir: dir, baseline: empty() });
    expect(result.errors).toEqual([]);
    expect(result.notes).toEqual([]);
  });

  test("baselined legacy violations pass; one more fails naming file, line and rule", () => {
    const baseline: UiBaseline = { lint: { "src/components/Legacy.tsx": { "off-scale-height": 1, "off-scale-radius": 1, "url-access": 1 } }, tells: {} };
    const dir = appWith({ "src/components/Legacy.tsx": legacy });
    expect(checkStudioUi({ appDir: dir, baseline }).errors).toEqual([]);

    const grown = appWith({ "src/components/Legacy.tsx": `${legacy}export const B = () => <div className="rounded-xl" />;\n` });
    const result = checkStudioUi({ appDir: grown, baseline });
    expect(result.errors.join("\n")).toContain("apps/studio-web/src/components/Legacy.tsx:3 off-scale-radius: `rounded-xl`");
    expect(result.errors.join("\n")).toContain("off-scale-radius: 2, baseline allows 1");
    expect(result.errors.join("\n")).toContain("The baseline may only shrink");
  });

  test("a new file/rule pair fails even in a baselined file", () => {
    const baseline: UiBaseline = { lint: { "src/components/Legacy.tsx": { "off-scale-height": 1, "off-scale-radius": 1, "url-access": 1 } }, tells: {} };
    const dir = appWith({ "src/components/Legacy.tsx": `${legacy}export const c = "#fff";\n` });
    const result = checkStudioUi({ appDir: dir, baseline });
    expect(result.comparison.added).toEqual([{ subject: "src/components/Legacy.tsx", rule: "raw-color", baseline: 0, actual: 1 }]);
    expect(result.errors.join("\n")).toContain("raw-color: 1 new violation(s), none baselined");
  });

  test("a fixed violation passes and asks for the baseline to be lowered; lowering never adds or raises", () => {
    const baseline: UiBaseline = { lint: { "src/components/Legacy.tsx": { "off-scale-height": 1, "off-scale-radius": 3, "url-access": 1 } }, tells: {} };
    const dir = appWith({ "src/components/Legacy.tsx": legacy });
    const result = checkStudioUi({ appDir: dir, baseline });
    expect(result.errors).toEqual([]);
    expect(result.notes.join("\n")).toContain("pnpm lint:studio-ui --update");
    expect(result.notes.join("\n")).toContain("off-scale-radius: 1, baseline still says 3");

    const lowered = lowerBaseline(baseline.lint, {
      "src/components/Legacy.tsx": { "off-scale-radius": 1, "url-access": 5, "raw-color": 2 },
      "src/New.tsx": { "url-access": 1 },
    });
    expect(lowered).toEqual({ "src/components/Legacy.tsx": { "off-scale-radius": 1, "url-access": 1 } });
  });

  test("new code under src/ui, src/design, src/routes and src/pages may not have baseline entries", () => {
    const dir = appWith({ "src/pages/inbox/index.tsx": `export const A = () => <div className="rounded-lg" />;` });
    const result = checkStudioUi({ appDir: dir, baseline: { lint: { "src/pages/inbox/index.tsx": { "off-scale-radius": 1 } }, tells: {} } });
    expect(result.errors.join("\n")).toContain("New code starts with zero baseline entries");
    expect(result.errors.join("\n")).toContain("src/pages/inbox/index.tsx");

    const fallback = checkStudioUi({
      appDir: appWith({ "src/routes/index.tsx": legacy }),
      baseline: { lint: { "src/routes/index.tsx": { "off-scale-height": 1, "off-scale-radius": 1, "url-access": 1 } }, tells: {} },
    });
    expect(fallback.errors).toEqual([]);
  });

  test("only legacy pages may have baselined tells", () => {
    const dir = appWith({});
    const ok = checkStudioUi({
      appDir: dir,
      baseline: { lint: {}, tells: { "/p/$project/data": { "small-text": 3 }, "/p/$project/overview": { emoji: 1 }, "/o/$org/connected": { emoji: 1 } } },
    });
    expect(ok.errors).toEqual([]);
    const refused = checkStudioUi({ appDir: dir, baseline: { lint: {}, tells: { "/_gallery": { emoji: 1 } } } });
    expect(refused.errors.join("\n")).toContain("Only legacy pages may have baselined tells");
    // Story 7.11: the old `/?nav=` keys are gone from the file; a page is keyed by its own URL.
    const oldKey = checkStudioUi({ appDir: dir, baseline: { lint: {}, tells: { "/?nav=data": { "small-text": 3 } } } });
    expect(oldKey.errors.join("\n")).toContain("  /?nav=data");
  });

  test("a hand-added or raised entry, compared with the base revision's baseline, fails: the file may only shrink", () => {
    const dir = appWith({ "src/components/Legacy.tsx": legacy, "src/components/Other.tsx": `export const A = () => <div className="h-7" />;` });
    const previous: UiBaseline = {
      lint: { "src/components/Legacy.tsx": { "off-scale-height": 1, "off-scale-radius": 1, "url-access": 1 } },
      tells: { "/p/$project/data": { "small-text": 3 } },
    };
    const handAdded: UiBaseline = {
      lint: { ...previous.lint, "src/components/Other.tsx": { "off-scale-height": 1 } },
      tells: { "/p/$project/data": { "small-text": 4 } },
    };
    const result = checkStudioUi({ appDir: dir, baseline: handAdded, previous });
    const text = result.errors.join("\n");
    expect(text).toContain("The baseline may only shrink");
    expect(text).toContain("lint  src/components/Other.tsx  off-scale-height: 1 (was 0)");
    expect(text).toContain("tells  /p/$project/data  small-text: 4 (was 3)");

    const shrunk: UiBaseline = { lint: previous.lint, tells: { "/p/$project/data": { "small-text": 2 } } };
    expect(baselineGrowth(previous.tells, shrunk.tells)).toEqual([]);
  });

  test("a base revision's old `/?nav=` tells keys are read as the pages' own URLs (story 7.11)", () => {
    const old = {
      "/?nav=data": { "small-text": 3 },
      "/?nav=connected": { emoji: 1 },
      "/?nav=overview": { emoji: 6 },
      // The retired bare 7.1 frame: the Overview measured under `/?nav=overview` replaces it.
      "/p/$project/overview": { emoji: 5 },
      "/_gallery": { emoji: 1 },
    };
    expect(rekeyTells(old)).toEqual({
      "/p/$project/data": { "small-text": 3 },
      "/o/$org/connected": { emoji: 1 },
      "/p/$project/overview": { emoji: 6 },
      "/_gallery": { emoji: 1 },
    });
    const dir = appWith({});
    const previous: UiBaseline = { lint: {}, tells: old };
    const rekeyed = checkStudioUi({ appDir: dir, baseline: { lint: {}, tells: { "/p/$project/data": { "small-text": 3 } } }, previous });
    expect(rekeyed.errors).toEqual([]);
    const raised = checkStudioUi({ appDir: dir, baseline: { lint: {}, tells: { "/p/$project/data": { "small-text": 4 } } }, previous });
    expect(raised.errors.join("\n")).toContain("tells  /p/$project/data  small-text: 4 (was 3)");
  });

  test("the baseline file round-trips sorted, and invalid counts are refused", () => {
    const text = serializeUiBaseline({ lint: { "src/b.tsx": { z: 1, a: 2 }, "src/a.tsx": { x: 1, y: 0 } }, tells: {} });
    expect(Object.keys(JSON.parse(text).lint)).toEqual(["src/a.tsx", "src/b.tsx"]);
    expect(Object.keys(JSON.parse(text).lint["src/b.tsx"])).toEqual(["a", "z"]);
    expect(JSON.parse(text).lint["src/a.tsx"]).toEqual({ x: 1 });
    expect(parseUiBaseline(text).errors).toEqual([]);
    expect(parseUiBaseline(`{"lint":{"src/a.tsx":{"x":0}}}`).errors[0]).toMatch(/positive integer/);
    expect(compareWithBaseline({ p: { t: 1 } }, {}, ["p"]).added).toHaveLength(1);
  });
});

describe("lint-studio-ui base revision", () => {
  test("a named base that does not resolve, or lacks the file, fails; one that has it is compared with", () => {
    expect(loadBaseBaseline("no-such-revision-7-2").error).toMatch(/does not resolve/);
    // The repository's first commit long predates the baseline.
    const orphan = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim().split(/\s+/)[0]!;
    expect(loadBaseBaseline(orphan).error).toMatch(/has no apps\/studio-web\/ui-baseline.json/);
    const atHead = loadBaseBaseline("HEAD");
    expect(atHead.error).toBeUndefined();
    expect(atHead.previous?.lint).toBeDefined();
  });
});

describe("lint-studio-ui on today's tree", () => {
  test("the committed baseline is in canonical form and `pnpm lint:studio-ui` passes", () => {
    const { baseline, errors, exists } = readUiBaseline();
    expect(exists).toBe(true);
    expect(errors).toEqual([]);
    expect(readFileSync(join(STUDIO_WEB, "ui-baseline.json"), "utf8")).toBe(serializeUiBaseline(baseline));
    const out = execFileSync(process.execPath, [join(ROOT, "scripts", "lint-studio-ui.ts")], { cwd: ROOT, encoding: "utf8" });
    expect(out).toMatch(/\[studio-ui-lint\] OK: \d+ violation\(s\), all within the baseline/);
  });
});

// Story 13.1 (owner, 2026-12-11: "remove whatever colour from old design"): no colour of the pre-redesign design comes back.
describe("lint-studio-ui legacy-palette", () => {
  const caught: Array<[string, string, string]> = [
    ["a slate ground", "src/components/x.tsx", `export const A = () => <div className="bg-slate-950" />;`],
    ["an amber accent with opacity", "src/shell/x.tsx", `export const A = () => <div className="border border-amber-500/60" />;`],
    ["a sky text behind a variant", "src/pages/x/index.tsx", `export const A = () => <div className="hover:text-sky-300" />;`],
    ["violet in a class map", "src/ui/x.ts", `export const tone = { agent: "ring-violet-400" };`],
    ["blue, indigo, gray and zinc", "src/ui/x.ts", `export const c = ["bg-blue-500", "text-indigo-300", "border-gray-200", "divide-zinc-800"];`],
    ["emerald and red", "src/ui/x.ts", `export const c = cn("bg-emerald-500/15", "text-red-200");`],
    ["white and black", "src/ui/x.ts", `export const c = cn("text-white", "bg-black/50");`],
    ["the old surface aliases", "src/components/x.tsx", `export const A = () => <main className="bg-surface-base" />;`],
    ["surface-canvas, raised and control", "src/ui/x.ts", `export const c = ["bg-surface-canvas", "bg-surface-raised", "bg-surface-control"];`],
    ["the old border aliases", "src/ui/x.ts", `export const c = ["border-border", "border-border-strong"];`],
    ["the amber accent alias", "src/ui/x.ts", `export const c = ["bg-accent", "hover:bg-accent-hover", "text-text-on-accent", "ring-accent"];`],
    ["a template part", "src/ui/x.tsx", "export const A = ({ on }: { on: boolean }) => <div className={`p-2 ${on ? 'x' : ''} text-amber-200 w-full`} />;"],
    ["the old navy hex in a .ts file", "src/ui/x.ts", `export const ground = "#020617";`],
    ["the amber hex", "src/ui/x.ts", `export const accent = "#F59E0B";`],
    ["the Tailwind 3 blue ring", "src/ui/x.ts", `export const ring = "rgb(59 130 246 / 0.5)";`],
    ["a legacy CSS variable", "src/ui/x.ts", `export const v = "var(--color-surface-raised)";`],
  ];

  test.each(caught)("catches %s", (_what, file, text) => {
    expect(rulesOf(file, text)).toContain("legacy-palette");
  });

  test("leaves the DESIGN.md tokens alone", () => {
    const tokens = `export const c = cn("bg-surface-0 bg-surface-sunk border-border-1 border-border-4 text-text-primary platinum text-on-platinum", "bg-status-warn/8 text-status-ok ring-platinum", "var(--color-border-2)");`;
    expect(rulesOf("src/ui/x.ts", tokens)).toEqual([]);
  });

  test("reads .css files and index.html, which the other rules don't", () => {
    const dir = appWith({
      "src/styles.css": "@theme {\n  --color-surface-base: #020617;\n}\nbody { border-color: #e5e7eb; }\n",
      "index.html": '<html><body class="bg-slate-950" style="background-color: #0f172a"></body></html>\n',
      "src/ok.css": "body { background: var(--color-surface-0); }\n",
    });
    const result = checkStudioUi({ appDir: dir, baseline: empty() });
    const legacy = result.violations.filter((v) => v.rule === "legacy-palette").map((v) => `${v.file}:${v.line}`);
    expect(legacy.sort()).toEqual(["index.html:1", "index.html:1", "src/styles.css:2", "src/styles.css:2", "src/styles.css:4"]);
    expect(result.errors.join("\n")).toContain("legacy-palette");
  });

  test("refuses a baselined legacy-palette entry", () => {
    const dir = appWith({ "src/components/x.tsx": `export const A = () => <div className="bg-slate-900" />;` });
    const result = checkStudioUi({ appDir: dir, baseline: { lint: { "src/components/x.tsx": { "legacy-palette": 1 } }, tells: {} } });
    expect(result.errors.join("\n")).toContain("No colour from the pre-redesign design may be baselined");
  });

  test("finds no pre-redesign colour in Studio today", () => {
    const result = checkStudioUi({ appDir: STUDIO_WEB, baseline: readUiBaseline(join(STUDIO_WEB, "ui-baseline.json")).baseline });
    expect(result.violations.filter((v) => v.rule === "legacy-palette")).toEqual([]);
  });
});
