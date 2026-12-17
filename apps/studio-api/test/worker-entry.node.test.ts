// The Studio API's Worker entry. workerd refuses an entry module that exports anything but handlers and Durable Object
// classes, so wrangler's `main` is src/worker.ts (not index.ts, which keeps its named exports for Node importers), and
// that file exports exactly the default app plus the classes wrangler.jsonc binds.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const studioApi = resolve(import.meta.dirname, "..");
const wrangler = JSON.parse(readFileSync(join(studioApi, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
  main: string;
  durable_objects: { bindings: Array<{ class_name: string }> };
};

describe("studio-api Worker entry", () => {
  test("wrangler's main is src/worker.ts", () => {
    expect(wrangler.main).toBe("src/worker.ts");
  });

  test("the entry exports only default and the Durable Object classes wrangler binds", async () => {
    const entry = (await import("../src/worker.ts")) as Record<string, unknown>;
    const classNames = wrangler.durable_objects.bindings.map((b) => b.class_name);
    const allowed = new Set(["default", ...classNames]);
    const extra = Object.keys(entry).filter((name) => !allowed.has(name));
    expect(extra, `src/worker.ts must not export ${extra.join(", ")}: workerd rejects non-handler exports`).toEqual([]);
    expect(Object.keys(entry).sort()).toEqual(["default", ...classNames].sort());
    for (const name of classNames) expect(typeof entry[name]).toBe("function");
    expect(typeof (entry.default as { fetch?: unknown }).fetch).toBe("function");
  });
});
