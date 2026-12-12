// Story 13.7 (audit P2-1 to P2-4, EXPERIENCE.md Voice and Tone): a copy lint over studio-web's source. It reads every
// string and JSX text a person can be shown (string and template literals, JSX text; not imports, types, object keys,
// comparisons or attributes that are ids, classes or test ids) and checks:
//   jargon       no "blueprint", "entity", "BYOC", "node", "edge" or "port" ("Step, not node"; "Data table, not entity")
//                and no old product domain;
//   connections  "connection" names an account, key or app connection only; a link between two steps is a wire;
//   dates        times are said only through copy/time.ts (one age, one absolute time, one date).
// The gallery (a design page) is not read. types.ts is not read for jargon: its validation messages are the technical
// detail the issues list shows under Details ("Raw codes sit behind Details"); the sentences come from copy/readiness.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcDir = resolve(import.meta.dirname, "../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "gallery" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && name !== "routeTree.gen.ts" ? [path] : [];
  });
}

const files = sourceFiles(srcDir);
const rel = (file: string) => relative(srcDir, file).replace(/\\/g, "/");

/** Attributes whose value is an id, a class, a route or a test hook, never words for a person. */
const NOT_WORDS_ATTRIBUTE =
  /^(data-|className$|testId$|id$|key$|to$|href$|type$|role$|name$|htmlFor$|value$|form$|aria-controls$|aria-labelledby$|aria-describedby$)/;

/** The strings and JSX text of a file a person can read, with their line. */
function visibleStrings(file: string): Array<{ line: number; text: string }> {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Array<{ line: number; text: string }> = [];
  const visit = (node: ts.Node) => {
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      text = node.text;
    else if (ts.isJsxText(node)) text = node.text;
    if (text !== null) {
      const parent = node.parent;
      const skip =
        ts.isImportDeclaration(parent) ||
        ts.isExportDeclaration(parent) ||
        ts.isLiteralTypeNode(parent) ||
        ts.isExternalModuleReference(parent) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isElementAccessExpression(parent) ||
        (ts.isBinaryExpression(parent) &&
          [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)) ||
        ts.isCaseClause(parent) ||
        (ts.isJsxAttribute(parent) && NOT_WORDS_ATTRIBUTE.test(parent.name.getText()));
      // Words for a person have two words in them; ids, paths and codes don't.
      if (!skip && /[A-Za-z]{2,} [A-Za-z]/.test(text)) found.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const strings = files.flatMap((file) => visibleStrings(file).map((s) => ({ ...s, file: rel(file) })));

function offenders(pattern: RegExp, except: (file: string) => boolean = () => false): string[] {
  return strings.filter((s) => !except(s.file) && pattern.test(s.text)).map((s) => `${s.file}:${s.line}: ${s.text.trim()}`);
}

describe("Story 13.7: the copy lint", () => {
  it("read the source", () => {
    // A broken reader would find nothing and pass vacuously.
    expect(files.length).toBeGreaterThan(200);
    expect(strings.length).toBeGreaterThan(2000);
    expect(strings.some((s) => s.file === "copy/projects.ts" && s.text.includes("Name your first project"))).toBe(true);
  });

  it("jargon: no blueprint, entity, BYOC, node, edge or port in what a person reads", () => {
    expect(offenders(/\b(blueprints?|entit(y|ies)|byoc|nodes?|edges?|ports?)\b/i, (file) => file === "types.ts")).toEqual([]);
  });

  it("no old product domain", () => {
    expect(offenders(/projectx/i)).toEqual([]);
  });

  it("connections: a link between two steps is a wire", () => {
    expect(offenders(/\bconnections? (between|to a) steps?\b|\bremove the connection\b/i)).toEqual([]);
  });

  it("the canvas shows why a wire can't go in the steps' names, never the check's own text", () => {
    const canvas = readFileSync(join(srcDir, "components/WorkflowCanvasView.tsx"), "utf8");
    expect(canvas).not.toMatch(/setWireValidationError\(check\.reason/);
  });
});

describe("Story 13.7: dates use one formatter", () => {
  const LOCAL_FORMAT =
    /\.toLocale(Date|Time)String\(|\.toLocaleString\(\s*\)|toISOString\(\)\.slice\(|\bfunction (relativeAge|runAge|formatRelativeTimestamp|absoluteTime)\b|\b(min|h|d|s|m) ago\b/;

  it("only copy/time.ts formats a time", () => {
    const found = files
      .filter((file) => rel(file) !== "copy/time.ts")
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line, i) => ({ line, i }))
          .filter(({ line }) => !/^\s*(\/\/|\*|\/\*\*)/.test(line) && LOCAL_FORMAT.test(line))
          .map(({ line, i }) => `${rel(file)}:${i + 1}: ${line.trim()}`),
      );
    expect(found).toEqual([]);
  });
});

describe("Story 13.7: the one date and time format", async () => {
  const { absoluteDate, absoluteTime, relativeAge } = await import("../src/copy/time.ts");
  const now = Date.parse("2026-12-04T10:00:00.000Z");

  it("says an age, a time and a date one way", () => {
    expect(relativeAge("2026-12-04T09:59:30.000Z", now)).toBe("just now");
    expect(relativeAge("2026-12-04T09:55:00.000Z", now)).toBe("5 min ago");
    expect(relativeAge("2026-12-04T07:00:00.000Z", now)).toBe("3 h ago");
    expect(relativeAge("2026-12-02T10:00:00.000Z", now)).toBe("2 d ago");
    expect(absoluteTime("2026-11-30T14:02:00.000Z")).toBe("14:02 UTC on 30 Nov 2026");
    expect(absoluteDate("2026-12-09T23:30:00.000Z")).toBe("9 Dec 2026");
  });

  it("a time that doesn't parse gives nothing, never the raw value", () => {
    expect(relativeAge("not a date", now)).toBe("");
    expect(relativeAge(null, now)).toBe("");
    expect(absoluteTime("not a date")).toBeUndefined();
    expect(absoluteDate("")).toBeUndefined();
  });
});
