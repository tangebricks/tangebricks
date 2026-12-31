/**
 * Issue #218: the Studio API's route inventory. apps/studio-api/src/index.ts is being split into route modules; this
 * lists every route with its place in the order and its guards, so a move that loses or changes one shows up as a diff of
 * apps/studio-api/route-inventory.txt.
 *
 * Read from the running app (`createStudioApiApp()`):
 *   - every method and path Hono holds, in registration order;
 *   - the middleware that really runs before each route (the app's own router is asked);
 *   - an earlier route that answers the path instead;
 *   - whether a write with a session cookie and a foreign Origin is refused (the CSRF check is sent a request).
 *
 * Read from the source (the app cannot tell what a handler checks):
 *   - the registrations again, in mount order. They must equal the running app's, entry by entry, or building the
 *     inventory throws: so no route is missing from the reading of the source;
 *   - per handler, in source order: the calls to guard functions (GUARD_NAMES: session, project role, org role, platform
 *     operator, approvals, rate limits, signatures) with their arguments and the condition under which the handler then
 *     leaves; every `if` that answers 401, 403, 429 or another function's status; the comparisons of a caller's kind or
 *     role; the reads of the member table; and for each of them the conditions it stands under;
 *   - every studio-api function a handler reaches that holds such a check, once, with its own checks. A guard function
 *     also has a digest of its whole body, so any edit to one shows;
 *   - the rate limits' numbers, and a digest of each inline middleware and of the app's error handler.
 *
 * It says that a check is there and in what order. It does not prove that a check is right or enough, or that a write
 * comes after it. Not listed: a refusal with another status (400, 404, 409, 422), or one with 401, 403 or 429 written in a form
 * other than an `if` (a ternary, a switch); a check in a function that is no guard by name and refuses by its return value;
 * an edit to a constant a guard reads, other than the rate limits; and what packages/* and bricks/* check (the MCP tools'
 * scopes, for one). What a caller is really answered is control-plane-attack.test.ts, rbac-and-tenancy.test.ts and
 * auth-rbac.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STUDIO_SRC = join(ROOT, "apps/studio-api/src");
export const ROUTE_INVENTORY_FILE = join(ROOT, "apps/studio-api/route-inventory.txt");

/** Functions that decide whether a caller may go on. A name that ends in Refusal or RateLimited is one, too. */
const GUARD_NAMES =
  /^(?:resolveStudio(?:Caller|AuthSession)|authorize[A-Z]\w*|refuse[A-Z]\w*|verify[A-Z]\w*|gate[A-Z]\w*|guard[A-Z]\w*|claim[A-Z]\w*|can(?:Manage|Read|Mutate)[A-Z]\w*|require[A-Z]\w*|rateLimit|callerStillAllowedSql|checkWebSocketOrigin|createHttpGuard|assertPublicUrl)$|(?:Refusal|RateLimited)$/;
const CALLER_WORDS = new Set(["mcp_token", "session", "agent", "human", "owner", "admin", "builder", "editor", "viewer"]);
const VERBS = new Set(["get", "post", "put", "patch", "delete", "all", "use"]);

/** The part of a Hono app the inventory reads. */
export interface InventoryApp {
  readonly routes: ReadonlyArray<{ method: string; path: string }>;
  readonly router: { match(method: string, path: string): unknown };
  request(path: string, init: RequestInit, env: object): Response | Promise<Response>;
}

type FunctionNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Registration {
  kind: string;
  path: string;
  file: string;
  handler: ts.Expression;
}

/** Every .ts file under apps/studio-api/src, by its path there ("routes/projects.ts"). */
export function readStudioSources(dir: string = STUDIO_SRC): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
    const full = join(entry.parentPath, entry.name);
    out.set(relative(dir, full).replaceAll("\\", "/"), readFileSync(full, "utf8"));
  }
  return out;
}

const isFunctionNode = (node: ts.Node | undefined): node is FunctionNode =>
  node !== undefined && (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node));

/** Source text on one line, without comments, so formatting never changes the inventory. */
function textOf(node: ts.Node): string {
  const scanner = ts.createPrinter({ removeComments: true });
  return scanner
    .printNode(ts.EmitHint.Unspecified, node, node.getSourceFile())
    .replace(/\s+/g, " ")
    .replace(/,\s*([)\]}])/g, "$1")
    .trim();
}

const digest = (node: ts.Node) =>
  createHash("sha256")
    .update(textOf(node).replace(/^export /, ""))
    .digest("hex")
    .slice(0, 8);

class StudioSource {
  private readonly files = new Map<string, ts.SourceFile>();
  private readonly scopes = new Map<ts.Node, Map<string, ts.Node>>();
  /** What a followed function holds; empty when it holds no check. */
  private readonly held = new Map<ts.Node, string[]>();
  readonly names = new Map<string, ts.Node>();
  readonly errorHandlers: string[] = [];

  constructor(sources: ReadonlyMap<string, string>) {
    for (const [path, text] of sources) this.files.set(path, ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  }

  file(path: string): ts.SourceFile {
    const file = this.files.get(path);
    if (!file) throw new Error(`[route-inventory] no source file ${path}`);
    return file;
  }

  /** The names a node's own scope declares. */
  private scopeOf(node: ts.Node): Map<string, ts.Node> {
    const known = this.scopes.get(node);
    if (known) return known;
    const names = new Map<string, ts.Node>();
    const declare = (name: ts.BindingName, value: ts.Node) => {
      if (ts.isIdentifier(name)) names.set(name.text, value);
      else for (const element of name.elements) if (ts.isBindingElement(element)) declare(element.name, element);
    };
    if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      for (const statement of node.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name) names.set(statement.name.text, statement);
        else if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) declare(d.name, d);
        else if (ts.isImportDeclaration(statement) && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
          for (const specifier of statement.importClause.namedBindings.elements) names.set(specifier.name.text, specifier);
        }
      }
    } else if (isFunctionNode(node) || ts.isMethodDeclaration(node)) {
      for (const parameter of node.parameters) declare(parameter.name, parameter);
    } else if ((ts.isForOfStatement(node) || ts.isForStatement(node)) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      for (const d of node.initializer.declarations) declare(d.name, d);
    }
    this.scopes.set(node, names);
    return names;
  }

  /** What an identifier names, followed through imports between studio-api's own files. */
  declarationOf(identifier: ts.Identifier): ts.Node | undefined {
    for (let at: ts.Node | undefined = identifier.parent; at; at = at.parent) {
      const found = this.scopeOf(at).get(identifier.text);
      if (!found) continue;
      if (!ts.isImportSpecifier(found)) return found;
      const from = (found.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text;
      if (!from.startsWith(".")) return undefined;
      const target = this.files.get(posix.join(posix.dirname(at.getSourceFile().fileName), from));
      return target && this.scopeOf(target).get((found.propertyName ?? found.name).text);
    }
    return undefined;
  }

  functionOf(identifier: ts.Identifier): FunctionNode | undefined {
    const found = this.declarationOf(identifier);
    if (isFunctionNode(found)) return found;
    if (found && ts.isVariableDeclaration(found) && isFunctionNode(found.initializer)) return found.initializer;
    return undefined;
  }

  /** The strings a `for (const path of LIST)` runs over. */
  private stringsOf(expression: ts.Expression): string[] {
    let at = expression;
    while (ts.isAsExpression(at) || ts.isParenthesizedExpression(at)) at = at.expression;
    if (ts.isArrayLiteralExpression(at)) return at.elements.map((e) => this.stringOf(e, new Map()));
    if (ts.isIdentifier(at)) {
      const found = this.declarationOf(at);
      if (found && ts.isVariableDeclaration(found) && found.initializer) return this.stringsOf(found.initializer);
    }
    throw new Error(`[route-inventory] cannot read the paths of: ${textOf(expression)}`);
  }

  private stringOf(expression: ts.Expression, loop: ReadonlyMap<string, string>): string {
    if (ts.isStringLiteralLike(expression)) return expression.text;
    if (ts.isIdentifier(expression) && loop.has(expression.text)) return loop.get(expression.text)!;
    throw new Error(`[route-inventory] a route path that is not a string: ${textOf(expression)}`);
  }

  /** The registrations a function makes on the Hono app it creates, in order, mounted routers included. */
  registrationsOf(fn: FunctionNode): Registration[] {
    if (!fn.body || !ts.isBlock(fn.body)) throw new Error("[route-inventory] a route factory without a body");
    const router = [...this.scopeOf(fn.body)].find(
      ([, d]) => ts.isVariableDeclaration(d) && d.initializer && ts.isNewExpression(d.initializer) && textOf(d.initializer.expression) === "Hono",
    )?.[0];
    if (!router) throw new Error("[route-inventory] a route factory that creates no Hono app");
    const file = fn.getSourceFile().fileName;
    const out: Registration[] = [];
    const walk = (statement: ts.Statement, loop: ReadonlyMap<string, string>): void => {
      if (ts.isForOfStatement(statement) && ts.isVariableDeclarationList(statement.initializer)) {
        const variable = statement.initializer.declarations[0]!.name.getText();
        const body = ts.isBlock(statement.statement) ? [...statement.statement.statements] : [statement.statement];
        for (const value of this.stringsOf(statement.expression)) for (const inner of body) walk(inner, new Map([...loop, [variable, value]]));
        return;
      }
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return;
      const call = statement.expression;
      if (!ts.isPropertyAccessExpression(call.expression) || call.expression.expression.getText() !== router) return;
      const verb = call.expression.name.text;
      if (verb === "onError") {
        this.errorHandlers.push(`errors: inline ${digest(call.arguments[0]!)}`);
        return;
      }
      if (verb === "route") {
        const mounted = call.arguments[1];
        const factory = mounted && ts.isCallExpression(mounted) && ts.isIdentifier(mounted.expression) ? this.functionOf(mounted.expression) : undefined;
        if (!factory || this.stringOf(call.arguments[0]!, loop) !== "/") throw new Error(`[route-inventory] cannot follow ${textOf(call)}`);
        out.push(...this.registrationsOf(factory));
        return;
      }
      if (!VERBS.has(verb)) throw new Error(`[route-inventory] cannot read ${textOf(call).slice(0, 120)}`);
      const path = this.stringOf(call.arguments[0]!, loop);
      for (const handler of call.arguments.slice(1)) out.push({ kind: verb, path, file, handler });
    };
    for (const statement of fn.body.statements) walk(statement, new Map());
    return out;
  }

  /** How a statement leaves the function it is in, or undefined when it does not. */
  private leaves(statement: ts.Statement): { how: string; text: string } | undefined {
    let found: { how: string; text: string } | undefined;
    const look = (at: ts.Node): void => {
      if (found || isFunctionNode(at)) return;
      if (ts.isThrowStatement(at)) found = { how: "a throw", text: textOf(at) };
      else if (ts.isReturnStatement(at)) {
        const last = at.expression && ts.isCallExpression(at.expression) ? at.expression.arguments[1] : undefined;
        found = { how: last ? textOf(last) : at.expression ? "its own answer" : "a return", text: textOf(at) };
      } else ts.forEachChild(at, look);
    };
    look(statement);
    return found;
  }

  /** The conditions a node stands under, from `top` (or its function) down: " [when a && b]". */
  private when(node: ts.Node, top?: ts.Node): string {
    const conditions: string[] = [];
    for (let at = node; at.parent && at !== top && !isFunctionNode(at); at = at.parent) {
      const { parent } = at;
      if (ts.isIfStatement(parent) && parent.thenStatement === at) conditions.unshift(textOf(parent.expression));
      if (ts.isIfStatement(parent) && parent.elseStatement === at) conditions.unshift(`not (${textOf(parent.expression)})`);
      if (ts.isConditionalExpression(parent) && parent.condition !== at) {
        conditions.unshift(parent.whenTrue === at ? textOf(parent.condition) : `not (${textOf(parent.condition)})`);
      }
    }
    return conditions.length > 0 ? ` [when ${conditions.join(" && ")}]` : "";
  }

  /** What the code around a check does with it: " -> exits if !authz.ok with authz.status". */
  private exitAfter(node: ts.Node): string {
    const describe = (test: ts.IfStatement, top?: ts.Node): string | undefined => {
      const left = this.leaves(test.thenStatement);
      return left && ` -> exits if ${textOf(test.expression)} with ${left.how}${top ? this.when(test, top) : ""}`;
    };
    // up to the statement the check is in
    let at: ts.Node = node;
    let bound: string | undefined;
    while (at.parent && !ts.isStatement(at) && !isFunctionNode(at)) {
      if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name)) bound = at.name.text;
      if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(at.left)) bound = at.left.text;
      at = at.parent;
    }
    if (ts.isIfStatement(at)) return describe(at) ?? "";
    if (ts.isReturnStatement(at) || isFunctionNode(at)) return " -> returned";
    if (bound === undefined) return "";
    // the first later `if` that names the result and leaves, inside the block that declares it
    const name = bound;
    let scope: ts.Node = at.parent;
    while (scope.parent && !this.scopeOf(scope).has(name)) scope = scope.parent;
    let answer: string | undefined;
    const look = (n: ts.Node): void => {
      if (answer !== undefined || (n !== scope && this.scopeOf(n).has(name))) return;
      if (ts.isIfStatement(n) && n.pos >= at.end && new RegExp(`\\b${name}\\b`).test(textOf(n.expression))) answer = describe(n, scope);
      if (answer === undefined) ts.forEachChild(n, look);
    };
    look(scope);
    return answer ?? " -> no exit found on its result";
  }

  /** The checks in a node, in source order; a function that holds some is named here and listed once on its own. */
  checksIn(root: ts.Node): string[] {
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node)) return;
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        if (/SELECT\b[^]*\bFROM studio_org_members\b/.test(node.getText())) out.push(`sql ${textOf(node)}${this.exitAfter(node)}${this.when(node)}`);
      }
      if (ts.isIfStatement(node)) {
        const left = this.leaves(node.thenStatement);
        if (left && (/\b(?:401|403|429)\b/.test(left.text) || /\.status\b/.test(left.how))) {
          out.push(`refuses ${left.how} if ${textOf(node.expression)}${this.when(node)}`);
        }
      }
      if (ts.isBinaryExpression(node) && /^[!=]==$/.test(node.operatorToken.getText()) && ts.isStringLiteral(node.right) && CALLER_WORDS.has(node.right.text)) {
        out.push(`test ${textOf(node)}${this.exitAfter(node)}${this.when(node)}`);
      }
      if (ts.isIdentifier(node) && !this.isOnlyAName(node)) {
        const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
        const guard = GUARD_NAMES.test(node.text);
        const fn = this.functionOf(node);
        const inside = fn !== undefined && fn.pos >= root.pos && fn.end <= root.end && fn.getSourceFile() === root.getSourceFile();
        const holds = fn !== undefined && !inside && this.follow(node.text, fn).length > 0;
        if (guard && called) out.push(`guard ${textOf(node.parent)}${this.exitAfter(node.parent)}${this.when(node.parent)}`);
        else if (guard && fn) out.push(`guard ${node.text}`);
        else if (holds) out.push(`calls ${node.text}${this.when(node)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
    // a helper called again says nothing new; a check made again does
    return out.filter((line, i) => !line.startsWith("calls ") || out.indexOf(line) === i);
  }

  private isOnlyAName(node: ts.Identifier): boolean {
    const parent = node.parent;
    return (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ((ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node)
    );
  }

  private follow(name: string, fn: FunctionNode): string[] {
    const known = this.held.get(fn);
    if (known) return known;
    this.held.set(fn, []);
    const checks = this.checksIn(fn);
    if (GUARD_NAMES.test(name)) checks.unshift(`body ${digest(fn)}`);
    this.held.set(fn, checks);
    if (checks.length > 0) {
      const other = this.names.get(name);
      if (other && other !== fn) throw new Error(`[route-inventory] two functions with checks are called ${name}: give one another name`);
      this.names.set(name, fn);
    }
    return checks;
  }

  /** The numbers behind the rate limits: every top-level *_RATE_LIMITS constant. */
  rateLimits(): string[] {
    return [...this.files.values()]
      .flatMap((file) => [...this.scopeOf(file)])
      .flatMap(([name, d]) => (name.endsWith("_RATE_LIMITS") && ts.isVariableDeclaration(d) && d.initializer ? [`${name} ${textOf(d.initializer)}`] : []))
      .sort();
  }

  /** Every followed function that holds a check, by name. */
  helpers(): Array<[string, string[]]> {
    return [...this.names].map(([name, fn]): [string, string[]] => [name, this.held.get(fn) ?? []]).sort(([a], [b]) => (a < b ? -1 : 1));
  }
}

const HEADER = `# The Studio API's routes, in registration order, with the middleware in front of each and the checks in each handler.
# Generated: \`pnpm studio:routes\` writes it, apps/studio-api/test/route-inventory.node.test.ts compares it. What it
# proves and what it does not: scripts/lib/studio-route-inventory.ts. Read a diff here as a change to who may call what.`;

/** The whole inventory as text. Throws when the source and the running app do not hold the same routes in the same order. */
export async function studioRouteInventory(app: InventoryApp, sources: ReadonlyMap<string, string>, factory = "createStudioApiApp"): Promise<string> {
  const source = new StudioSource(sources);
  const entry = source.file("index.ts").statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === factory);
  if (!entry) throw new Error(`[route-inventory] index.ts has no function ${factory}`);
  const read = source.registrationsOf(entry);
  const label = (method: string, path: string) => `${method} ${path === "/*" ? "*" : path}`;
  const running = app.routes.map((r) => label(r.method, r.path));
  const written = read.map((r) => label(r.kind === "use" || r.kind === "all" ? "ALL" : r.kind.toUpperCase(), r.path));
  for (let i = 0; i < Math.max(running.length, written.length); i++) {
    if (running[i] !== written[i]) {
      throw new Error(`[route-inventory] registration ${i + 1}: the running app has ${running[i] ?? "nothing"}, the source ${written[i] ?? "nothing"}`);
    }
  }

  // consecutive registrations of one method and path are one route with several handlers
  const groups: Array<{ first: number; count: number; use: boolean; name: string }> = [];
  read.forEach((r, i) => {
    const last = groups.at(-1);
    const use = r.kind === "use";
    if (last && !use && !last.use && last.name === written[i]) last.count += 1;
    else groups.push({ first: i, count: 1, use, name: written[i]! });
  });
  const middleware = groups.filter((g) => g.use);
  const idOf = new Map(middleware.map((g, i) => [g.first, `m${i + 1}`]));
  const lines = [HEADER, "", "## Middleware", ""];
  for (const g of middleware) {
    const { handler } = read[g.first]!;
    const shown = isFunctionNode(handler) ? `inline ${digest(handler)}` : textOf(handler);
    lines.push(`${idOf.get(g.first)} ${g.name.replace("ALL ", "")}: ${shown}`, ...source.checksIn(handler).map((c) => `    ${c}`));
  }

  lines.push(...source.errorHandlers, "", "## Rate limits", "", ...source.rateLimits(), "", "## Routes", "");
  for (const g of groups) {
    if (g.use) continue;
    const { method, path } = app.routes[g.first]!;
    const sent = method === "ALL" ? "POST" : method;
    const concrete = path.replace(/:[A-Za-z]+/g, "x-0").replace("*", "x-0");
    const [matched] = app.router.match(sent, concrete) as [Array<[[unknown, { method: string; path: string }], unknown]>];
    const before = matched.map(([[, r]]) => app.routes.indexOf(r)).filter((i) => i < g.first);
    const earlier = before.filter((i) => !idOf.has(i)).map((i) => running[i]!);
    lines.push(g.name, `    runs ${before.flatMap((i) => idOf.get(i) ?? []).join(" ")}`);
    if (earlier.length > 0) lines.push(`    after ${[...new Set(earlier)].join(", ")}`);
    if (sent !== "GET") {
      const res = await app.request(
        `https://studio.example${concrete}`,
        { method: sent, headers: { cookie: "better-auth.session_token=x", origin: "https://elsewhere.example" } },
        {},
      );
      const refused = res.status === 403 && (await res.text()).includes("CSRF_ORIGIN_MISMATCH");
      lines.push(`    csrf ${refused ? "refused" : "NOT CHECKED"}`);
    }
    const checks = read.slice(g.first, g.first + g.count).flatMap((r) => source.checksIn(r.handler));
    lines.push(...(checks.length > 0 ? checks : ["NO CHECK FOUND"]).map((c) => `    ${c}`));
  }

  lines.push("", "## Functions of studio-api these reach that hold a check", "");
  for (const [name, checks] of source.helpers()) lines.push(name, ...checks.map((c) => `    ${c}`));
  return `${lines.join("\n")}\n`;
}
