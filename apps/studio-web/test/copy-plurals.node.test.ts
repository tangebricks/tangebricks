// Story 13.7 (audit P2-5): no count reads "1 requests" or "2 change". The TypeScript checker reads every function the
// copy modules export (top-level functions and functions inside the exported copy objects); each one whose parameters
// are all numbers or strings is called with every number at 1, then at 2 (strings get a name). At 1 no word after the
// number may end in a plural "s"; a word that follows 1 may not follow 2 unchanged. Units and joining words are exempt.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const copyDir = resolve(import.meta.dirname, "../src/copy");
const files = readdirSync(copyDir)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => join(copyDir, f));

type Kind = "number" | "string" | "optional";
interface CopyFunction {
  file: string;
  path: string[];
  params: Kind[];
}

/** The exported copy functions and the kind of each parameter; null for a function with another kind of parameter. */
function copyFunctions(): CopyFunction[] {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
  });
  const checker = program.getTypeChecker();
  const found: CopyFunction[] = [];
  const kindOf = (param: ts.ParameterDeclaration): Kind | null => {
    const type = checker.getTypeAtLocation(param);
    const parts = type.isUnion() ? type.types : [type];
    const real = parts.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    if (real.length === 0) return "optional";
    if (real.every((t) => t.flags & ts.TypeFlags.NumberLike)) return "number";
    if (real.every((t) => t.flags & ts.TypeFlags.StringLike)) return "string";
    return param.questionToken || param.initializer || real.length < parts.length ? "optional" : null;
  };
  const add = (file: string, path: string[], fn: ts.SignatureDeclaration) => {
    const params = fn.parameters.map(kindOf);
    if (params.some((p) => p === null)) return;
    if (!params.includes("number")) return;
    found.push({ file, path, params: params as Kind[] });
  };
  const walkObject = (file: string, path: string[], node: ts.Expression) => {
    const inner = ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) ? node.expression : node;
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) return add(file, path, inner);
    if (!ts.isObjectLiteralExpression(inner)) return;
    for (const prop of inner.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)))
        walkObject(file, [...path, prop.name.text], prop.initializer);
      else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) add(file, [...path, prop.name.text], prop);
    }
  };
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) continue;
    for (const statement of source.statements) {
      const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      if (ts.isFunctionDeclaration(statement) && statement.name) add(file, [statement.name.text], statement);
      if (ts.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) walkObject(file, [decl.name.text], decl.initializer);
        }
      }
    }
  }
  return found;
}

/** Words that read the same after any number: units and joining words. */
const SAME_FOR_ANY = new Set(["of", "ms", "s", "min", "h", "d", "kb", "mb", "gb", "or", "and", "to", "in", "at", "is", "x"]);
/** Words ending in "s" that are singular. */
const SINGULAR_ENDING_IN_S = new Set(["is", "was", "has", "does", "ms", "status", "s"]);

/** The words after each standalone `n` ("r2" and "1.5" are not counts). */
function wordsAfter(n: number, text: string): string[] {
  return [...text.matchAll(new RegExp(`(?<![\\w.])${n} ([A-Za-z]+)`, "g"))].map((m) => m[1]!.toLowerCase());
}

/** The phrase of up to three words after each standalone `n`. */
function phrasesAfter(n: number, text: string): string[] {
  return [...text.matchAll(new RegExp(`(?<![\\w.])${n} ([A-Za-z]+(?: [A-Za-z]+){0,2})`, "g"))].map((m) => m[1]!.toLowerCase());
}

describe("Story 13.7: counts read right at one and at two", async () => {
  const functions = copyFunctions();
  const modules = new Map<string, Record<string, unknown>>();
  for (const file of files) modules.set(file, (await import(pathToFileURL(file).href)) as Record<string, unknown>);

  it("found the copy's count functions", () => {
    // A broken reader would find nothing and pass vacuously.
    expect(functions.length).toBeGreaterThan(40);
    expect(functions.map((f) => f.path.join("."))).toEqual(expect.arrayContaining(["countOf", "WALLET_LEDGER_COPY.newest"]));
  });

  it("no count reads '1 things' or '2 thing'", () => {
    const problems: string[] = [];
    for (const { file, path, params } of functions) {
      let value: unknown = modules.get(file);
      for (const key of path) value = (value as Record<string, unknown> | undefined)?.[key];
      if (typeof value !== "function") continue;
      const say = (n: number): string => {
        const args = params.map((kind, i) =>
          kind === "number" ? n : kind === "string" ? (path[0] === "countOf" ? (i === 1 ? "thing" : "things") : "Atlas") : undefined,
        );
        const out: unknown = (value as (...a: unknown[]) => unknown)(...args);
        return typeof out === "string" ? out : JSON.stringify(out);
      };
      const name = `${file.slice(copyDir.length + 1)} ${path.join(".")}`;
      const one = say(1);
      const two = say(2);
      for (const word of wordsAfter(1, one)) {
        if (word.endsWith("s") && !SINGULAR_ENDING_IN_S.has(word)) problems.push(`${name}: "${one}"`);
      }
      // At 2 the noun must change: the same phrase after 1 and after 2 is a singular left in. A verb ("2 added") and a
      // unit read the same.
      const atOne = new Set(phrasesAfter(1, one));
      for (const phrase of phrasesAfter(2, two)) {
        const first = phrase.split(" ")[0]!;
        if (atOne.has(phrase) && !SAME_FOR_ANY.has(first) && !first.endsWith("ed")) problems.push(`${name}: "${two}"`);
      }
    }
    expect([...new Set(problems)]).toEqual([]);
  });
});
