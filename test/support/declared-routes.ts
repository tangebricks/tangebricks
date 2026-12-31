// Story 15.12: a brick's `httpRoutes` compared with the brick as it runs. A test sends real requests to the real routes and
// hands every success to `check`, which reads it strictly: a status, a field or a type the manifest does not say fails, and
// so does a body it does not allow. `finish` then fails for what no request showed: a status, a field that is said to be
// optional or null and never was, or never had a value. What a suite cannot show is named with its reason.
import { expect } from "vitest";
import type { Hono } from "hono";

type Schema = Record<string, unknown>;
interface Route {
  method: string;
  path: string;
  exempt?: string;
  body?: { required: boolean; schema: Schema };
  answers?: Record<string, { schema?: Schema }>;
}
interface Manifest {
  id: string;
  httpRoutes?: unknown;
}

export interface Notes {
  /** Fields that are answered and deliberately not declared, by route, each with the reason. */
  undeclared?: Record<string, Record<string, string>>;
  /** What no request here can show, each with the reason: the texts `finish` prints. */
  unseen?: Record<string, string>;
}

const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const typeOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
/** What may stand in a schema: anything else would go unchecked, so it fails. */
const KNOWN = new Set(
  "type properties required additionalProperties propertyNames items enum const oneOf description format default pattern minLength maxLength minimum maximum exclusiveMinimum minItems maxItems".split(
    " ",
  ),
);

export function declaredRoutes(manifest: Manifest, notes: Notes = {}) {
  const routes = (manifest.httpRoutes ?? []) as Route[];
  const wanted = new Set<string>();
  const seen = new Set<string>();
  const undeclaredSeen = new Set<string>();

  /** Every place of a schema that has to be shown: a value of each type, and the absence of an optional field. */
  const collect = (at: string, schema: Schema) => {
    for (const key of Object.keys(schema)) if (!KNOWN.has(key)) throw new Error(`${at}: this check does not know the keyword ${key}`);
    if (Array.isArray(schema.oneOf))
      return schema.oneOf.forEach((one: Schema, i) => {
        wanted.add(`${at}: form ${i + 1}`);
        collect(at, one);
      });
    // `{}`: any value, so there is no one type to show.
    if (Object.keys(schema).length === 0) return;
    if ("const" in schema) return void wanted.add(`${at}: ${JSON.stringify(schema.const)}`);
    const types = [schema.type].flat().map(String);
    for (const type of types) wanted.add(`${at}: ${type}`);
    for (const [name, value] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) {
      collect(`${at}.${name}`, value);
      if (!((schema.required ?? []) as string[]).includes(name)) wanted.add(`${at}.${name}: left out`);
    }
    if (isObject(schema.items)) collect(`${at}[]`, schema.items);
  };

  const errorsOf = (at: string, schema: Schema, value: unknown, extra: Record<string, string> = {}): string[] => {
    if (Array.isArray(schema.oneOf)) {
      // A form that does not fit has shown nothing, so what it marked as seen is taken back.
      const tries: string[][] = [];
      for (const [i, one] of (schema.oneOf as Schema[]).entries()) {
        const before = new Set(seen);
        const errors = errorsOf(at, one, value, extra);
        if (errors.length === 0) {
          seen.add(`${at}: form ${i + 1}`);
          return [];
        }
        for (const mark of seen) if (!before.has(mark)) seen.delete(mark);
        tries.push(errors);
      }
      return tries.flat();
    }
    if (Object.keys(schema).length === 0) return [];
    if ("const" in schema) {
      if (value !== schema.const) return [`${at} is ${JSON.stringify(value)}, declared as ${JSON.stringify(schema.const)}`];
      seen.add(`${at}: ${JSON.stringify(schema.const)}`);
      return [];
    }
    const types = [schema.type].flat().map(String);
    const type = types.includes("number") && typeOf(value) === "integer" ? "number" : typeOf(value);
    if (!types.includes(type)) return [`${at} is ${type}, declared as ${types.join(" or ")}`];
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return [`${at} is ${JSON.stringify(value)}, which is not one of ${schema.enum.join(", ")}`];
    seen.add(`${at}: ${type}`);
    if (Array.isArray(value)) return isObject(schema.items) ? value.flatMap((one) => errorsOf(`${at}[]`, schema.items as Schema, one, extra)) : [];
    if (!isObject(value)) return [];
    const errors: string[] = [];
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) if (!Object.hasOwn(value, name)) errors.push(`${at}.${name} is missing, declared as always there`);
    for (const name of Object.keys(properties)) if (!Object.hasOwn(value, name)) seen.add(`${at}.${name}: left out`);
    for (const [name, one] of Object.entries(value)) {
      const rest = schema.additionalProperties;
      if (Object.hasOwn(properties, name)) errors.push(...errorsOf(`${at}.${name}`, properties[name]!, one, extra));
      else if (Object.hasOwn(extra, name)) undeclaredSeen.add(name);
      else if (isObject(rest)) errors.push(...errorsOf(`${at}.*`, rest, one, extra));
      else if (rest !== true) errors.push(`${at}.${name} is answered and not declared`);
    }
    return errors;
  };

  const keyOf = (route: Route) => `${route.method} ${route.path}`;
  /** Webhooks and a library's own handler are not for a client, so nothing is declared about their answers. */
  const forClients = routes.filter((route) => route.exempt !== "webhook" && route.method !== "ALL");
  for (const route of forClients) {
    for (const [status, { schema }] of Object.entries(route.answers ?? {})) {
      wanted.add(`${keyOf(route)} ${status}`);
      if (schema) collect(`${keyOf(route)} ${status} answer`, schema);
    }
    if (route.body) collect(`${keyOf(route)} body`, route.body.schema);
    if (route.body && !route.body.required) wanted.add(`${keyOf(route)} body: left out`);
  }

  const checker = {
    /** The routes the brick's router has are the declared ones, and each one for clients says what it answers. */
    sameAs(app: Hono<any>) {
      const real = app.routes.filter((r) => r.method !== "ALL" || routes.some((d) => keyOf(d) === `ALL ${r.path}`));
      expect([...new Set(real.map((r) => `${r.method} ${r.path}`))].sort()).toEqual(routes.map(keyOf).sort());
      expect(forClients.filter((route) => route.answers === undefined).map(keyOf)).toEqual([]);
    },

    /** One real success: `body` is what was sent. Returns the answer's JSON. */
    async check(name: string, response: Response, body?: unknown): Promise<any> {
      const route = forClients.find((one) => keyOf(one) === name);
      if (!route) throw new Error(`${name} is not declared for clients`);
      const text = await response.text();
      const declared = route.answers?.[response.status];
      expect(declared, `${name} answered ${response.status}, which is not declared: ${text}`).toBeDefined();
      seen.add(`${name} ${response.status}`);
      const errors: string[] = [];
      if (body === undefined) {
        if (route.body?.required) errors.push(`${name} worked without a body, declared as required`);
        seen.add(`${name} body: left out`);
      } else if (!route.body) errors.push(`${name} was sent a body, and declares none`);
      else errors.push(...errorsOf(`${name} body`, route.body.schema, body));
      if (!declared!.schema) expect(text).toBe("");
      const json: unknown = text === "" ? undefined : JSON.parse(text);
      if (declared!.schema) errors.push(...errorsOf(`${name} ${response.status} answer`, declared!.schema, json, notes.undeclared?.[name]));
      expect(errors).toEqual([]);
      return json;
    },

    /** After every request: nothing declared was left unshown, and no note is out of date. */
    finish() {
      const missing = [...wanted].filter((one) => !seen.has(one));
      expect(missing.sort()).toEqual(Object.keys(notes.unseen ?? {}).sort());
      const names = Object.values(notes.undeclared ?? {}).flatMap((fields) => Object.keys(fields));
      expect([...undeclaredSeen].sort()).toEqual([...new Set(names)].sort());
    },

    /** Sends one request to a declared route of `app`, mounted at `prefix`, and checks its answer as `check` does. */
    sender(app: Hono<any>, env: object, prefix = "") {
      return async (name: string, headers: Record<string, string>, request: { values?: Record<string, string>; query?: string; body?: unknown } = {}) => {
        const [method, path] = name.split(" ") as [string, string];
        const url = `http://localhost${prefix}${path.replace(/:(\w+)/g, (_, key: string) => encodeURIComponent(request.values![key]!))}${request.query ?? ""}`;
        const body = request.body === undefined ? {} : { body: JSON.stringify(request.body) };
        return checker.check(name, await app.request(url, { method, headers: { "content-type": "application/json", ...headers }, ...body }, env), request.body);
      };
    },
  };
  return checker;
}
