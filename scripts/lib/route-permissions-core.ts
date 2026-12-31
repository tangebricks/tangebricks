// Story 3.4: the route-permission gate's logic, pure (no I/O), so the CLI (scripts/lint-route-permissions.ts) and the
// workerd pin test (test/route-permission-defaults.test.ts) read routes the same way.
//
// A mutating route is any `.post(`, `.put(`, `.patch(`, `.delete(`, `.all(` call (on any receiver, chained or on its own
// line) whose first argument is not a string literal other than a path, and any `.on(` call naming a mutating method
// (every method of an array). An `.on(` whose methods are not literal cannot be read: that is a problem in itself.
//
// A route checks a permission only effectively:
// - `requirePermissionMiddleware(...)` among the registration's arguments; or
// - in the handler, `const x = await requirePermission(...)` (or a helper listed in the manifest's `permissionHelpers`)
//   followed by `if (...x...) return ...x...`, before any body read and before any database write.
// The permission id named must be declared. A helper must itself return `requirePermission`'s refusal.
// An exempt route (manifest `permissionExempt`) needs a reason and a `guard` found in the route, or in a `.use(` whose
// path covers it.

type MutatingMethod = "POST" | "PUT" | "PATCH" | "DELETE" | "ALL";
const MUTATING: readonly string[] = ["POST", "PUT", "PATCH", "DELETE", "ALL"];

interface SourceFile {
  /** Path used in the report (repo-relative, forward slashes). */
  path: string;
  text: string;
}

export interface MutatingRoute {
  file: string;
  line: number;
  method: MutatingMethod;
  /** The path argument as written: a literal's text, a template's text, or the expression. */
  path: string;
  /** Whether the registration checks a permission effectively. */
  checked: boolean;
  /** The declared permission ids the effective check names. */
  permissionIds: string[];
  /** Why the route does not count as checked, when it does not. */
  why?: string;
  /** The registration's text (comments blanked). */
  span: string;
}

export interface PermissionDecl {
  id: string;
  description: string;
  defaultRoles: string[];
  delegable?: boolean;
}

export interface ExemptDecl {
  method: string;
  path: string;
  reason?: string;
  guard?: string;
  kind?: string;
}

/** Story 6.11: one route the manifest declares (`httpRoutes`). */
export interface RouteDecl {
  method: string;
  path: string;
  operationId?: string;
  permission?: string;
  exempt?: string;
  tool?: boolean;
  idempotencyKey?: string;
  query?: Record<string, unknown>;
  body?: { from: string; required?: boolean; schema?: unknown };
  answers?: Record<string, { schema?: unknown }>;
}

export interface HelperDecl {
  name: string;
  reason?: string;
}

export interface BrickInput {
  id: string;
  production: boolean;
  files: SourceFile[];
  /** manifest `permissions` */
  permissions: PermissionDecl[];
  /** manifest `permissionExempt` */
  exempt: ExemptDecl[];
  /** manifest `permissionHelpers` */
  helpers?: HelperDecl[];
  /** Story 6.11: manifest `httpRoutes`, or undefined when the brick declares none. */
  declared?: RouteDecl[];
  /** The table from src/permissions.ts, or undefined when the brick has none. */
  codePermissions?: {
    brick: string;
    permissions: Record<string, { description: string; defaultRoles: readonly string[]; delegable?: boolean }>;
  };
}

export interface Problem {
  brick: string;
  production: boolean;
  message: string;
}

const PERMISSION_LITERAL = /["']([a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,31})["']/g;
const BODY_READ = /\bc\.req\.(?:json|parseBody|text|valid|formData|arrayBuffer|blob)\s*\(|\.req\.raw\.body\b/;
const DB_WRITE = /\.(?:run|batch|exec|insert|update|upsert)\s*\(|["'`]\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/;

/** The index just past the template literal starting at `start` (a backtick), following `${ ... }` nesting. */
function templateEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && text[i + 1] === "{") {
      i = callEnd(text, i + 1);
      continue;
    }
    i++;
  }
  return text.length;
}

/**
 * The index just past the bracket group whose opening bracket is at `open`, skipping strings, templates, comments and
 * regex literals. Returns text.length when it never closes.
 */
export function callEnd(text: string, open: number): number {
  let depth = 0;
  let i = open;
  let prevSignificant = "(";
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch) i += text[i] === "\\" ? 2 : 1;
      i++;
      prevSignificant = ch;
      continue;
    }
    if (ch === "`") {
      i = templateEnd(text, i);
      prevSignificant = "`";
      continue;
    }
    if (ch === "/" && /[(,=:[!&|?{};]/.test(prevSignificant)) {
      i++;
      let inClass = false;
      while (i < text.length && (inClass || text[i] !== "/")) {
        if (text[i] === "\\") i++;
        else if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (i < text.length && /[a-z]/.test(text[i]!)) i++;
      prevSignificant = "/";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    if (!/\s/.test(ch)) prevSignificant = ch;
    i++;
  }
  return text.length;
}

/** The text with every comment blanked out (lengths and newlines kept), so a comment never counts. */
export function withoutComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i);
      const end = nl === -1 ? text.length : nl;
      out += " ".repeat(end - i);
      i = end;
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      out += text.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "`") {
      const end = templateEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** One argument at `from`: its kind, its value (a literal's content, or the expression's text) and where it ends. */
function argumentAt(text: string, from: number): { kind: "string" | "template" | "array" | "other"; value: string; end: number } | undefined {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  const ch = text[i];
  if (ch === undefined || ch === ")") return undefined;
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
    return { kind: "string", value: text.slice(i + 1, j), end: j + 1 };
  }
  if (ch === "`") {
    const end = templateEnd(text, i);
    return { kind: "template", value: text.slice(i + 1, end - 1), end };
  }
  if (ch === "[") {
    const end = callEnd(text, i);
    return { kind: "array", value: text.slice(i, end), end };
  }
  // Any other expression: up to the next top-level comma or the closing parenthesis.
  let j = i;
  while (j < text.length && text[j] !== "," && text[j] !== ")") {
    if ("([{".includes(text[j]!) || text[j] === '"' || text[j] === "'" || text[j] === "`")
      j = text[j] === '"' || text[j] === "'" ? argumentAt(text, j)!.end : text[j] === "`" ? templateEnd(text, j) : callEnd(text, j);
    else j++;
  }
  return { kind: "other", value: text.slice(i, j).trim(), end: j };
}

function nextArgumentStart(text: string, end: number): number | undefined {
  let i = end;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return text[i] === "," ? i + 1 : undefined;
}

/** Whether a string-literal first argument is a route path (as opposed to `headers.delete("content-type")`). */
const isPathLiteral = (value: string) => value.startsWith("/") || value === "*" || value.startsWith("*");

export interface Registration {
  line: number;
  method: string;
  path: string;
  /** Start and end of the registration call. */
  start: number;
  end: number;
  /** A registration whose methods cannot be read (`.on(methods, ...)` with a non-literal). */
  unreadable?: string;
}

/**
 * Every route registration in a file (comments already blanked in `text`). The mutating ones by default; with `includeGet`
 * (story 6.11) the GET ones too: `.get(` with a path literal first (a string or template starting with "/"), or with any
 * other first argument followed by a handler (so `map.get(key)` and `kv.get(key, "json")` are not routes), and `.on(`
 * naming GET.
 */
export function findRegistrations(text: string, options: { includeGet?: boolean } = {}): Registration[] {
  const out: Registration[] = [];
  const re = options.includeGet ? /\.\s*(get|post|put|patch|delete|all|on)\s*\(/g : /\.\s*(post|put|patch|delete|all|on)\s*\(/g;
  const counted = options.includeGet ? [...MUTATING, "GET"] : MUTATING;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // Promise.all(...) is not a route.
    if (m[1] === "all" && /\bPromise\s*$/.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const end = callEnd(text, open);
    const line = lineOf(text, m.index);
    const first = argumentAt(text, open + 1);
    if (!first) continue;
    if (m[1] === "on") {
      let methods: string[];
      if (first.kind === "string") methods = [first.value.toUpperCase()];
      else if (first.kind === "array" && /^\[\s*(?:["'][A-Za-z]+["']\s*,?\s*)*\]$/.test(first.value))
        methods = [...first.value.matchAll(/["']([A-Za-z]+)["']/g)].map((x) => x[1]!.toUpperCase());
      else {
        const at = nextArgumentStart(text, first.end);
        const pathArg = at === undefined ? undefined : argumentAt(text, at);
        // Only a call that looks like a route (a path second) is a registration with unreadable methods.
        if (pathArg && (pathArg.kind !== "string" || isPathLiteral(pathArg.value)))
          out.push({ line, method: "?", path: pathArg.value, start: m.index, end, unreadable: first.value });
        continue;
      }
      const mutating = methods.filter((x) => counted.includes(x));
      if (mutating.length === 0) continue;
      const at = nextArgumentStart(text, first.end);
      const pathArg = at === undefined ? undefined : argumentAt(text, at);
      if (!pathArg || (pathArg.kind === "string" && !isPathLiteral(pathArg.value))) continue;
      for (const method of mutating) out.push({ line, method, path: pathArg.value, start: m.index, end });
      continue;
    }
    if (first.kind === "string" && !isPathLiteral(first.value)) continue;
    if (m[1] === "get" && !(first.kind === "string" || (first.kind === "template" && first.value.startsWith("/")))) {
      const at = nextArgumentStart(text, first.end);
      const handler = at === undefined ? undefined : argumentAt(text, at);
      if (!handler || handler.kind !== "other" || handler.value.startsWith("{")) continue;
    }
    out.push({ line, method: m[1]!.toUpperCase(), path: first.value, start: m.index, end });
  }
  return out;
}

/** The body text of a function declared in `text` as `function name(` or `const name = ...`, or undefined. */
function helperBody(text: string, name: string): string | undefined {
  const fn = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(text);
  if (fn) {
    const paramsEnd = callEnd(text, fn.index + fn[0].length - 1);
    // Skip a return type (`: Promise<{ a } | { b }>`): the body is the first `{` outside angle brackets.
    let brace = -1;
    let angle = 0;
    for (let i = paramsEnd; i < text.length; i++) {
      const ch = text[i];
      if (ch === "<") angle++;
      else if (ch === ">" && text[i - 1] !== "=") angle--;
      else if (ch === "{" && angle === 0) {
        brace = i;
        break;
      }
    }
    return brace === -1 ? undefined : text.slice(brace, callEnd(text, brace));
  }
  const decl = new RegExp(`\\b(?:const|let)\\s+${name}\\s*(?::[^=]+)?=\\s*`).exec(text);
  if (!decl) return undefined;
  const arrow = text.indexOf("=>", decl.index + decl[0].length);
  if (arrow === -1) return undefined;
  let i = arrow + 2;
  while (/\s/.test(text[i] ?? "")) i++;
  if (text[i] === "{") return text.slice(i, callEnd(text, i));
  // An expression body: up to the end of its statement.
  let j = i;
  while (j < text.length && text[j] !== ";") j = "([{".includes(text[j]!) ? callEnd(text, j) : j + 1;
  return text.slice(i, j);
}

/** Whether a helper body passes `requirePermission`'s refusal back to its caller. */
function helperChecks(body: string): boolean {
  if (/^\s*\(?\s*(?:await\s+)?requirePermission\s*\(/.test(body)) return true;
  if (/\breturn\s+(?:await\s+)?requirePermission\s*\(/.test(body)) return true;
  return effectiveCalls(body, ["requirePermission"]).length > 0;
}

/** `const x = await <fn>(...)` followed by `if (...x...) return ...x...`: the index of each such call, with its text. */
function effectiveCalls(text: string, callees: readonly string[]): Array<{ index: number; call: string }> {
  if (callees.length === 0) return [];
  const out: Array<{ index: number; call: string }> = [];
  const re = new RegExp(`\\bconst\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*await\\s+(${callees.join("|")})\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[1]!;
    const callStart = m.index + m[0].length - 1;
    const end = callEnd(text, callStart);
    const after = text.slice(end).replace(/^\s*;?\s*/, "");
    const handled = new RegExp(`^if\\s*\\(([^()]|\\([^()]*\\))*\\b${name}\\b([^()]|\\([^()]*\\))*\\)\\s*\\{?\\s*return\\b[^;]*\\b${name}\\b`).test(after);
    if (handled) out.push({ index: m.index, call: text.slice(m.index, end) });
  }
  return out;
}

/** Whether `pattern` (a `.use(` path, `*` as a suffix wildcard) covers the route path. */
const covers = (pattern: string, path: string) => (pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path);

const sameRoles = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

/**
 * Whether a registration's text checks a permission effectively, the declared ids it names, and why not when it does not
 * (see the header). `callees` are requirePermission and the brick's valid helpers.
 */
function permissionCheckOf(span: string, callees: readonly string[], declared: ReadonlySet<string>): { checked: boolean; ids: string[]; why: string } {
  let checked = false;
  let why = "no requirePermission check";
  let ids: string[] = [];
  const middleware = /\brequirePermissionMiddleware\s*\(/.exec(span);
  if (middleware) {
    const call = span.slice(middleware.index, callEnd(span, middleware.index + middleware[0].length - 1));
    ids = [...call.matchAll(PERMISSION_LITERAL)].map((x) => x[1]!);
    checked = ids.some((id) => declared.has(id));
    if (!checked) why = "requirePermissionMiddleware names no declared permission";
    return { checked, ids, why };
  }
  const calls = effectiveCalls(span, callees);
  const firstRead = span.search(BODY_READ);
  const firstWrite = span.search(DB_WRITE);
  for (const call of calls) {
    const callIds = [...call.call.matchAll(PERMISSION_LITERAL)].map((x) => x[1]!).filter((id) => declared.has(id));
    if (callIds.length === 0) {
      why = "the check names no declared permission";
      continue;
    }
    if ((firstRead !== -1 && firstRead < call.index) || (firstWrite !== -1 && firstWrite < call.index)) {
      why = "the check comes after the body is read or the database is written";
      continue;
    }
    checked = true;
    ids = callIds;
    break;
  }
  if (!checked && calls.length === 0 && new RegExp(`\\b(?:${callees.join("|")})\\s*\\(`).test(span)) why = "the check's refusal is not returned";
  return { checked, ids, why };
}

/** The brick's helpers that pass requirePermission's refusal back (the rest are reported by checkBrick). */
function validHelpers(brick: BrickInput, files: ReadonlyArray<{ text: string }>): string[] {
  return (brick.helpers ?? [])
    .filter((h) => {
      const body = files.map((f) => helperBody(f.text, h.name)).find((b) => b !== undefined);
      return body !== undefined && helperChecks(body);
    })
    .map((h) => h.name);
}

/** The gate's findings for one brick. Pure: no I/O. */
export function checkBrick(brick: BrickInput): { routes: MutatingRoute[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const problem = (message: string) => problems.push({ brick: brick.id, production: brick.production, message });
  const declared = new Set(brick.permissions.map((p) => p.id));
  const files = brick.files.map((f) => ({ path: f.path, text: withoutComments(f.text) }));

  // Declared permissions: the manifest and src/permissions.ts agree, brick id included.
  const code = brick.codePermissions;
  if (brick.permissions.length > 0 || code) {
    if (!code) problem("manifest declares permissions but src/permissions.ts has no permission table");
    else {
      if (code.brick !== brick.id) problem(`src/permissions.ts names brick "${code.brick}", not "${brick.id}"`);
      for (const p of brick.permissions) {
        const c = code.permissions[p.id];
        if (!c) problem(`permission ${p.id} is in the manifest but not in src/permissions.ts`);
        else if (c.description !== p.description || !sameRoles(c.defaultRoles, p.defaultRoles) || (c.delegable === false) !== (p.delegable === false))
          problem(`permission ${p.id} differs between the manifest and src/permissions.ts (description, defaultRoles or delegable)`);
      }
      for (const id of Object.keys(code.permissions)) if (!declared.has(id)) problem(`permission ${id} is in src/permissions.ts but not in the manifest`);
    }
  }

  // Helpers: each must be defined in the brick and pass requirePermission's refusal back.
  const helpers: string[] = [];
  for (const h of brick.helpers ?? []) {
    const body = files.map((f) => helperBody(f.text, h.name)).find((b) => b !== undefined);
    if (body === undefined) problem(`permissionHelpers names ${h.name}, which no file of the brick defines`);
    else if (!helperChecks(body)) problem(`permissionHelpers ${h.name} does not return requirePermission's refusal`);
    else helpers.push(h.name);
  }
  const callees = ["requirePermission", ...helpers];

  const routes: MutatingRoute[] = [];
  const uses = files.flatMap((f) =>
    [...f.text.matchAll(/\.\s*use\s*\(\s*["'`]([^"'`]+)["'`]/g)].map((u) => ({
      file: f.path,
      pattern: u[1]!,
      span: f.text.slice(u.index, callEnd(f.text, u.index! + u[0].indexOf("("))),
    })),
  );
  for (const f of files) {
    for (const r of findRegistrations(f.text)) {
      const span = f.text.slice(r.start, r.end);
      if (r.unreadable !== undefined) {
        problem(`${f.path}:${r.line} .on(${r.unreadable}, ${r.path}) registers a route whose methods cannot be read; name them literally`);
        continue;
      }
      const { checked, ids, why } = permissionCheckOf(span, callees, declared);
      routes.push({
        file: f.path,
        line: r.line,
        method: r.method as MutatingMethod,
        path: r.path,
        checked,
        permissionIds: ids,
        span,
        ...(checked ? {} : { why }),
      });
    }
  }

  // Every id a requirePermission call names is declared.
  for (const f of files) {
    const re = /\brequirePermission(?:Middleware)?\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(f.text))) {
      for (const x of f.text.slice(m.index, callEnd(f.text, m.index + m[0].length - 1)).matchAll(PERMISSION_LITERAL)) {
        if (!declared.has(x[1]!)) problem(`${f.path} checks permission ${x[1]}, which the manifest does not declare`);
      }
    }
  }

  // Exemptions: each with a reason and a guard found in the route (or a .use covering it), each matching a route.
  const used = new Set<string>();
  for (const r of routes) {
    if (r.checked) continue;
    const e = brick.exempt.find((x) => x.method.toUpperCase() === r.method && x.path === r.path);
    if (!e) {
      problem(
        `${r.file}:${r.line} ${r.method} ${r.path} checks no permission: ${r.why} (call requirePermission, or list it in permissionExempt with a reason and guard)`,
      );
      continue;
    }
    used.add(`${e.method.toUpperCase()} ${e.path}`);
    if (!e.reason || e.reason.trim().length < 10) problem(`permissionExempt ${e.method} ${e.path} has no reason`);
    if (!e.guard || e.guard.trim().length < 2) problem(`permissionExempt ${e.method} ${e.path} names no guard`);
    else if (!r.span.includes(e.guard) && !uses.some((u) => u.file === r.file && covers(u.pattern, r.path) && u.span.includes(e.guard!)))
      problem(`permissionExempt ${e.method} ${e.path}: its guard ${e.guard} is not in the route (nor in a .use covering it)`);
  }
  for (const e of brick.exempt) {
    const key = `${e.method.toUpperCase()} ${e.path}`;
    if (!used.has(key)) problem(`permissionExempt ${key} matches no unchecked mutating route`);
  }
  return { routes, problems };
}

const IDEMPOTENCY_HEADER = /\.header\(\s*["'`]idempotency-key["'`]\s*\)/i;
const QUERY_READ = /\.req\.query\(\s*["']([^"']+)["']\s*\)/g;
const JSON_BODY_READ = /\bc\.req\.(?:json|valid)\s*\(/;

/**
 * Story 6.11: a brick that declares its routes (manifest `httpRoutes`) declares exactly the routes its code registers,
 * GET included. For each registered route the declaration must name the permission the route checks (and only when it
 * checks one), its `permissionExempt` kind (and only when it is exempt), the query parameters it reads by name, whether
 * it reads an Idempotency-Key header, and, when it parses a JSON body, the schema it parses it with (`body.from`, which
 * the route must use). Every declared route must be registered. A brick that declares nothing is not checked here.
 * Pure: no I/O. (The declared body schemas are compared with the code's zod schemas by scripts/lint-route-permissions.ts.)
 */
export function checkDeclarations(brick: BrickInput): Problem[] {
  if (brick.declared === undefined) return [];
  const problems: Problem[] = [];
  const problem = (message: string) => problems.push({ brick: brick.id, production: brick.production, message });
  const declaredIds = new Set(brick.permissions.map((p) => p.id));
  const files = brick.files.map((f) => ({ path: f.path, text: withoutComments(f.text) }));
  const callees = ["requirePermission", ...validHelpers(brick, files)];
  const matched = new Set<RouteDecl>();
  for (const f of files) {
    for (const r of findRegistrations(f.text, { includeGet: true })) {
      if (r.unreadable !== undefined) continue; // checkBrick reports it
      const where = `${f.path}:${r.line} ${r.method} ${r.path}`;
      if (!r.path.startsWith("/") || r.path.includes("${")) {
        problem(`${where}: the route's path is not a literal, so it cannot be declared; write it literally`);
        continue;
      }
      const decl = brick.declared.find((d) => d.method.toUpperCase() === r.method && d.path === r.path);
      if (!decl) {
        problem(`${where} is registered but not declared in httpRoutes`);
        continue;
      }
      matched.add(decl);
      const span = f.text.slice(r.start, r.end);
      const check = permissionCheckOf(span, callees, declaredIds);
      if (decl.permission !== undefined && !(check.checked && check.ids.includes(decl.permission)))
        problem(`${where} is declared with permission ${decl.permission}, but the code checks ${check.checked ? check.ids.join(", ") : "none"}`);
      if (decl.permission === undefined && check.checked) problem(`${where} checks permission ${check.ids.join(", ")}; declare it (permission)`);
      const entry = brick.exempt.find((e) => e.method.toUpperCase() === r.method && e.path === r.path);
      if ((decl.exempt ?? null) !== (entry?.kind ?? null))
        problem(`${where} is declared exempt ${decl.exempt ?? "(none)"}, but permissionExempt says ${entry ? (entry.kind ?? "(no kind)") : "(none)"}`);
      const readsKey = IDEMPOTENCY_HEADER.test(span);
      if (readsKey !== (decl.idempotencyKey !== undefined))
        problem(
          readsKey
            ? `${where} reads an Idempotency-Key header; declare idempotencyKey`
            : `${where} is declared with idempotencyKey, but the route reads no Idempotency-Key header`,
        );
      const read = [...new Set([...span.matchAll(QUERY_READ)].map((x) => x[1]!))].sort();
      const said = Object.keys(decl.query ?? {}).sort();
      if (read.join(",") !== said.join(",")) problem(`${where} reads query parameters [${read.join(", ")}], but declares [${said.join(", ")}]`);
      if (decl.body !== undefined && !new RegExp(`\\b${decl.body.from}\\s*\\.\\s*(?:safeParse|parse|safeParseAsync|parseAsync)\\s*\\(`).test(span))
        problem(`${where} is declared with body schema ${decl.body.from}, which the route does not parse`);
      // Story 15.12: a route that declares its answers and no body says that it takes none.
      if (decl.body === undefined && JSON_BODY_READ.test(span) && ((decl.exempt === undefined && decl.tool !== false) || decl.answers !== undefined))
        problem(`${where} reads a JSON body but declares no body (body.from: the zod schema it parses it with)`);
    }
  }
  for (const d of brick.declared) {
    if (!matched.has(d)) problem(`httpRoutes ${d.method} ${d.path} is declared, but no file of the brick registers it`);
  }
  return problems;
}
