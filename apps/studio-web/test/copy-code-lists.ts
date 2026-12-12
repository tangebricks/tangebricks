// Story 7.10 (AD-10): the codes studio-web can be shown, read from the code that produces them, so the copy test fails
// when a producer gains a code the copy module has no sentence for.
//
// API error codes: studio-api's sources (`code: "X"`, `new XError("X", …)`, `code === "X"`, the `…Code` string unions and the `…Code = … ? "X"`
// choices), the deploy package the API forwards blockers and data-browser refusals from, the upgrade refusal codes, and
// studio-web's own client fallbacks in api.ts (`?? "X"`), and the import routes' `importError("X", …)` answers.
//
// Readiness need codes: the blueprint readiness producer, the graph validator's issue codes it forwards, and the
// validation issues studio-web adds itself (computeStudioValidationIssues), including SECRET_<status>.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

const CODE = String.raw`"([A-Z][A-Z0-9_]{2,})"`;

function matchAll(text: string, pattern: RegExp, into: Set<string>): void {
  for (const m of text.matchAll(pattern)) into.add(m[1]!);
}

/** String literals inside `type XCode = | "A" | "B";` unions and `xCode = cond ? "A" : "B";` choices. */
function unionAndChoiceCodes(text: string, into: Set<string>): void {
  for (const m of text.matchAll(/type \w*Code\s*=([^;]+);/g)) matchAll(m[1]!, new RegExp(CODE, "g"), into);
  for (const m of text.matchAll(/(?:const|let) \w*[cC]ode\s*=([^;]+);/g)) matchAll(m[1]!, new RegExp(CODE, "g"), into);
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** The first string argument of an error or refusal constructor: `new StudioDeployRefusal("NO_ROOT_SECRET", …)`. */
function constructorCodes(text: string, into: Set<string>): void {
  for (const m of text.matchAll(new RegExp(String.raw`new [A-Z][A-Za-z]*(?:Error|Refusal)\(\s*` + CODE, "g"))) {
    if (!HTTP_METHODS.has(m[1]!)) into.add(m[1]!);
  }
}

function codesIn(text: string, into: Set<string>): void {
  constructorCodes(text, into);
  // Story 10.6: the import routes answer through their `importError("CODE", …)` helper.
  matchAll(text, new RegExp(String.raw`\bimportError\(\s*` + CODE, "g"), into);
  matchAll(text, new RegExp(String.raw`\bcode:\s*` + CODE, "g"), into);
  matchAll(text, new RegExp(String.raw`\bcode\s*===\s*` + CODE, "g"), into);
  unionAndChoiceCodes(text, into);
}

export function apiErrorCodes(): string[] {
  const codes = new Set<string>();
  for (const file of sourceFiles(join(ROOT, "apps/studio-api/src"))) codesIn(readFileSync(file, "utf8"), codes);
  for (const file of sourceFiles(join(ROOT, "packages/deploy/src"))) codesIn(readFileSync(file, "utf8"), codes);
  codesIn(read("packages/assembler/src/upgrades.ts"), codes);
  // Errors the packages throw by code, which studio-api forwards (`new XError("CODE", …)`).
  const packages = join(ROOT, "packages");
  for (const name of readdirSync(packages)) {
    const src = join(packages, name, "src");
    if (statSync(join(packages, name)).isDirectory() && readdirSync(join(packages, name)).includes("src")) {
      for (const file of sourceFiles(src)) constructorCodes(readFileSync(file, "utf8"), codes);
    }
  }
  // studio-web's own fallbacks when a response has no code
  const api = read("apps/studio-web/src/api.ts");
  matchAll(api, new RegExp(String.raw`\.code\s*\?\?\s*` + CODE, "g"), codes);
  matchAll(api, new RegExp(String.raw`code\s*\?\?\s*` + CODE, "g"), codes);
  return [...codes].sort();
}

export function readinessNeedCodes(): string[] {
  const codes = new Set<string>();
  matchAll(read("packages/blueprint/src/readiness.ts"), /\bcode:\s*"([A-Za-z][A-Za-z0-9_]+)"/g, codes);
  const validate = read("packages/sdk/src/validate.ts");
  const union = /export type IssueCode\s*=([^;]+);/.exec(validate);
  if (union) matchAll(union[1]!, /"([A-Za-z][A-Za-z0-9_]+)"/g, codes);
  const types = read("apps/studio-web/src/types.ts");
  matchAll(types, /\bcode:\s*"([A-Z][A-Z0-9_]+)"/g, codes);
  const statuses = /export type StudioSecretStatus\s*=([^;]+);/.exec(types);
  if (statuses) for (const m of statuses[1]!.matchAll(/"([a-z]+)"/g)) codes.add(`SECRET_${m[1]!.toUpperCase()}`);
  return [...codes].sort();
}

/**
 * Story 10.6: every IMPORT_ code studio-api's import routes can answer: each `"IMPORT_…"` literal in the import service
 * and in the API's sources (the routes' handler and its `importError` helper live in index.ts).
 */
export function studioApiImportCodes(): string[] {
  const codes = new Set<string>();
  for (const file of sourceFiles(join(ROOT, "apps/studio-api/src"))) matchAll(readFileSync(file, "utf8"), /"(IMPORT_[A-Z0-9_]+)"/g, codes);
  return [...codes].sort();
}
