import { parse } from "acorn";

// Story 11.2: the import sites of one type-stripped module, found by a real JavaScript parse (acorn, pure JS: it runs the
// same in Node and in workerd). A hand tokenizer can be fooled (a regex after `)` hiding a quote, say); a parser cannot:
// every static import and re-export is a node of the tree, and every import() and require() call is found wherever it is.

export interface SpecifierSite {
  /** The specifier's text, without quotes. */
  specifier: string;
  /** Offsets of the string literal, quotes included. */
  start: number;
  end: number;
}

export interface LexedModule {
  specifiers: SpecifierSite[];
  /** `import(` or `require(` found (at these offsets): loading decided at run time. */
  dynamic: number[];
}

export class LexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LexError";
  }
}

type AnyNode = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (value: unknown): value is AnyNode => typeof value === "object" && value !== null && typeof (value as AnyNode).type === "string";

export function lexModule(code: string): LexedModule {
  let program: AnyNode;
  try {
    program = parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true }) as unknown as AnyNode;
  } catch (error) {
    throw new LexError(error instanceof Error ? error.message : String(error));
  }
  const specifiers: SpecifierSite[] = [];
  const dynamic: number[] = [];
  const stack: AnyNode[] = [program];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || (node.type === "ExportNamedDeclaration" && node.source)) {
      const source = node.source as AnyNode & { value: unknown };
      if (typeof source.value !== "string") throw new LexError(`a module specifier at ${source.start} is not a string`);
      specifiers.push({ specifier: source.value, start: source.start, end: source.end });
    } else if (node.type === "ImportExpression") {
      dynamic.push(node.start);
    } else if (node.type === "CallExpression") {
      const callee = node.callee as AnyNode & { name?: string };
      if (callee.type === "Identifier" && callee.name === "require") dynamic.push(node.start);
    }
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) if (isNode(c)) stack.push(c);
      } else if (isNode(child)) stack.push(child);
    }
  }
  specifiers.sort((a, b) => a.start - b.start);
  return { specifiers, dynamic: dynamic.sort((a, b) => a - b) };
}

/** Replaces each site's string literal with the (quoted) specifier `to` gives for it. */
export function rewriteSpecifiers(code: string, sites: SpecifierSite[], to: (specifier: string) => string): string {
  let out = "";
  let at = 0;
  for (const site of [...sites].sort((a, b) => a.start - b.start)) {
    out += code.slice(at, site.start) + JSON.stringify(to(site.specifier));
    at = site.end;
  }
  return out + code.slice(at);
}
