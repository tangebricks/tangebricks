import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import {
  STUDIO_WEB_DIR,
  UI_BASELINE_PATH,
  baselineGrowth,
  compareWithBaseline,
  countBy,
  formatChange,
  isLegacyTellsPage,
  isNewCodeFile,
  loadBaseBaseline,
  lowerBaseline,
  readUiBaseline,
  rekeyTells,
  writeUiBaseline,
} from "./lib/ui-baseline.ts";
import type { BaselineComparison, Counts, UiBaseline } from "./lib/ui-baseline.ts";

// Studio UI lint (AD-6, story 7.2). Keeps agent-written and human-written studio-web source on brand. It reads every
// .ts/.tsx file under apps/studio-web/src (except the generated route tree) and bans:
//   arbitrary-value    Tailwind arbitrary values and properties: `bg-[#123456]`, `h-[13px]`, `[mask-type:alpha]`, `h-(--x)`,
//                      also inside a variant: `max-[1180px]:hidden`, `[&>svg]:size-4`
//   raw-color          raw colour values in .tsx: `#fff`, `#123456`, `oklch(`, `rgb(`, `hsl(` and the other colour functions
//   off-scale-height   `h-`, `min-h-`, `max-h-`, `size-` utilities whose value is not a spacing token of tokens.json
//                      (or a keyword: full, screen, auto, px, ...); `h-7` is off scale, `h-control-height` is on it
//   off-scale-radius   `rounded-*` utilities whose value is not a radius tier of tokens.json (`rounded-lg` is off scale)
//   banned-import      `@radix-ui/*`, `lucide-react`, TanStack Start (`@tanstack/react-start`, `@tanstack/start*`)
//   url-access         `window.location` and `window.history` (also through globalThis, self, document.location);
//                      TanStack Router owns the URL (AD-1)
//   legacy-palette     a colour from the pre-redesign design (story 13.1; owner 2026-12-11): Tailwind palette classes
//                      (`bg-slate-900`, `text-amber-300`, `border-sky-500/40`, `text-white`), the old alias names
//                      (`bg-surface-base`, `border-border`, `border-border-strong`, `bg-accent`, `text-text-on-accent`)
//                      and their `--color-*` variables, and the old hex values (`#020617`, `#f59e0b`, ...). It also reads
//                      every .css file under src and index.html. Only the DESIGN.md tokens remain; nothing may baseline it.
// Class strings are found wherever they are: className attributes, cn()/cva() arguments, class maps and template
// literals. The allowed radius and height scales come from apps/studio-web/src/design/tokens.json, never from here.
//
// Today's violations are counted per file and rule in apps/studio-web/ui-baseline.json (scripts/lib/ui-baseline.ts).
// The lint fails when a count grows, when a new file/rule pair appears, when a file under src/ui, src/design,
// src/routes (except the legacy fallback route, src/routes/index.tsx) or src/pages has an entry, and when the baseline
// holds more than it did at the base revision (it may only shrink; the base's old `/?nav=` tells keys are read as the
// pages' own URLs, see rekeyTells).
//
//   pnpm lint:studio-ui                lint and check the baseline
//   pnpm lint:studio-ui --update       also lower the lint counts to what the tree has now (never adds or raises one)
//   pnpm lint:studio-ui --base <rev>   compare the baseline file with <rev>'s (also --base=<rev> or UI_BASELINE_BASE); a named
//                                      base that does not resolve, lacks the file or does not parse fails the lint
//                                      (default: merge base with the PR target, then origin/main; skipped if neither has it)

export const STUDIO_UI_RULES = [
  "arbitrary-value",
  "raw-color",
  "off-scale-height",
  "off-scale-radius",
  "banned-import",
  "url-access",
  "legacy-palette",
] as const;
export type StudioUiRule = (typeof STUDIO_UI_RULES)[number];

export interface StudioUiViolation {
  /** Path under apps/studio-web, forward slashes (`src/App.tsx`). */
  file: string;
  line: number;
  rule: StudioUiRule;
  message: string;
}

export interface StudioUiScale {
  /** Values allowed after `h-`, `min-h-`, `max-h-`, `size-`. */
  heights: Set<string>;
  /** Values allowed after `rounded-` / `rounded-<side>-`; `""` is the bare `rounded`. */
  radii: Set<string>;
}

const TOKENS_JSON_PATH = join(STUDIO_WEB_DIR, "src", "design", "tokens.json");
/** Generated files the lint does not read. */
const SKIPPED_FILES = new Set(["src/routeTree.gen.ts"]);

// Height keywords that are not sizes on a scale: proportional, intrinsic or zero.
const HEIGHT_KEYWORDS = ["0", "px", "auto", "full", "screen", "svh", "lvh", "dvh", "min", "max", "fit", "lh", "none"];
// `rounded-none` resets a corner (joined segments); it is not a size off the scale.
const RADIUS_KEYWORDS = ["none"];
const RADIUS_SIDES = new Set(["t", "r", "b", "l", "tl", "tr", "br", "bl", "s", "e", "ss", "se", "es", "ee"]);

function tokenKeys(group: unknown): string[] {
  if (typeof group !== "object" || group === null) return [];
  return Object.keys(group).filter((k) => !k.startsWith("$"));
}

/** The on-scale height and radius values, derived from tokens.json's `spacing` and `rounded` groups. */
export function loadStudioUiScale(tokensPath = TOKENS_JSON_PATH): StudioUiScale {
  const tokens = JSON.parse(readFileSync(tokensPath, "utf8")) as Record<string, unknown>;
  const heights = new Set([...tokenKeys(tokens.spacing), ...HEIGHT_KEYWORDS]);
  const radii = new Set([...tokenKeys(tokens.rounded).map((k) => (k === "DEFAULT" ? "" : k)), ...RADIUS_KEYWORDS]);
  return { heights, radii };
}

// ---------------------------------------------------------------------------------------------------------------------
// Class tokens

/** The utility of a class token: variants (`hover:`, `md:`, `data-[x]:`) and the important flag stripped. */
function utilityOf(token: string): string {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    else if (ch === ":" && depth === 0) start = i + 1;
  }
  return token.slice(start).replace(/^!/, "").replace(/!$/, "");
}

const ARBITRARY_PATTERNS = [
  /^-?[a-z][a-z0-9-]*-\[[^\]\s]+\](?:\/[^\s]+)?$/, // bg-[#123], h-[13px], text-[13px]/[18px]
  /^-?[a-z][a-z0-9-]*\/\[[^\]\s]+\]$/, // bg-black/[.5]
  /^\[[a-z-]+:[^\]\s]+\]$/, // [mask-type:alpha]
  /^-?[a-z][a-z0-9-]*-\((?:[a-z-]+:)?--[a-z0-9_-]+\)(?:\/[^\s]+)?$/, // h-(--x), bg-(image:--x)
];
const CLASS_TOKEN = /^[\w\-:[\]/.!#%(),&>*=@'"+~]+$/;
const HEIGHT_UTILITY = /^(min-h|max-h|h|size)-(.+)$/;

/** The variants of a class token (`hover`, `max-[1180px]`), split at top-level colons; the utility is left out. */
function variantsOf(token: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    else if (ch === ":" && depth === 0) {
      parts.push(token.slice(start, i));
      start = i + 1;
    }
  }
  return parts;
}

// Variants that carry an arbitrary value: a breakpoint or container width (`max-[1180px]:`, `@min-[400px]:`), a
// feature query, an nth expression, a CSS-variable value (`min-(--x):`) or a free selector (`[&>svg]:`; a plain CSS
// selector string such as `[tabindex]:not(...)` has no `&` and is not a class). Attribute
// variants (`data-[side=top]:`, `aria-[sort=ascending]:`) name a state a primitive sets, not a value, and stay allowed.
const ARBITRARY_VARIANT = /^(?:\[[&@]|@?(?:min|max)-[[(]|@\[|supports-[[(]|nth(?:-last)?(?:-of-type)?-[[(])/;

function classFindings(token: string, scale: StudioUiScale): Array<{ rule: StudioUiRule; detail: string }> {
  if (token.length > 200 || !CLASS_TOKEN.test(token)) return [];
  const variant = variantsOf(token).find((v) => ARBITRARY_VARIANT.test(v));
  if (variant) {
    return [{ rule: "arbitrary-value", detail: `\`${token}\` uses an arbitrary variant \`${variant}:\`; use a named breakpoint or variant from tokens.json` }];
  }
  const utility = utilityOf(token);
  if (ARBITRARY_PATTERNS.some((re) => re.test(utility))) {
    return [{ rule: "arbitrary-value", detail: `\`${token}\` uses an arbitrary value; use a token utility or a ui/ variant` }];
  }
  if (/[[(]/.test(utility) || utility.endsWith("-")) return [];
  const value = utility.replace(/^-/, "");
  if (LEGACY_CLASS.test(value.replace(/^!/, ""))) return [{ rule: "legacy-palette", detail: LEGACY_DETAIL(token) }];
  const height = HEIGHT_UTILITY.exec(value);
  if (height && !scale.heights.has(height[2]!) && !/^\d+\/\d+$/.test(height[2]!)) {
    return [{ rule: "off-scale-height", detail: `\`${token}\` is not a height in tokens.json (spacing)` }];
  }
  if (value === "rounded" || value.startsWith("rounded-")) {
    const rest = value.slice("rounded".length).replace(/^-/, "");
    const dash = rest.indexOf("-");
    const radius = RADIUS_SIDES.has(rest) ? "" : dash > 0 && RADIUS_SIDES.has(rest.slice(0, dash)) ? rest.slice(dash + 1) : rest;
    if (!scale.radii.has(radius)) {
      return [{ rule: "off-scale-radius", detail: `\`${token}\` is not a radius tier in tokens.json (rounded)` }];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------------------------------------------------
// Raw colours

const RAW_COLOR = /(?<![\w&])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:oklch|oklab|rgba?|hsla?|hwb|lab|lch)\(/gi;

// ---------------------------------------------------------------------------------------------------------------------
// Legacy palette (story 13.1)

/** Tailwind's default palette families, and white and black: none is a DESIGN.md colour. */
const PALETTE_FAMILIES = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
/** The pre-redesign alias names (Tailwind 3's tailwind.config.ts, later the legacy @theme block). */
const LEGACY_ALIASES = "surface-base|surface-canvas|surface-raised|surface-control|border|border-strong|accent|accent-hover|text-on-accent";
const COLOUR_UTILITIES =
  "bg|text|border|border-[xytrblse]|ring|ring-offset|outline|from|via|to|fill|stroke|divide|decoration|caret|accent|placeholder|shadow|inset-shadow|inset-ring|drop-shadow|text-shadow";
const LEGACY_CLASS = new RegExp(`^-?(?:${COLOUR_UTILITIES})-(?:(?:${PALETTE_FAMILIES})-\\d{2,3}|white|black|${LEGACY_ALIASES})(?:/[\\w.]+)?$`);
/** A legacy name as a CSS variable or theme key. */
const LEGACY_VAR = new RegExp(`--color-(?:(?:${PALETTE_FAMILIES})-\\d{2,3}|white|black|${LEGACY_ALIASES})(?![\\w-])`, "g");
/**
 * The pre-redesign hex values: the old navy and slate grounds, Tailwind 3's palette shades Studio used, its grey
 * preflight border and placeholder, and its blue default ring.
 */
export const LEGACY_HEX = [
  "#020617",
  "#090d16",
  "#0f172a",
  "#1e293b",
  "#334155",
  "#475569",
  "#64748b",
  "#94a3b8",
  "#cbd5e1",
  "#e2e8f0",
  "#f1f5f9",
  "#f59e0b",
  "#fbbf24",
  "#fef3c7",
  "#fde68a",
  "#fcd34d",
  "#451a03",
  "#d97706",
  "#fffbeb",
  "#67e8f9",
  "#06b6d4",
  "#a7f3d0",
  "#6ee7b7",
  "#10b981",
  "#34d399",
  "#059669",
  "#022c22",
  "#d8b4fe",
  "#a855f7",
  "#c4b5fd",
  "#a78bfa",
  "#8b5cf6",
  "#818cf8",
  "#6366f1",
  "#fecaca",
  "#fca5a5",
  "#ef4444",
  "#b91c1c",
  "#450a0a",
  "#f87171",
  "#fecdd3",
  "#fda4af",
  "#f43f5e",
  "#4c0519",
  "#fb7185",
  "#e0f2fe",
  "#bae6fd",
  "#7dd3fc",
  "#38bdf8",
  "#0ea5e9",
  "#0284c7",
  "#0369a1",
  "#082f49",
  "#3b82f6",
  "#60a5fa",
  "#e5e7eb",
  "#9ca3af",
  "#6b7280",
  "#d1d5db",
];
const LEGACY_HEX_RE = new RegExp(`(?<![\\w&])(?:${LEGACY_HEX.join("|")})(?![\\w-])`, "gi");
const LEGACY_RGB = /\brgba?\(\s*(?:2[\s,]+6[\s,]+23|15[\s,]+23[\s,]+42|59[\s,]+130[\s,]+246|245[\s,]+158[\s,]+11)\b/g;

/** Every pre-redesign colour in a stretch of text (a string in code, a .css file, index.html), with its offset. */
export function legacyColoursIn(text: string, classes: boolean): Array<{ index: number; found: string }> {
  const out: Array<{ index: number; found: string }> = [];
  for (const re of [LEGACY_HEX_RE, LEGACY_RGB, LEGACY_VAR]) for (const m of text.matchAll(re)) out.push({ index: m.index, found: m[0] });
  if (classes) {
    for (const m of text.matchAll(/[^\s"'`<>=;{}]+/g)) {
      const utility = utilityOf(m[0]).replace(/^!/, "");
      if (LEGACY_CLASS.test(utility)) out.push({ index: m.index, found: m[0] });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

const LEGACY_DETAIL = (found: string) =>
  `\`${found}\` is a colour from the pre-redesign design; use a DESIGN.md token (surface-*, border-*, text-*, platinum, status-*)`;

/** The text-only check for .css files and index.html: legacy colours anywhere, palette classes in class lists. */
export function lintStudioUiText(file: string, text: string): StudioUiViolation[] {
  return legacyColoursIn(text, true).map(({ index, found }) => {
    const line = 1 + (text.slice(0, index).match(/\n/g)?.length ?? 0);
    return { file, line, rule: "legacy-palette" as const, message: `apps/studio-web/${file}:${line} legacy-palette: ${LEGACY_DETAIL(found)}` };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Imports

const BANNED_IMPORTS: Array<{ test: RegExp; why: string }> = [
  { test: /^@radix-ui\//, why: "Radix: Studio's primitives are Base UI through src/ui (AD-5)" },
  { test: /^lucide-react(?:\/|$)/, why: "Lucide: icons come only from @phosphor-icons/react (AD-5)" },
  { test: /^@tanstack\/(?:react-)?start(?:[-/]|$)/, why: "TanStack Start: Studio uses @tanstack/react-router, client-only (AD-1)" },
];

const URL_OBJECTS = new Set(["window", "globalThis", "self"]);

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/** A string or template part whose text is code-visible: not a module specifier, a property key or a type. */
function isCheckedString(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return false;
  if (ts.isExternalModuleReference(parent)) return false;
  if (ts.isLiteralTypeNode(parent)) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) {
    // A key of an object passed to a call is a class list: `cn({ "rounded-md bg-surface-2": active })`.
    const object = parent.parent;
    return (
      ts.isPropertyAssignment(parent) && ts.isObjectLiteralExpression(object) && ts.isCallExpression(object.parent) && object.parent.arguments.includes(object)
    );
  }
  if (
    ts.isCallExpression(parent) &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(parent.expression) && parent.expression.text === "require"))
  ) {
    return false;
  }
  return true;
}

function moduleSpecifierOf(node: ts.Node): ts.StringLiteralLike | undefined {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier;
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(callee) && callee.text === "require";
    const arg = node.arguments[0];
    if ((isImport || isRequire) && arg && ts.isStringLiteralLike(arg)) return arg;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) return node.argument.literal;
  return undefined;
}

const URL_NAMES = new Set(["location", "history"]);

/** Names the file declares itself (variables, parameters, imports, functions, classes): a local `location` is not the global. */
function declaredNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isImportSpecifier(node) ||
        ts.isImportClause(node) ||
        ts.isNamespaceImport(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * `window.location`, `globalThis.history`, `window["location"]`, `document.location`, a bare global `location.x` or
 * `history.x` (when the file declares no such name), and `const { location } = window`.
 */
function urlAccess(node: ts.Node, declared: Set<string>): string | undefined {
  if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && ts.isIdentifier(node.initializer)) {
    if (!URL_OBJECTS.has(node.initializer.text)) return undefined;
    for (const element of node.name.elements) {
      const key = element.propertyName ?? element.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && URL_NAMES.has(key.text)) return `{ ${key.text} } = ${node.initializer.text}`;
    }
    return undefined;
  }
  let object: ts.Expression | undefined;
  let name: string | undefined;
  if (ts.isPropertyAccessExpression(node)) {
    object = node.expression;
    name = node.name.text;
  } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    object = node.expression;
    name = node.argumentExpression.text;
  }
  if (!object || !ts.isIdentifier(object) || !name) return undefined;
  if (URL_OBJECTS.has(object.text) && URL_NAMES.has(name)) return `${object.text}.${name}`;
  if (object.text === "document" && name === "location") return "document.location";
  if (URL_NAMES.has(object.text) && !declared.has(object.text)) return `${object.text}.${name}`;
  return undefined;
}

/**
 * Lints one source file. `file` is its path under apps/studio-web (it decides .tsx-only rules and is used in messages).
 */
export function lintStudioUiSource(file: string, text: string, scale: StudioUiScale): StudioUiViolation[] {
  const tsx = file.endsWith(".tsx");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: StudioUiViolation[] = [];
  const report = (line: number, rule: StudioUiRule, detail: string) =>
    out.push({ file, line, rule, message: `apps/studio-web/${file}:${line} ${rule}: ${detail}` });

  const checkText = (node: ts.Node, value: string, openLeft: boolean, openRight: boolean) => {
    const startLine = lineOf(sf, node.getStart(sf));
    // Raw colours, .tsx only (AD-6).
    if (tsx) {
      for (const m of value.matchAll(RAW_COLOR)) {
        const line = startLine + (value.slice(0, m.index).match(/\n/g)?.length ?? 0);
        report(line, "raw-color", `raw colour \`${m[0]}\`; use a colour token`);
      }
    }
    // Pre-redesign colours: hex values, rgb() forms and --color-* names, in every string (story 13.1).
    for (const { index, found } of legacyColoursIn(value, false)) {
      const line = startLine + (value.slice(0, index).match(/\n/g)?.length ?? 0);
      report(line, "legacy-palette", LEGACY_DETAIL(found));
    }
    // Class tokens. A template part's edge token runs into a substitution, so it is not a whole class.
    const re = /\S+/g;
    for (const m of value.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if ((openLeft && start === 0) || (openRight && end === value.length)) continue;
      for (const finding of classFindings(m[0], scale)) {
        const line = startLine + (value.slice(0, start).match(/\n/g)?.length ?? 0);
        report(line, finding.rule, finding.detail);
      }
    }
  };

  const declared = declaredNames(sf);
  const visit = (node: ts.Node) => {
    const specifier = moduleSpecifierOf(node);
    if (specifier) {
      const banned = BANNED_IMPORTS.find((b) => b.test.test(specifier.text));
      if (banned) report(lineOf(sf, specifier.getStart(sf)), "banned-import", `import of \`${specifier.text}\` is banned (${banned.why})`);
    }
    const url = urlAccess(node, declared);
    if (url) report(lineOf(sf, node.getStart(sf)), "url-access", `\`${url}\` is banned; read and change the URL through TanStack Router (AD-1)`);

    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isCheckedString(node)) {
      checkText(node, node.text, false, false);
    } else if (ts.isTemplateHead(node)) {
      checkText(node, node.text, false, true);
    } else if (ts.isTemplateMiddle(node)) {
      checkText(node, node.text, true, true);
    } else if (ts.isTemplateTail(node)) {
      checkText(node, node.text, true, false);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

function listFiles(dir: string, name: RegExp): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listFiles(full, name));
    else if (name.test(entry.name)) results.push(full);
  }
  return results.sort();
}

function listSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listSourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) results.push(full);
  }
  return results.sort();
}

/** Lints every .ts/.tsx file under `<appDir>/src`. File paths in the result are relative to `appDir`. */
export function lintStudioUiTree(options: { appDir?: string; tokensPath?: string } = {}): { violations: StudioUiViolation[]; scannedFiles: number } {
  const appDir = options.appDir ?? STUDIO_WEB_DIR;
  const scale = loadStudioUiScale(options.tokensPath ?? join(appDir, "src", "design", "tokens.json"));
  const violations: StudioUiViolation[] = [];
  let scannedFiles = 0;
  for (const full of listSourceFiles(join(appDir, "src"))) {
    const file = relative(appDir, full).replace(/\\/g, "/");
    if (SKIPPED_FILES.has(file)) continue;
    scannedFiles++;
    violations.push(...lintStudioUiSource(file, readFileSync(full, "utf8"), scale));
  }
  // Story 13.1: the stylesheets and index.html get the legacy-palette check (the other rules read code only).
  const texts = [...listFiles(join(appDir, "src"), /\.css$/), join(appDir, "index.html")].filter((f) => existsSync(f));
  for (const full of texts) {
    scannedFiles++;
    violations.push(...lintStudioUiText(relative(appDir, full).replace(/\\/g, "/"), readFileSync(full, "utf8")));
  }
  return { violations, scannedFiles };
}

export interface StudioUiCheckResult {
  violations: StudioUiViolation[];
  counts: Counts;
  comparison: BaselineComparison;
  /** Hard failures, each a printable line: grown or new counts, refused entries, a baseline that grew since the base. */
  errors: string[];
  /** Counts that dropped below the baseline: passing, but the baseline should be lowered. */
  notes: string[];
  scannedFiles: number;
}

/**
 * The whole check: lint the tree, compare with the baseline's lint section, refuse entries new code may not have, and
 * (when `previous` is given) refuse a baseline that holds anything `previous` did not.
 */
export function checkStudioUi(options: { appDir?: string; tokensPath?: string; baseline: UiBaseline; previous?: UiBaseline }): StudioUiCheckResult {
  const { violations, scannedFiles } = lintStudioUiTree(options);
  const counts = countBy(violations.map((v) => ({ subject: v.file, rule: v.rule })));
  const comparison = compareWithBaseline(counts, options.baseline.lint);
  const errors: string[] = [];
  const notes: string[] = [];

  if (comparison.grown.length + comparison.added.length > 0) {
    errors.push("Studio UI lint found violations beyond the baseline:");
    const failing = new Set([...comparison.grown, ...comparison.added].map((c) => `${c.subject}\0${c.rule}`));
    for (const v of violations) if (failing.has(`${v.file}\0${v.rule}`)) errors.push(`  ${v.message}`);
    for (const c of comparison.added) errors.push(formatChange("added", c, "violation"));
    for (const c of comparison.grown) errors.push(formatChange("grown", c, "violation"));
    errors.push("Fix them. The baseline may only shrink: do not add or raise an entry in apps/studio-web/ui-baseline.json.");
  }

  const legacyEntries = Object.entries(options.baseline.lint).filter(([, rules]) => (rules as Record<string, number>)["legacy-palette"]);
  if (legacyEntries.length > 0) {
    errors.push("No colour from the pre-redesign design may be baselined (story 13.1); remove these legacy-palette entries and fix the code:");
    for (const [file] of legacyEntries) errors.push(`  ${file}`);
  }
  const newCodeEntries = Object.keys(options.baseline.lint).filter(isNewCodeFile);
  if (newCodeEntries.length > 0) {
    errors.push("New code starts with zero baseline entries (src/ui, src/design, src/routes, src/pages); remove these from ui-baseline.json and fix the code:");
    for (const file of newCodeEntries) errors.push(`  ${file}`);
  }
  const newPages = Object.keys(options.baseline.tells).filter((page) => !isLegacyTellsPage(page));
  if (newPages.length > 0) {
    errors.push("Only legacy pages may have baselined tells; new pages start with none. Remove these from ui-baseline.json:");
    for (const page of newPages) errors.push(`  ${page}`);
  }

  if (options.previous) {
    const lintGrowth = baselineGrowth(options.previous.lint, options.baseline.lint);
    const tellsGrowth = baselineGrowth(rekeyTells(options.previous.tells), options.baseline.tells);
    if (lintGrowth.length + tellsGrowth.length > 0) {
      errors.push("The baseline may only shrink, and ui-baseline.json holds entries the base revision did not:");
      for (const c of lintGrowth) errors.push(`  lint  ${c.subject}  ${c.rule}: ${c.actual} (was ${c.baseline})`);
      for (const c of tellsGrowth) errors.push(`  tells  ${c.subject}  ${c.rule}: ${c.actual} (was ${c.baseline})`);
    }
  }

  if (comparison.shrunk.length > 0) {
    notes.push("Fewer violations than the baseline allows. Lower it with `pnpm lint:studio-ui --update` and commit ui-baseline.json:");
    for (const c of comparison.shrunk) notes.push(formatChange("shrunk", c, "violation"));
  }
  return { violations, counts, comparison, errors, notes, scannedFiles };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const update = args.includes("--update");
  const baseIndex = args.indexOf("--base");
  const baseArg = baseIndex >= 0 ? args[baseIndex + 1] : args.find((a) => a.startsWith("--base="))?.slice("--base=".length);

  const read = readUiBaseline();
  if (read.errors.length > 0) {
    for (const e of read.errors) console.error(`[studio-ui-lint] ${e}`);
    process.exit(1);
  }
  if (!read.exists) {
    console.error(`[studio-ui-lint] ${relative(process.cwd(), UI_BASELINE_PATH)} is missing.`);
    process.exit(1);
  }

  const base = loadBaseBaseline(baseArg);
  if (base.error) {
    console.error(`[studio-ui-lint] ${base.error}`);
    process.exit(1);
  }
  if (base.note) console.log(`[studio-ui-lint] ${base.note}`);
  const previous = base.previous;

  const result = checkStudioUi({ baseline: read.baseline, previous });

  if (update) {
    const lowered: UiBaseline = { lint: lowerBaseline(read.baseline.lint, result.counts), tells: read.baseline.tells };
    writeUiBaseline(lowered);
    console.log(`[studio-ui-lint] Lowered the lint baseline where the tree has fewer violations (${result.comparison.shrunk.length} entr(ies)).`);
  } else {
    for (const n of result.notes) console.log(`[studio-ui-lint] ${n}`);
  }

  const baselined = Object.values(read.baseline.lint).reduce((sum, rules) => sum + Object.values(rules).reduce((a, b) => a + b, 0), 0);
  if (result.errors.length > 0) {
    for (const e of result.errors) console.error(`[studio-ui-lint] ${e}`);
    process.exit(1);
  }
  console.log(
    `[studio-ui-lint] OK: ${result.violations.length} violation(s), all within the baseline (${baselined} baselined), ${result.scannedFiles} files scanned.`,
  );
}
