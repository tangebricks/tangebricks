import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { declaredRoutes, type Notes } from "./support/declared-routes.ts";

// Story 15.12: the check that every `test/declared-routes.<brick>.test.ts` relies on fails when the declaration is wrong. One small
// app, and one declaration that is right; each case makes it wrong in one way.
const app = new Hono();
app.get("/items", (c) =>
  c.json({
    items: [
      { id: "a", note: "x" },
      { id: "b", note: null, tag: "t" },
    ],
  }),
);
app.post("/items", async (c) => {
  const body = await c.req.json<{ id: string }>();
  return c.json({ id: body.id }, c.req.query("again") ? 200 : 201);
});
app.delete("/items/:id", (c) => c.body(null, 204));

const text = { type: "string" };
const object = (properties: object, required = Object.keys(properties)) => ({ type: "object", properties, required });
const item = object({ id: text, note: { type: ["string", "null"] }, tag: text }, ["id", "note"]);
type Declared = { method: string; path: string; body?: unknown; answers?: Record<string, { schema?: unknown }> };
const list = (schema: object = item): Declared => ({
  method: "GET",
  path: "/items",
  answers: { "200": { schema: object({ items: { type: "array", items: schema } }) } },
});
const add = (more: Partial<Declared> = {}): Declared => ({
  method: "POST",
  path: "/items",
  body: { required: true, schema: object({ id: text }) },
  answers: { "200": { schema: object({ id: text }) }, "201": { schema: object({ id: text }) } },
  ...more,
});
const remove: Declared = { method: "DELETE", path: "/items/:id", answers: { "204": {} } };

/** All a brick's test does: compare the routes, send every request, and see that nothing was left unshown. */
async function run(httpRoutes: Declared[], notes?: Notes, body: unknown = { id: "c" }): Promise<void> {
  const declared = declaredRoutes({ id: "sample", httpRoutes }, notes);
  declared.sameAs(app);
  const send = declared.sender(app, {});
  await send("GET /items", {});
  await send("POST /items", {}, { body });
  await send("POST /items", {}, { body, query: "?again=1" });
  await send("DELETE /items/:id", {}, { values: { id: "a" } });
  declared.finish();
}

describe("a declaration is compared with the running brick", () => {
  it("passes when it says what is true", async () => {
    await expect(run([list(), add(), remove])).resolves.toBeUndefined();
  });

  const without = (name: string) => object(Object.fromEntries(Object.entries(item.properties).filter(([key]) => key !== name)), []);
  it.each<[string, Declared[], RegExp]>([
    ["a field that is answered and not declared", [list(without("tag")), add(), remove], /tag is answered and not declared/],
    [
      "a field that is declared and not answered",
      [list(object({ ...item.properties, owner: text }, ["id", "note", "owner"])), add(), remove],
      /owner is missing/,
    ],
    ["a field that is sometimes absent, declared as always there", [list(object(item.properties)), add(), remove], /tag is missing, declared as always there/],
    ["a wrong type", [list(object({ ...item.properties, id: { type: "integer" } }, ["id", "note"])), add(), remove], /id is string, declared as integer/],
    ["a null that is not declared", [list(object({ ...item.properties, note: text }, ["id", "note"])), add(), remove], /note is null, declared as string/],
    [
      "a value outside the declared ones",
      [list(object({ ...item.properties, id: { type: "string", enum: ["a"] } }, ["id", "note"])), add(), remove],
      /not one of a/,
    ],
    [
      "a null that never happens",
      [list(object({ ...item.properties, id: { type: ["string", "null"] } }, ["id", "note"])), add(), remove],
      /items\[\]\.id: null/,
    ],
    ["an optional field that is always there", [list(object(item.properties, ["note"])), add(), remove], /items\[\]\.id: left out/],
    ["a status that is not declared", [list(), add({ answers: { "201": { schema: object({ id: text }) } } }), remove], /answered 200, which is not declared/],
    ["a status that never happens", [list(), add(), { ...remove, answers: { "204": {}, "202": {} } }], /DELETE \/items\/:id 202/],
    ["a body where none is declared", [list(), add({ body: undefined }), remove], /was sent a body, and declares none/],
    ["a body with another type", [list(), add({ body: { required: true, schema: object({ id: { type: "integer" } }) } }), remove], /body\.id is string/],
    ["a route without its answers", [list(), add(), { method: "DELETE", path: "/items/:id" }], /DELETE \/items\/:id/],
    ["a route that is not declared", [list(), add()], /DELETE \/items\/:id/],
    ["a declared route that does not exist", [list(), add(), remove, { ...remove, path: "/items" }], /DELETE \/items/],
    ["a second form that never happens", [list({ oneOf: [item, object({ id: text })] }), add(), remove], /items\[\]: form 2/],
    [
      "forms that none of the answers has",
      [list({ oneOf: [object({ id: text }), object({ note: text })] }), add(), remove],
      /note is answered and not declared/,
    ],
    ["a keyword the check cannot read", [list({ ...item, minProperties: 1 }), add(), remove], /does not know the keyword minProperties/],
  ])("fails for %s", async (_what, routes, reason) => {
    const failure: unknown = await run(routes).then(
      () => undefined,
      (error: unknown) => error,
    );
    const { message = "", actual, expected } = (failure ?? {}) as { message?: string; actual?: unknown; expected?: unknown };
    expect(`${message} ${JSON.stringify([actual, expected])}`).toMatch(reason);
  });

  it("fails for a note that is out of date", async () => {
    await expect(run([list(), add(), remove], { unseen: { "GET /items 404": "never" } })).rejects.toThrow();
    await expect(run([list(), add(), remove], { undeclared: { "GET /items": { secret: "raw column" } } })).rejects.toThrow();
  });
});
