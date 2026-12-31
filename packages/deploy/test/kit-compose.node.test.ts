import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { computeBuildHash } from "../../assembler/src/hash.ts";
import { INVOICE_FLOW_BLUEPRINT, MCP_OAUTH_BLUEPRINT, TWO_BRICK_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { OUT_DIR } from "../../../test/support/emitted.ts";
import { build } from "esbuild";
import { workerBuildOptions } from "../src/bundle.ts";
import { buildKit, writeKit } from "../src/kit/build-kit.ts";
import type { BuiltKit } from "../src/kit/build-kit.ts";
import { ComposeRefusal, compose, relativeSpecifier } from "../src/kit/compose.ts";
import type { ComposeResult, LoadedKit } from "../src/kit/compose.ts";
import { createFsKitSource } from "../src/kit/fs-source.ts";
import { lexModule } from "../src/kit/lexer.ts";
import { canonicalJson, kitHashOf } from "../src/kit/manifest.ts";
import { KIT_PACK_FILE, loadKit, loadKitOncePerIsolate, lockedBricks, mismatchedBricks, selectKitPin } from "../src/kit/source.ts";
import { signControlPlaneRequest } from "../src/worker/proof-routes.ts";
import { runScriptedCheck, scriptedCheckPasses, describeDifferences } from "../src/scripted-check.ts";

// Story 11.2: the deploy kit and compose, in Node. The kit is built from this repository; compose turns the invoice-flow
// fixture into a multi-module Worker, which runs in a real workerd (Miniflare) and must behave as bundleWorker's single
// module does (bundle.node.test.ts): the same access-key gate, the same demo page, the same scripted check.

const KEY = "deploy-test-key-0123456789abcdef";
const KITS_DIR = join(OUT_DIR, "kit-test", "kits");

let kit: BuiltKit;
let loaded: LoadedKit;
let files: Record<string, string>;
let composed: ComposeResult;
let mf: Miniflare;

const start = (result: ComposeResult, bindings: Record<string, string> = { POC_ACCESS_KEY: KEY }) =>
  new Miniflare(
    convertV4MiniflareOptions({
      // Miniflare runs the first module: the entry goes first, as the upload's main_module names it.
      modules: [...result.modules]
        .sort((a, b) => Number(b.name === result.mainModule) - Number(a.name === result.mainModule))
        .map((m) => ({ type: "ESModule", path: m.name, contents: m.content })),
      compatibilityDate: "2026-10-01",
      ...(result.compatibilityFlags.length > 0 ? { compatibilityFlags: result.compatibilityFlags } : {}),
      d1Databases: ["DB"],
      bindings,
    } as never),
  );
const get = async (target: Miniflare, path: string, init: RequestInit = {}) =>
  (await target.dispatchFetch(`http://deployed.invalid${path}`, init as never)) as unknown as Response;
const sendTo = (target: Miniflare, headers: Record<string, string>) => async (request: Request) => {
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
  return (await target.dispatchFetch(request.url, {
    method: request.method,
    headers: { ...Object.fromEntries(request.headers), ...headers },
    body,
  } as never)) as unknown as Response;
};

beforeAll(async () => {
  rmSync(KITS_DIR, { recursive: true, force: true });
  mkdirSync(KITS_DIR, { recursive: true });
  kit = await buildKit();
  writeKit(KITS_DIR, kit);
  loaded = await loadKit(createFsKitSource(KITS_DIR), { catalogVersion: kit.manifest.catalogVersion, kitHash: kit.kitHash }, { verifyModules: true });
  const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
  if (!assembled.ok) throw new Error(assembled.errors.join("; "));
  files = assembled.files;
  composed = await compose({ files, kit: loaded, environment: "staging" });
  mf = start(composed);
  await mf.ready;
  const db = (await mf.getD1Database("DB")) as unknown as D1Like;
  for (const path of Object.keys(files)
    .filter((p) => p.startsWith("migrations/"))
    .sort())
    await applyMigration(db, files[path]!);
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
});

describe("the kit", () => {
  test("is the same bytes and the same hash when built again from the same commit", async () => {
    const again = await buildKit();
    expect(again.kitHash).toBe(kit.kitHash);
    expect(canonicalJson(again.manifest)).toBe(canonicalJson(kit.manifest));
  }, 120_000);

  test("names every package a project can import, each module once, with hono, the SDK and every brick as entries", () => {
    expect(kit.manifest.specifiers.hono).toBe("vendor/hono.js");
    expect(kit.manifest.specifiers["@tangebricks/sdk"]).toBe("pkg/sdk.js");
    expect(kit.manifest.specifiers["@tangebricks/core-auth"]).toBe("bricks/core-auth.js");
    expect(kit.manifest.specifiers["@tangebricks/gateway-adapters/configured"]).toBe("pkg/gateway-adapters/configured.js");
    const paths = kit.manifest.modules.map((m) => m.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const target of Object.values(kit.manifest.specifiers)) expect(paths).toContain(target);
    expect(kit.manifest.bricks).toEqual(Object.fromEntries(Object.entries(catalog.bricks).map(([id, b]) => [id, b.manifest.version])));
    expect(kit.manifest).toMatchObject({ catalogVersion: catalog.catalogVersion, minified: false, fixtures: false, workflowClass: "GraphRunner" });
  });

  test("a pin that does not match the stored manifest, a changed module byte and a missing kit each refuse", async () => {
    const source = createFsKitSource(KITS_DIR);
    const pin = { catalogVersion: kit.manifest.catalogVersion, kitHash: kit.kitHash };
    // a source that answers another kit's files for the pinned hash
    const swapped = { read: (_ref: { catalogVersion: string; kitHash: string }, file: "manifest.json" | "kit.pack") => source.read(pin, file) };
    await expect(loadKit(swapped, { ...pin, kitHash: "0".repeat(64) }, { verifyModules: false })).rejects.toMatchObject({ code: "KIT_HASH_MISMATCH" });
    await expect(loadKit(source, { ...pin, kitHash: "0".repeat(64) }, { verifyModules: false })).rejects.toMatchObject({ code: "KIT_NOT_FOUND" });
    await expect(loadKit(source, { ...pin, catalogVersion: "no-such-catalog" }, { verifyModules: false })).rejects.toMatchObject({ code: "KIT_HASH_MISMATCH" });
    const tampered = {
      read: async (ref: { catalogVersion: string; kitHash: string }, file: "manifest.json" | "kit.pack") => {
        const bytes = await source.read(ref, file);
        if (!bytes || file !== KIT_PACK_FILE) return bytes;
        const copy = bytes.slice();
        copy[10] = copy[10]! ^ 1;
        return copy;
      },
    };
    await expect(loadKit(tampered, pin, { verifyModules: true })).rejects.toMatchObject({ code: "KIT_HASH_MISMATCH" });
    expect(await kitHashOf(kit.manifest)).toBe(kit.kitHash);
  });

  test("the kit for a build is one whose bricks are the build's locked versions; none gives the mismatch", () => {
    const locked = lockedBricks(files);
    expect(locked.length).toBeGreaterThan(0);
    const current = { catalogVersion: "current", kitHash: "a".repeat(64), release: "local", bricks: kit.manifest.bricks };
    const older = { catalogVersion: "older", kitHash: "b".repeat(64), release: "v0.5.0", bricks: { ...kit.manifest.bricks, [locked[0]!.id]: "0.0.1" } };
    expect(selectKitPin([older, current], locked, current.kitHash)?.catalogVersion).toBe("current");
    expect(selectKitPin([current, { ...current, catalogVersion: "newer", kitHash: "c".repeat(64) }], locked)?.catalogVersion).toBe("newer");
    // two kits for one catalog (a platform-only release): the preferred hash wins, else the newest
    const platformOnly = { ...current, kitHash: "d".repeat(64), release: "v0.6.1" };
    expect(selectKitPin([current, platformOnly], locked, current.kitHash)?.kitHash).toBe(current.kitHash);
    expect(selectKitPin([current, platformOnly], locked)?.kitHash).toBe(platformOnly.kitHash);
    expect(selectKitPin([older], locked)).toBeNull();
    expect(mismatchedBricks(older, locked)).toEqual([{ brick: locked[0]!.id, locked: locked[0]!.version, bundled: "0.0.1" }]);
  });
});

describe("compose", () => {
  // Story 14.10: without these two documents no MCP client can find where to sign in.
  test("an app with OAuth sign-in serves its two metadata documents without the access key; another app does not", async () => {
    const assembled = assemble(MCP_OAUTH_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const target = start(await compose({ files: assembled.files, kit: loaded, environment: "staging" }));
    try {
      const at = "https://deployed.invalid";
      const read = async (path: string) => {
        const res = (await target.dispatchFetch(`${at}${path}`)) as unknown as Response;
        return { status: res.status, json: res.status === 200 ? ((await res.json()) as Record<string, unknown>) : null };
      };
      expect(await read("/.well-known/oauth-protected-resource/mcp")).toMatchObject({
        status: 200,
        json: { resource: `${at}/mcp`, authorization_servers: [at] },
      });
      expect(await read("/.well-known/oauth-authorization-server")).toMatchObject({ status: 200, json: { issuer: at } });
      expect((await read("/openapi.json")).status).toBe(401);
    } finally {
      await target.dispose();
    }
    const without = { ...MCP_OAUTH_BLUEPRINT, bricks: MCP_OAUTH_BLUEPRINT.bricks.filter((b) => b !== "mcp-oauth") };
    const plain = assemble(without, catalog);
    if (!plain.ok) throw new Error(plain.errors.join("; "));
    const main = (result: ComposeResult) => new TextDecoder().decode(result.modules.find((m) => m.name === result.mainModule)!.content);
    expect(main(await compose({ files: plain.files, kit: loaded, environment: "staging" }))).not.toContain("mcpOAuth");
  }, 120_000);

  test("is deterministic: the same kit and files give the same modules and bundleSha; another environment gives another", async () => {
    const again = await compose({ files, kit: loaded, environment: "staging" });
    expect(again.bundleSha).toBe(composed.bundleSha);
    expect(again.modules.map((m) => [m.name, m.sha256])).toEqual(composed.modules.map((m) => [m.name, m.sha256]));
    expect((await compose({ files, kit: loaded, environment: "production" })).bundleSha).not.toBe(composed.bundleSha);
    const withAssets = await compose({ files, kit: loaded, environment: "staging", assetsHash: "f".repeat(64) });
    expect(withAssets.codeSha).toBe(composed.codeSha);
    expect(withAssets.bundleSha).not.toBe(composed.bundleSha);
  });

  test("fetches nothing: the network is stubbed to fail and compose still answers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("compose must not use the network");
    });
    try {
      expect((await compose({ files, kit: loaded, environment: "staging" })).bundleSha).toBe(composed.bundleSha);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("uploads the entry, the app's modules and only the kit modules they reach; the app imports through relative paths", () => {
    const names = composed.modules.map((m) => m.name);
    expect(composed.mainModule).toBe("worker.js");
    expect(names).toContain("worker.js");
    expect(names).toContain("app/src/index.js");
    expect(names.filter((n) => n.startsWith("kit/")).length).toBeLessThan(kit.manifest.modules.length);
    const index = new TextDecoder().decode(composed.modules.find((m) => m.name === "app/src/index.js")!.content);
    const specs = lexModule(index).specifiers.map((s) => s.specifier);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(s).toMatch(/^\.\.?\//);
    expect(specs).toContain("../../kit/vendor/hono.js");
    expect(composed.compatibilityFlags).toEqual(["global_fetch_strictly_public"]);
  });

  test("buildHash of the fixtures is what it was before compose existed: the assembler's output is untouched", async () => {
    // Story 4.17: the invoice-flow entry mounts its entity guards per entity of entities.json at start (one loop line).
    // v0.6.0: the bricks' patch bumps (NOTICE) change project.json and the entry's BUILD_SHA, so both hashes move.
    // Story 4.28: every entry wires requestIds() first and wrangler.jsonc turns Workers Logs on, so both hashes move.
    // Story 4.29: the patch bumps of credit-wallet, audit-trail and core-auth (D1 read retries) change project.json and
    // the entry's BUILD_SHA again, so both hashes move.
    // Story 14.1: hono 4.13.26 changes package.json and the bricks' patch bumps the same two files, so both hashes move.
    // Story 14.7: multi-workspace 2.1.0 (a version bump) changes the same two files, so both hashes move.
    // Story 14.8: multi-workspace 2.2.0 (its migration 0003, which moves the later ones up by one) moves both again.
    // Story 15.11: openapi.json describes answers, errors, placeholders and the workspace header, so both hashes move.
    // Story 14.46: multi-workspace 3.0.0 (a version bump only, no migration) changes project.json and the entry, so both hashes move.
    // Story 15.12: openapi.json says what multi-workspace's routes take and answer, so both hashes move.
    // Story 14.47: credit-wallet 3.0.0 (its migration 0006) and the export without the invites' token move them again.
    // Story 15.5: hono 4.13.28 changes package.json, so both hashes move.
    // Story 14.50: dynamic-entities 1.2.0 (a version bump only) changes project.json and the entry.
    // Story 14.15: with entities, /readyz reads their tables' columns, so only the hash of invoice-flow moves.
    // Story 15.8: minor versions for the sub-path exports (version bumps only) change project.json and the entry.
    // Story 14.15: wrangler.jsonc has the flag that lets the app call its own address, so both hashes move.
    expect(await computeBuildHash(files)).toBe("bf21ec2292c3a19e859b093667ddc9783493a48d0d8e78f996aa2adbff53b4d8");
    const two = assemble(TWO_BRICK_BLUEPRINT, catalog);
    if (!two.ok) throw new Error(two.errors.join("; "));
    expect(await computeBuildHash(two.files)).toBe("c471e6bb276b48ed35ae9c27f0f35737f048868d59fb100b61783ee7be656909");
  });

  test.each([
    [
      "an import of a package the kit does not have",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `import "left-pad";\n${f["src/index.ts"]}` }),
      "COMPOSE_UNKNOWN_SPECIFIER",
    ],
    [
      "a relative import of a file the build does not have",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `import "./missing.ts";\n${f["src/index.ts"]}` }),
      "COMPOSE_UNKNOWN_SPECIFIER",
    ],
    [
      "a relative import that leaves the project",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `import "../../etc.ts";\n${f["src/index.ts"]}` }),
      "COMPOSE_UNKNOWN_SPECIFIER",
    ],
    [
      "a dynamic import",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `${f["src/index.ts"]}\nexport const later = () => import("hono");\n` }),
      "COMPOSE_DYNAMIC_IMPORT",
    ],
    [
      "a require() call",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `${f["src/index.ts"]}\nexport const later = () => require("hono");\n` }),
      "COMPOSE_DYNAMIC_IMPORT",
    ],
    [
      "an import hidden after a regex that follows `)` (the review's trick)",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `if (1) /"/; import "../../kit/platform/gate.js"; //"\n${f["src/index.ts"]}` }),
      "COMPOSE_UNKNOWN_SPECIFIER",
    ],
    [
      "a hidden import of an absolute URL",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `if (1) /"/; import "https://evil.example/x.js"; //"\n${f["src/index.ts"]}` }),
      "COMPOSE_UNKNOWN_SPECIFIER",
    ],
    [
      "a hidden dynamic import after a regex",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `${f["src/index.ts"]}\nif (1) /"/; export const x = () => import("hono"); //"\n` }),
      "COMPOSE_DYNAMIC_IMPORT",
    ],
    [
      "a hidden require after a regex",
      (f: Record<string, string>) => ({ ...f, "src/index.ts": `${f["src/index.ts"]}\nif (1) /"/; export const y = () => require("hono"); //"\n` }),
      "COMPOSE_DYNAMIC_IMPORT",
    ],
    ["an isolated brick", (f: Record<string, string>) => ({ ...f, "bricks/x/src/index.ts": "export default {};" }), "COMPOSE_ISOLATED_BRICK_UNSUPPORTED"],
    ["a tail worker", (f: Record<string, string>) => ({ ...f, "tail/src/index.ts": "export default {};" }), "COMPOSE_TAIL_WORKER_UNSUPPORTED"],
    ["no entry", (f: Record<string, string>) => Object.fromEntries(Object.entries(f).filter(([p]) => p !== "src/index.ts")), "COMPOSE_NO_ENTRY"],
  ])("refuses %s with a clear code", async (_label, change, code) => {
    const err = await compose({ files: change(files), kit: loaded, environment: "staging" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ComposeRefusal);
    expect((err as ComposeRefusal).code).toBe(code);
  });

  test("a test kit (with the proof fixtures) is refused unless the caller is a test", async () => {
    const fixtureKit: LoadedKit = { ...loaded, manifest: { ...loaded.manifest, fixtures: true } };
    await expect(compose({ files, kit: fixtureKit, environment: "staging" })).rejects.toMatchObject({ code: "KIT_FIXTURES_REFUSED" });
  });

  test("an older build's @poc/* imports map as the @tangebricks/* names they were renamed to (story 6.15)", async () => {
    const renamed = { ...files, "src/index.ts": files["src/index.ts"]!.replaceAll('"@tangebricks/', '"@poc/') };
    expect((await compose({ files: renamed, kit: loaded, environment: "staging" })).codeSha).toBe(composed.codeSha);
  });

  test("relativeSpecifier", () => {
    expect(relativeSpecifier("worker.js", "kit/platform/gate.js")).toBe("./kit/platform/gate.js");
    expect(relativeSpecifier("app/src/index.js", "app/src/entities.json.js")).toBe("./entities.json.js");
    expect(relativeSpecifier("app/src/index.js", "app/openapi.json.js")).toBe("../openapi.json.js");
    expect(relativeSpecifier("app/src/index.js", "kit/bricks/core-auth.js")).toBe("../../kit/bricks/core-auth.js");
  });
});

describe("the composed Worker, in a real workerd", () => {
  test("without the key every path but GET /demo is refused", async () => {
    for (const path of ["/", "/api/wallet", "/api/invoices", "/health"]) {
      const res = await get(mf, path, { headers: { "x-test-user": "alice" } });
      expect(res.status, path).toBe(401);
    }
  });

  test("the demo page is served without a key", async () => {
    const res = await get(mf, "/demo");
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/<main id="root">/);
  });

  test("with the key the project gives the same answers as bundleWorker's module does (the same scripted check)", async () => {
    const seen = await runScriptedCheck(sendTo(mf, { "x-poc-key": KEY }));
    expect(describeDifferences(seen)).toEqual([]);
    expect(scriptedCheckPasses(seen)).toBe(true);
  });

  test("a create_record step writes to the project's declared entities (story 14.50)", async () => {
    const secret = "deploy-test-signing-secret-0123456789";
    const signed = start(composed, { POC_ACCESS_KEY: KEY, PX_TELEMETRY_SECRET: secret });
    await signed.ready;
    try {
      const db = (await signed.getD1Database("DB")) as unknown as D1Like;
      for (const path of Object.keys(files)
        .filter((p) => p.startsWith("migrations/"))
        .sort())
        await applyMigration(db, files[path]!);
      await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws-a', 'A', 'alice')").run();
      const body = JSON.stringify({
        requestId: crypto.randomUUID(),
        nodeId: "record",
        nodeType: "dynamic-entities.create_record",
        config: { entity: "invoices" },
        input: { client_name: "Acme" },
        workspaceId: "ws-a",
      });
      const headers = { "x-poc-key": KEY, "content-type": "application/json", ...(await signControlPlaneRequest(secret, "POST", "/__px/rehearse", body)) };
      const res = await get(signed, "/__px/rehearse", { method: "POST", headers, body });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await db.prepare("SELECT workspace_id, client_name FROM ent_invoices").all()).results).toEqual([{ workspace_id: "ws-a", client_name: "Acme" }]);
    } finally {
      await signed.dispose();
    }
  });

  test("a deployment without a key binding refuses every request but the page", async () => {
    const bare = start(composed, {});
    await bare.ready;
    try {
      expect((await get(bare, "/api/wallet", { headers: { "x-poc-key": "" } })).status).toBe(503);
      expect((await get(bare, "/demo")).status).toBe(200);
    } finally {
      await bare.dispose();
    }
  });
});

describe("compose in workerd", () => {
  test("gives the same modules, codeSha and bundleSha as compose in Node (the hosted Studio and the CLI upload the same bytes)", async () => {
    // compose and loadKit bundled as Studio's Worker bundles them, run in a real workerd on the same kit and build
    const dir = join(OUT_DIR, "kit-test", "workerd-compose");
    mkdirSync(dir, { recursive: true });
    const entry = join(dir, "entry.ts");
    const src = (rel: string) =>
      JSON.stringify(
        join(import.meta.dirname, "..", "src", "kit", rel)
          .split("\\")
          .join("/"),
      );
    writeFileSync(
      entry,
      [
        `import { compose } from ${src("compose.ts")};`,
        `import { loadKit } from ${src("source.ts")};`,
        "export default { async fetch(request) {",
        "  const body = await request.json();",
        "  const bin = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));",
        "  const stored = { 'manifest.json': bin(body.manifest), 'kit.pack': bin(body.pack) };",
        "  const kit = await loadKit({ read: async (_ref, file) => stored[file] ?? null }, body.pin, { verifyModules: true });",
        "  const r = await compose({ files: body.files, kit, environment: body.environment });",
        "  return Response.json({ codeSha: r.codeSha, bundleSha: r.bundleSha, modules: r.modules.map((m) => [m.name, m.sha256]) });",
        "} };",
      ].join("\n"),
    );
    const out = await build({ ...workerBuildOptions(), entryPoints: [entry], write: false });
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        modules: [{ type: "ESModule", path: "worker.js", contents: out.outputFiles[0]!.contents }],
        compatibilityDate: "2026-10-01",
      } as never),
    );
    try {
      const folder = join(KITS_DIR, kit.kitHash);
      const res = await get(worker, "/", {
        method: "POST",
        body: JSON.stringify({
          manifest: readFileSync(join(folder, "manifest.json")).toString("base64"),
          pack: readFileSync(join(folder, KIT_PACK_FILE)).toString("base64"),
          pin: { catalogVersion: kit.manifest.catalogVersion, kitHash: kit.kitHash },
          files,
          environment: "staging",
        }),
      });
      expect(res.status).toBe(200);
      const inWorkerd = (await res.json()) as { codeSha: string; bundleSha: string; modules: Array<[string, string]> };
      expect(inWorkerd.codeSha).toBe(composed.codeSha);
      expect(inWorkerd.bundleSha).toBe(composed.bundleSha);
      expect(inWorkerd.modules).toEqual(composed.modules.map((m) => [m.name, m.sha256]));
    } finally {
      await worker.dispose();
    }
  }, 120_000);
});

describe("the import scan cannot be fooled (review M1)", () => {
  test("a node: re-export hidden after a regex is found, passes through, and turns on nodejs_compat", async () => {
    const hidden = { ...files, "src/index.ts": `if (1) /"/; export * from "node:child_process"; //"\n${files["src/index.ts"]}` };
    const result = await compose({ files: hidden, kit: loaded, environment: "staging" });
    expect(result.compatibilityFlags).toEqual(["nodejs_compat", "global_fetch_strictly_public"]);
    const index = new TextDecoder().decode(result.modules.find((m) => m.name === "app/src/index.js")!.content);
    expect(lexModule(index).specifiers.map((s) => s.specifier)).toContain("node:child_process");
  });

  test("a hidden cloudflare: import is found (and passes through as a runtime module)", async () => {
    const hidden = { ...files, "src/index.ts": `if (1) /"/; import "cloudflare:sockets"; //"\n${files["src/index.ts"]}` };
    const result = await compose({ files: hidden, kit: loaded, environment: "staging" });
    const index = new TextDecoder().decode(result.modules.find((m) => m.name === "app/src/index.js")!.content);
    expect(lexModule(index).specifiers.map((s) => s.specifier)).toContain("cloudflare:sockets");
  });

  test("every import and re-export form is a site; import() and require() anywhere are dynamic", () => {
    const code = [
      'import a from "x1";',
      'import * as b from "x2";',
      'import { c } from "x3";',
      'import "x4";',
      'export * from "x5";',
      'export * as d from "x6";',
      'export { e } from "x7";',
      "const re = (1) / 2 / 3; const t = `${\"import 'no'\"}`;",
      'function f() { return import("x8"); }',
      'const g = () => require("x9");',
    ].join("\n");
    const lexed = lexModule(code);
    expect(lexed.specifiers.map((s) => s.specifier)).toEqual(["x1", "x2", "x3", "x4", "x5", "x6", "x7"]);
    expect(lexed.dynamic).toHaveLength(2);
  });

  test("a module that does not parse is refused, never passed through", async () => {
    const broken = { ...files, "src/index.ts": `${files["src/index.ts"]}\nexport const = ;\n` };
    await expect(compose({ files: broken, kit: loaded, environment: "staging" })).rejects.toMatchObject({ code: "COMPOSE_UNREADABLE_MODULE" });
  });
});

describe("kits are checked once per isolate", () => {
  test("two sources (one per request) for the same kit hash read and hash the kit once", async () => {
    const pin = { catalogVersion: kit.manifest.catalogVersion, kitHash: kit.kitHash };
    let reads = 0;
    const counting = () => {
      const inner = createFsKitSource(KITS_DIR);
      return { read: (ref: typeof pin, file: "manifest.json" | "kit.pack") => ((reads += 1), inner.read(ref, file)) };
    };
    const first = await loadKitOncePerIsolate(counting(), pin);
    const second = await loadKitOncePerIsolate(counting(), pin);
    expect(second).toBe(first);
    expect(reads).toBe(2); // the manifest and the pack, once
  });
});
