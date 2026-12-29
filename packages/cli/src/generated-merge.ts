// Story 14.18: a generated file's new release, merged into the file as the user has it now. Three texts: `base` as it was
// generated, `theirs` as the new release generates it, `ours` with the user's edits. First the lines are merged as git
// merges them; then the result is read as code and checked against all three (`doubts`), because lines that line up can
// still be the wrong ones. Whatever is in doubt is a conflict, and then the user's text comes back untouched: a line they
// switched off, wrapped, moved, changed or repeated is never moved, dropped or switched on, and nothing new goes where it
// would not run, or into the wrong place.
import ts from "typescript";
import { windowsLines } from "./add-entity.ts";

/** The largest comparison made (lines or words of one side times the other's). */
const MAX_CELLS = 16_000_000;

/** For each item of `a`, the index of the item of `b` it is matched with in a longest common subsequence, or -1. */
function matches(a: readonly string[], b: readonly string[]): Int32Array | undefined {
  const out = new Int32Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) out[start] = start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) out[--endA] = --endB;
  const [n, m] = [endA - start, endB - start];
  if (n * m > MAX_CELLS) return undefined;
  const width = m + 1;
  const length = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      length[i * width + j] =
        a[start + i] === b[start + j] ? length[(i + 1) * width + j + 1]! + 1 : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) out[start + i++] = start + j++;
    else if (length[(i + 1) * width + j]! >= length[i * width + j + 1]!) i++;
    else j++;
  }
  return out;
}

/** One change between two releases' generated text: the lines it takes out and puts in. */
export interface WiringChange {
  remove: string[];
  add: string[];
}

function changeOf(base: readonly string[], theirs: readonly string[]): WiringChange {
  const matched = matches(base, theirs);
  if (!matched) return { remove: [...base], add: [...theirs] };
  const kept = new Set(matched);
  return { remove: base.filter((_, i) => matched[i] === -1), add: theirs.filter((_, i) => !kept.has(i)) };
}

/** The words of a line a comparison of two lines is made of, each once. */
const tokens = (line: string) => new Set(line.match(/\w+/g) ?? []);

/** Whether `line` looks like an edited copy of one of `lines`: switched off, wrapped, or with a value changed. */
function resembles(line: string, lines: readonly string[]): boolean {
  const has = tokens(line);
  return lines.some((other) => {
    const own = [...tokens(other)];
    return own.length > 0 && own.filter((word) => has.has(word)).length * 2 >= own.length;
  });
}

/** What a line is about: the functions it calls and the paths it names, in order. */
const subjects = (line: string) => (line.match(/\w+(?=\()|["'][^"'\s]*\/[^"'\s]*["']/g) ?? []).join("\n");
const countOf = (line: string, what: RegExp) => line.match(what)?.length ?? 0;
const words = (line: string) => line.match(/\s*(?:\w+|[^\w\s])|\s+$/g) ?? [];
/** A line without its indentation and without a comment after it: what runs. */
function bare(line: string): string {
  const text = line.trim();
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (i > 0 && c === "/" && text[i + 1] === "/") return text.slice(0, i).trim();
  }
  return text;
}
/** Between what a line stands inside of and the line, where no code can have it. */
const IN = "\u0000";

/** How a hunk both sides changed is settled: the text for it, and which of its lines stands for which of the release's. */
interface Settled {
  items: string[];
  pairs: Array<[item: number, theirs: number]>;
  /** The user's lines have the change already; else they stand for the release's old ones. */
  made?: boolean;
  /** All the lines stand for all of the release's, over other line ends. */
  whole?: boolean;
}

/**
 * One line both sides changed. Only a value or an option inside it may differ: a line the user commented out, put behind
 * a condition, wrapped, reordered or pointed at something else is not merged into, and neither is one with a comment or
 * a spread of theirs.
 */
function mergeLine(base: string, theirs: string, ours: string): string | undefined {
  const [b, t, o] = [words(base), words(theirs), words(ours)];
  const ends = (line: readonly string[]) => `${line[0]?.trim()} ${line.at(-1)?.trim()}`;
  if (b.length < 3 || ends(b) !== ends(o) || ends(b) !== ends(t) || subjects(base) !== subjects(ours)) return undefined;
  if ([/\/[/*]/g, /\.\.\./g].some((what) => countOf(base, what) !== countOf(ours, what))) return undefined;
  // A word taken out in one place and put in at another is a part that moved: what the release changes may have moved too.
  const moves = ({ remove, add }: WiringChange) => {
    const out = new Set(remove.map((word) => word.trim()).filter((word) => /\w/.test(word)));
    return add.some((word) => out.has(word.trim()));
  };
  if (moves(changeOf(b, o)) || moves(changeOf(b, t))) return undefined;
  // An option already there, beside one of the user's and not inside it, stays as it is.
  const merged = merge(b, t, o, (bw, tw, ow) => {
    const { remove, add } = changeOf(bw, tw);
    const [wanted, have] = [add.map((word) => word.trim()), ow.map((word) => word.trim())];
    const at = have.findIndex((_, i) => wanted.every((word, k) => have[i + k] === word));
    const depth = have.slice(0, Math.max(at, 0)).reduce((n, word) => n + (/[([{]/.test(word) ? 1 : /[)\]}]/.test(word) ? -1 : 0), 0);
    return remove.length === 0 && wanted.length > 1 && at !== -1 && depth === 0 ? { items: ow, pairs: [] } : undefined;
  });
  return merged.conflicts.length === 0 ? merged.items.join("") : undefined;
}

/**
 * The change as the user already made it: every line it adds is there, in order, or their own version of the line it
 * replaces with what the release adds to it; and nothing left there is a line it removes, or an edited copy of one
 * (beside the new lines, an old one in a comment is no matter). Undefined when they did not.
 */
function alreadyMade(base: readonly string[], theirs: readonly string[], ours: readonly string[]): Settled | undefined {
  // The same code laid out over other lines.
  const code = (lines: readonly string[]) =>
    lines
      .join(" ")
      .replace(/\s+/g, "")
      .replace(/,(?=[)\]}])/g, "");
  if (theirs.length > 0 && code(theirs) === code(ours)) return { items: [...ours], pairs: [[0, 0]], made: true, whole: true };
  const matched = matches(base, theirs);
  if (!matched) return undefined;
  const removed = base.filter((_, i) => matched[i] === -1);
  const kept = new Set(matched);
  const own = ours.map(bare);
  const left = new Set(own.keys());
  const pairs: Settled["pairs"] = [];
  let at = 0;
  for (const [i, line] of theirs.entries()) {
    if (kept.has(i)) continue;
    const is = (mine: string) => mine === bare(line) || removed.some((old) => mergeLine(old.trim(), line.trim(), mine) === mine);
    const found = own.findIndex((mine, k) => k >= at && is(mine));
    if (found === -1) return undefined;
    left.delete(found);
    pairs.push([found, i]);
    at = found + 1;
  }
  const rest = [...left].map((i) => own[i]!).filter((line) => pairs.length === 0 || !line.startsWith("//"));
  return rest.some((line) => resembles(line, removed)) ? undefined : { items: [...ours], pairs, made: true };
}

const NAMED_IMPORT = /^import (type )?\{ ([^}]*) \} from "([^"]+)";$/;

/**
 * Imports are sets of names, so two changes to one never meet: the names the release adds or drops, in the user's own
 * import of that module, however it is laid out. Undefined when these are not all imports, or the user's cannot be read.
 */
function mergeImports(base: readonly string[], theirs: readonly string[], ours: readonly string[]): Settled | undefined {
  const { remove, add } = changeOf(base, theirs);
  const read = (lines: readonly string[]) => {
    const out = new Map<string, string[]>();
    for (const line of lines) {
      const m = NAMED_IMPORT.exec(line);
      if (!m) return undefined;
      out.set(`${m[1] ?? ""}${m[3]}`, m[2]!.split(", "));
    }
    return out;
  };
  const [before, after] = [read(remove), read(add)];
  if (!before || !after) return undefined;
  let text = ours.join("\n");
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [had, needs] = [before.get(key), after.get(key) ?? []];
    const module = key.replace(/^type /, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const own = new RegExp(`^(import\\s*${key.startsWith("type ") ? "type\\s*" : ""}\\{)([^}]*)(\\}\\s*from\\s*["']${module}["'])`, "m").exec(text);
    if (!own) {
      // A module the app did not import before: its line goes after the user's own. One it did is not where it was.
      if (had) return undefined;
      text = [...(text === "" ? [] : [text]), ...add.filter((line) => line.endsWith(` from "${key.replace(/^type /, "")}";`))].join("\n");
      continue;
    }
    if (/\/[/*]/.test(own[2]!)) return undefined;
    const names = own[2]!
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const missing = needs.filter((name) => !had?.includes(name) && !names.includes(name));
    const dropped = (had ?? []).filter((name) => !needs.includes(name));
    // One the release drops and the user renamed is theirs to look at.
    if (dropped.some((name) => names.some((mine) => mine.startsWith(`${name} as `)))) return undefined;
    const next = [...names.filter((name) => !dropped.includes(name)), ...missing];
    if (next.join() === names.join()) continue;
    if (next.length === 0) return undefined;
    const list = own[2]!.includes("\n") ? `\n${next.map((name) => `  ${name},\n`).join("")}` : ` ${next.join(", ")} `;
    text = `${text.slice(0, own.index)}${own[1]}${list}${own[3]}${text.slice(own.index + own[0].length)}`;
  }
  return { items: text.split("\n"), pairs: [] };
}

interface Merged {
  items: string[];
  /** What was merged in, and what could not be. */
  changes: WiringChange[];
  conflicts: WiringChange[];
  /** Which item stands for which of the release's own, where it is not the same text. */
  pairs: Array<[item: number, theirs: number]>;
  /** Lines of the user's, and of the result, that count as the generated ones they stand for. */
  stand: Array<{ ours: number[]; items: number[]; was: string[]; is: number[] }>;
  /** The items a change stands between, in `theirs`. */
  beside: Array<{ from: number; to: number; was: string[] }>;
}

/**
 * `ours` with the changes from `base` to `theirs`. Between two items all three share, a side that did not change takes the
 * other's; when both changed, `refine` may settle it, else it is a conflict and ours stays.
 */
function merge(
  base: readonly string[],
  theirs: readonly string[],
  ours: readonly string[],
  refine: (base: string[], theirs: string[], ours: string[]) => Settled | undefined,
): Merged {
  const inTheirs = matches(base, theirs);
  const inOurs = matches(base, ours);
  const out: Merged = { items: [], changes: [], conflicts: [], pairs: [], stand: [], beside: [] };
  if (!inTheirs || !inOurs) return { ...out, items: [...ours], conflicts: [changeOf(base, theirs)] };
  let [b, t, o] = [0, 0, 0];
  for (let i = 0; i <= base.length; i++) {
    const end = i === base.length;
    if (!end && (inTheirs[i] === -1 || inOurs[i] === -1)) continue;
    const [tEnd, oEnd] = end ? [theirs.length, ours.length] : [inTheirs[i]!, inOurs[i]!];
    const [cb, ct, co] = [base.slice(b, i), theirs.slice(t, tEnd), ours.slice(o, oEnd)];
    const same = (x: string[], y: string[]) => x.length === y.length && x.every((item, k) => item === y[k]);
    if (same(cb, ct) || same(ct, co)) out.items.push(...co);
    else {
      const settled = same(cb, co) ? { items: ct, pairs: [] } : refine(cb, ct, co);
      if (settled) {
        const all = (from: number, length: number) => Array.from({ length }, (_, k) => from + k);
        for (const [item, their] of settled.pairs) {
          const [mine, now, is] = settled.whole
            ? [all(o, co.length), all(out.items.length, co.length), all(t, ct.length)]
            : [[o + item], [out.items.length + item], [t + their]];
          out.stand.push({ ours: mine, items: now, was: settled.made ? [] : cb, is });
        }
        for (const [item, their] of settled.pairs) out.pairs.push([out.items.length + item, t + their]);
        if (!same(settled.items, co)) {
          out.changes.push(changeOf(co, settled.items));
          out.beside.push({ from: t, to: tEnd, was: cb });
        }
        out.items.push(...settled.items);
      } else {
        out.items.push(...co);
        out.conflicts.push(changeOf(cb, ct));
      }
    }
    if (!end) out.items.push(ours[oEnd]!);
    [b, t, o] = [i + 1, tEnd + 1, oEnd + 1];
  }
  return out;
}

/** A text read as code. */
interface Code {
  /** For each line what runs there, after what it stands inside of; undefined for a comment, an import or no word at all. */
  live: Array<string | undefined>;
  /** What each line stands inside of. */
  inside: string[];
  /** Every imported name as `module name`, and the names those have in the file. */
  imports: string[];
  locals: string[];
  /** Every name the file has at its top level, imported or its own, with repeats; and every name declared anywhere. */
  top: string[];
  declared: Set<string>;
  /** The names its code uses, imports aside. */
  uses: Set<string>;
  /** How many keys are in an object literal twice: the later one silently wins. */
  repeatedKeys: number;
}

function readCode(lines: readonly string[]): Code {
  const text = lines.join("\n");
  const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true);
  const out: Code = { live: [], inside: [], imports: [], locals: [], top: [], declared: new Set(), uses: new Set(), repeatedKeys: 0 };
  const importLines = new Set<number>();
  const lineAt = (at: number) => source.getLineAndCharacterOfPosition(at).line;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    for (let i = lineAt(statement.getStart(source)); i <= lineAt(statement.end); i++) importLines.add(i);
    const module = (statement.moduleSpecifier as ts.StringLiteral).text;
    const clause = statement.importClause;
    const add = (name: string, local: string) => (out.imports.push(`${module} ${name}`), out.locals.push(local));
    if (clause?.name) add("default", clause.name.text);
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) add("*", named.name.text);
    else if (named) for (const one of named.elements) add((one.propertyName ?? one.name).text, one.name.text);
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      const label = (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) && parent.name === node;
      if ((parent as ts.NamedDeclaration).name === node && !label && !ts.isShorthandPropertyAssignment(parent)) {
        out.declared.add(node.text);
        const statement = ts.isVariableDeclaration(parent) ? parent.parent.parent : parent;
        if (statement.parent === source) out.top.push(node.text);
      } else if (!label) out.uses.add(node.text);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.flatMap((p) => (p.name ? [p.name.getText(source).replace(/^["']|["']$/g, "")] : []));
      out.repeatedKeys += keys.length - new Set(keys).size;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  out.top.push(...out.locals);

  const firstLine = (node: ts.Node) => bare(node.getText(source).split("\n", 1)[0]!);
  // What tells one node from its like: a row by its first field, a block by whether its end is reached, the rest by how
  // it begins (a condition, a function's name).
  const label = (node: ts.Node, at: number): string => {
    if (ts.isObjectLiteralExpression(node))
      return `{${node.properties[0] ? firstLine(node.properties[0]).replace(/,$/, "") : ""}${node.properties.some(ts.isSpreadAssignment) ? " ..." : ""}}`;
    if (ts.isBlock(node))
      return node.statements.some((s) => s.end <= at && (ts.isReturnStatement(s) || ts.isThrowStatement(s))) ? "block after its end" : "block";
    return `${node.kind} ${firstLine(node)}`;
  };
  const starts = source.getLineStarts();
  for (const [i, line] of lines.entries()) {
    const at = starts[i]! + (line.length - line.trimStart().length);
    const around: string[] = [];
    let node: ts.Node = source;
    for (;;) {
      const inner = ts.forEachChild(node, (child) => (child.getFullStart() <= at && at < child.end ? child : undefined));
      if (!inner) break;
      if (inner.getStart(source) < at) around.push(label(inner, at));
      node = inner;
    }
    // Comments hang on the token after them, or on the one before in the same line.
    const token = (function last(n: ts.Node): ts.Node {
      const child = n.getChildren(source).find((c) => c.getFullStart() <= at && at < c.end);
      return child ? last(child) : n;
    })(source);
    const from = token.getFullStart();
    const comments = [...(ts.getLeadingCommentRanges(text, from) ?? []), ...(ts.getTrailingCommentRanges(text, from) ?? [])];
    const off = comments.some((c) => c.pos <= at && at < c.end) && at < token.getStart(source);
    out.inside.push(off ? "a comment" : around.join(" > "));
    out.live.push(!/\w/.test(line) || off || importLines.has(i) ? undefined : `${around.join(" > ")}${IN}${bare(line)}`);
  }
  return out;
}

const count = <T>(list: readonly T[]) => list.reduce((map, item) => map.set(item, (map.get(item) ?? 0) + 1), new Map<T, number>());
const broken = (text: string) => (ts.transpileModule(text, { reportDiagnostics: true }).diagnostics ?? []).length > 0;

/**
 * What is wrong with a merge that lined up: each a change of the release that did not arrive where it belongs, or that
 * undid something of the user's. `base` to `theirs` is what had to happen, `ours` to the result is what did.
 */
function doubts(base: readonly string[], theirs: readonly string[], ours: readonly string[], merged: Merged): WiringChange[] {
  const [b, t, o, r] = [base, theirs, ours, merged.items].map(readCode) as [Code, Code, Code, Code];
  const text = (key: string) => key.slice(key.indexOf(IN) + 1);
  const [nb, nt, no, nr] = [b, t, o, r].map((code) => count(code.live.filter((key) => key !== undefined))) as [
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
  ];
  // A line of the user's that stands for a generated one counts as that one, before and after.
  const swap = (map: Map<string, number>, out: Array<string | undefined>, into: Array<string | undefined>) => {
    for (const key of out) if (key !== undefined) map.set(key, (map.get(key) ?? 0) - 1);
    for (const key of into) if (key !== undefined) map.set(key, (map.get(key) ?? 0) + 1);
  };
  for (const { ours: mine, items, was, is } of merged.stand) {
    const now = is.map((i) => t.live[i]);
    swap(
      no,
      mine.map((i) => o.live[i]),
      was.length > 0 ? was.map((line) => b.live[base.indexOf(line)]) : now,
    );
    swap(
      nr,
      items.map((i) => r.live[i]),
      now,
    );
  }
  const n = (map: Map<string, number>, key: string) => map.get(key) ?? 0;
  const added = [...nt.keys()].filter((key) => n(nt, key) > n(nb, key));
  const removed = [...nb.keys()].filter((key) => n(nb, key) > n(nt, key));
  const bad: WiringChange[] = [];
  const add = (key: string) => bad.push({ remove: [], add: [text(key)] });
  const remove = (key: string) => bad.push({ remove: [text(key)], add: [] });

  // Every line that runs is there as often as both changes together make it, where it belongs: what the release adds came
  // once, what it takes out is gone, what it moves is not back or there twice, and what the user has is still there.
  for (const key of new Set([...nb.keys(), ...nt.keys(), ...no.keys(), ...nr.keys()])) {
    const [was, their, our, now] = [n(nb, key), n(nt, key), n(no, key), n(nr, key)];
    const due = their === was ? our : their > was ? (our < was ? -1 : Math.max(our, their)) : our > was ? -1 : Math.min(our, their);
    if (now !== due) (now > due && due >= 0 ? remove : add)(key);
  }
  // A line of the user's that stands for one of the release's stands where that one does.
  for (const [item, their] of merged.pairs) if (r.inside[item] !== t.inside[their]) bad.push({ remove: [], add: [theirs[their]!] });
  // A line it moves and changes does not come back where the user took it out, and one it takes out is not left behind
  // where the user changed and moved it.
  const mine = [...no.keys()].filter((key) => n(no, key) > n(nb, key) && n(nt, key) === 0);
  for (const key of removed.filter((k) => n(no, k) < n(nb, k))) {
    const written = added.filter((k) => n(no, k) < n(nt, k));
    if (written.some((k) => resembles(text(k), [text(key)]))) remove(key);
    if (mine.some((k) => subjects(text(k)) === subjects(text(key)) && resembles(text(k), [text(key)]))) remove(key);
  }
  // Between two lines of which the user has a second copy, a change could belong at either.
  const [cb, ct, co] = [base, theirs, ours].map((lines) => count(lines)) as [Map<string, number>, Map<string, number>, Map<string, number>];
  const twice = (line: string | undefined) => line !== undefined && tokens(line).size > 2 && n(co, line) > Math.max(n(cb, line), n(ct, line));
  for (const { from, to, was } of merged.beside)
    if (twice(theirs[from - 1]) || twice(theirs[to]) || was.some(twice)) bad.push({ remove: was, add: theirs.slice(from, to) });
  // Imports by name: the new ones are there, no name is there twice, and none that is used is missing.
  for (const name of t.imports)
    if (!b.imports.includes(name) && !r.imports.includes(name))
      bad.push({ remove: [], add: [`import { ${name.split(" ")[1]} } from "${name.split(" ")[0]}";`] });
  const repeated = (code: Code) => code.top.filter((name, k) => code.top.indexOf(name) !== k);
  for (const name of repeated(r)) if (!repeated(o).includes(name)) bad.push({ remove: [], add: [`${name}, a name your code has already`] });
  for (const name of new Set([...t.top, ...o.top]))
    if (r.uses.has(name) && !r.declared.has(name) && !r.locals.includes(name)) bad.push({ remove: [], add: [`${name}, which is used, imported or declared`] });
  if (r.repeatedKeys > o.repeatedKeys || (broken(merged.items.join("\n")) && !broken(ours.join("\n")))) bad.push(...merged.changes);
  return bad;
}

/** The user's text with a generated change merged in; with a conflict, the text as it was. */
export function mergeGenerated(base: string, theirs: string, ours: string): { text: string; changes: WiringChange[]; conflicts: WiringChange[] } {
  // A checkout with Windows line ends throughout is compared and written back as one.
  const windows = windowsLines(ours);
  const [b, t, o] = [base.split("\n"), theirs.split("\n"), (windows ? ours.replaceAll("\r\n", "\n") : ours).split("\n")];
  const merged = merge(b, t, o, (cb, ct, co) => {
    const settled = alreadyMade(cb, ct, co) ?? mergeImports(cb, ct, co);
    if (settled) return settled;
    const line = cb.length === 1 && ct.length === 1 && co.length === 1 ? mergeLine(cb[0]!, ct[0]!, co[0]!) : undefined;
    return line === undefined ? undefined : { items: [line], pairs: [[0, 0]] };
  });
  const conflicts = merged.conflicts.length > 0 ? merged.conflicts : doubts(b, t, o, merged);
  if (conflicts.length > 0) return { text: ours, changes: [], conflicts };
  const out = merged.items.join("\n");
  return { text: windows ? out.replaceAll("\n", "\r\n") : out, changes: merged.changes, conflicts };
}
