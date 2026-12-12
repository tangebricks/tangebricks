import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createStudioApiApp } from "../../apps/studio-api/src/index.ts";
import type { StudioDeployOptions } from "../../apps/studio-api/src/index.ts";
import { catalog as shipped } from "../../packages/assembler/catalog.generated.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { KEY_HEADER } from "../../packages/deploy/src/worker/gate.ts";
import { buildLocalKit, createFsKitSource } from "../../packages/deploy/src/kit/fs-source.ts";
import { canonicalJson, kitHashOf } from "../../packages/deploy/src/kit/manifest.ts";
import type { KitManifest, KitPin } from "../../packages/deploy/src/kit/manifest.ts";
import { CURRENT_KIT_FILE, KIT_MANIFEST_FILE, KIT_PACK_FILE } from "../../packages/deploy/src/kit/source.ts";
import type { KitSource } from "../../packages/deploy/src/kit/source.ts";
import { createStudioCall } from "../lib/live-studio.ts";
import { createNodeStudioEnv } from "../lib/studio-node-env.ts";
import { liveProofOps } from "../live-studio-deploy.ts";

// Story 11.2: Studio's real deploy, rollback and refusals on the kit path (in-process, Studio's real Cloudflare client
// against the fake Cloudflare). The Worker is composed from a kit built from this working tree; the Node bundler is
// never called. A refusal uploads nothing; a rollback composes with exactly the kit its target was deployed with.

const TOKEN = "cfut_StudioKitDeployOfflineToken112aaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT = "kit-deploy-root-secret-0123456789abcdef";
const PROJECT = "tangebricks-test-11b2c3d4";
const KITS_DIR = "out/test-kits-11-2";

let pin: KitPin;
beforeAll(async () => {
  pin = await buildLocalKit({ dir: KITS_DIR });
}, 120_000);

const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

interface Upload {
  script: string;
  mainModule: string;
  parts: string[];
}

async function world() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const uploads: Upload[] = [];
  const cloudflare = async (request: Request) => {
    const path = new URL(request.url).pathname;
    const m = path.match(/\/workers\/scripts\/([^/]+)(\/versions)?$/);
    if (m && (request.method === "PUT" || request.method === "POST") && (request.headers.get("content-type") ?? "").includes("multipart")) {
      const form = await request.clone().formData();
      const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as { main_module: string };
      uploads.push({ script: m[1]!, mainModule: metadata.main_module, parts: [...form.keys()].filter((k) => k !== "metadata") });
    }
    return fake.fetch(request);
  };
  const studio = createNodeStudioEnv({ rootSecret: ROOT });
  closers.push(() => studio.close());
  let bundlerCalls = 0;
  const bundle: NonNullable<StudioDeployOptions["bundle"]> = async () => {
    bundlerCalls += 1;
    throw new Error("the Node bundler must not run on the kit path");
  };
  const workerFetch = async (request: Request) =>
    new Response(JSON.stringify(request.headers.get(KEY_HEADER) ? { ok: true } : { error: "unauthorized" }), {
      status: request.headers.get(KEY_HEADER) ? 200 : 401,
      headers: { "content-type": "application/json" },
    });
  const studioWith = (pins: KitPin[], source: KitSource = createFsKitSource(KITS_DIR)) =>
    createStudioCall(
      createStudioApiApp({
        catalog: shipped,
        deploy: { fetch: cloudflare, workerFetch, bundle, kits: { source, pins, current: pin.kitHash }, sleep: async () => {} },
      }),
      studio.env,
    );
  /** A hosted Studio: no kits injected, its KITS assets binding serves this folder (as Studio's static assets do). */
  /** `intercept` may answer an asset request first (an outage); null passes it on to the folder. */
  const hosted = (assetsDir: string, intercept?: (path: string) => Response | null) =>
    createStudioCall(createStudioApiApp({ catalog: shipped, deploy: { fetch: cloudflare, workerFetch, sleep: async () => {} } }), {
      ...studio.env,
      KITS: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          const intercepted = intercept?.(path);
          if (intercepted) return intercepted;
          const file = join(assetsDir, ...path.split("/").filter(Boolean));
          return existsSync(file) ? new Response(readFileSync(file)) : new Response("not found", { status: 404 });
        },
      },
    });
  const call = studioWith([pin]);
  const signup = await call("POST", "/api/auth/signup", { email: "owner@kits.test", password: "Password12345!", name: "Owner" });
  const session = String(signup.body.token);
  const orgId = String((await call("POST", "/api/orgs", { name: "Kits", slug: "kits-11-2" }, session)).body.id);
  await call("POST", `/api/orgs/${orgId}/projects`, { project: PROJECT }, session);
  const connect = await call("POST", `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: PROJECT }, session);
  expect(connect.status).toBe(201);
  const ops = await call("POST", `/api/projects/${PROJECT}/ops`, { summary: "app", ops: liveProofOps() }, session, orgId);
  expect(ops.status, JSON.stringify(ops.body).slice(0, 600)).toBe(200);
  const deployments = async (envName: string) =>
    (
      (
        await studio.env.STUDIO_DB.prepare(
          "SELECT deploy_id, state_json FROM deployments WHERE project_id = ? AND env_name = ? ORDER BY created_at ASC, rowid ASC",
        )
          .bind(PROJECT, envName)
          .all<{ deploy_id: string; state_json: string }>()
      ).results ?? []
    ).map((r) => ({ deployId: r.deploy_id, state: JSON.parse(r.state_json) as { kitHash?: string; kitCatalogVersion?: string; liveCodeHash?: string } }));
  return { studioWith, hosted, call, session, orgId, uploads, deployments, bundlerCalls: () => bundlerCalls };
}

const P = `/api/projects/${PROJECT}/environments`;
const errorCode = (body: Record<string, unknown>) => (body.error as { code?: string } | undefined)?.code;

describe("Studio deploys from a kit (story 11.2)", () => {
  test("a deploy uploads the composed modules and records its kit; the bundler never runs", { timeout: 180_000 }, async () => {
    const w = await world();
    const deployed = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(deployed.status, JSON.stringify(deployed.body).slice(0, 600)).toBe(200);
    expect(w.bundlerCalls()).toBe(0);
    const app = w.uploads.filter((u) => u.script.startsWith(PROJECT) || u.parts.length > 1);
    expect(app.length).toBeGreaterThan(0);
    const last = app[app.length - 1]!;
    expect(last.mainModule).toBe("worker.js");
    expect(last.parts[0]).toBe("worker.js");
    expect(last.parts.some((p) => p.startsWith("kit/"))).toBe(true);
    expect(last.parts.some((p) => p.startsWith("app/"))).toBe(true);
    const [first] = await w.deployments("preview");
    expect(first!.state).toMatchObject({ kitHash: pin.kitHash, kitCatalogVersion: pin.catalogVersion });
  });

  test("no kit holds the build's brick versions: BUILD_SOURCE_MISMATCH, and nothing is uploaded", { timeout: 180_000 }, async () => {
    const w = await world();
    // credit-wallet is in the build's lock (the invoice flow)
    const other: KitPin = { ...pin, bricks: { ...pin.bricks, "credit-wallet": "999.0.0" } };
    const refused = await w.studioWith([other])("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(refused.status, JSON.stringify(refused.body).slice(0, 600)).toBe(422);
    expect(errorCode(refused.body)).toBe("BUILD_SOURCE_MISMATCH");
    expect(w.uploads).toEqual([]);
  });

  test("a kit whose bytes do not match its pin: KIT_HASH_MISMATCH, and nothing is uploaded", { timeout: 180_000 }, async () => {
    const w = await world();
    // a source that answers another kit's bytes for the pinned hash
    const fs = createFsKitSource(KITS_DIR);
    const wrong: KitSource = { read: (_ref, file) => fs.read(pin, file) };
    const refused = await w.studioWith([{ ...pin, kitHash: "0".repeat(64) }], wrong)("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(errorCode(refused.body), JSON.stringify(refused.body).slice(0, 600)).toBe("KIT_HASH_MISMATCH");
    expect(w.uploads).toEqual([]);
  });

  test("a rollback composes with exactly the kit its target was deployed with", { timeout: 240_000 }, async () => {
    const w = await world();
    const one = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(one.status, JSON.stringify(one.body).slice(0, 600)).toBe(200);
    const change = await w.call(
      "POST",
      `/api/projects/${PROJECT}/ops`,
      {
        summary: "a second revision",
        ops: [{ opId: "op_note", type: "add_entity", entity: { name: "kit_note", fields: [{ name: "text", type: "string", required: false }] } }],
      },
      w.session,
      w.orgId,
    );
    expect(change.status, JSON.stringify(change.body).slice(0, 600)).toBe(200);
    const two = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(two.status, JSON.stringify(two.body).slice(0, 600)).toBe(200);
    const [target] = await w.deployments("preview");

    // a Studio that no longer keeps that kit (another kit for the same bricks) refuses: it never swaps the kit
    const before = w.uploads.length;
    const elsewhere = w.studioWith([{ ...pin, kitHash: "f".repeat(64), release: "other" }], createFsKitSource(join(KITS_DIR, "none")));
    const refused = await elsewhere("POST", `${P}/preview/rollback`, { targetDeploymentId: target!.deployId }, w.session, w.orgId);
    expect(errorCode(refused.body), JSON.stringify(refused.body).slice(0, 600)).toBe("KIT_NOT_FOUND");
    expect(w.uploads.length).toBe(before);

    const rolled = await w.call("POST", `${P}/preview/rollback`, { targetDeploymentId: target!.deployId }, w.session, w.orgId);
    expect(rolled.status, JSON.stringify(rolled.body).slice(0, 600)).toBe(200);
    expect(w.uploads.length).toBeGreaterThan(before);
    const all = await w.deployments("preview");
    expect(all[all.length - 1]!.state).toMatchObject({ kitHash: pin.kitHash });
    expect(all[all.length - 1]!.state.liveCodeHash).toBe(target!.state.liveCodeHash);
    expect(w.bundlerCalls()).toBe(0);
  });

  test(
    "hosted, two kits for one catalog: a deploy prefers Studio's own kit, a promotion keeps Preview's, a rollback replays the older one",
    { timeout: 300_000 },
    async () => {
      const w = await world();
      // K2: the same catalog and bricks, another kit (as a release that changed only platform code)
      const k1Folder = join(KITS_DIR, pin.kitHash);
      const manifest2 = { ...(JSON.parse(readFileSync(join(k1Folder, KIT_MANIFEST_FILE), "utf8")) as KitManifest), esbuild: "platform-only-release" };
      const k2 = await kitHashOf(manifest2);
      const assets = (name: string, kits: Array<[string, string]>, current: string) => {
        const root = join(KITS_DIR, "hosted", name, "__kits");
        rmSync(root, { recursive: true, force: true });
        for (const [hash, manifestText] of kits) {
          mkdirSync(join(root, hash), { recursive: true });
          writeFileSync(join(root, hash, KIT_MANIFEST_FILE), manifestText);
          copyFileSync(join(k1Folder, KIT_PACK_FILE), join(root, hash, KIT_PACK_FILE));
        }
        writeFileSync(join(root, CURRENT_KIT_FILE), JSON.stringify({ ...pin, kitHash: current, release: "this-studio" }));
        return join(KITS_DIR, "hosted", name);
      };
      const k1Text = readFileSync(join(k1Folder, KIT_MANIFEST_FILE), "utf8");
      const v1 = w.hosted(assets("v1", [[pin.kitHash, k1Text]], pin.kitHash));
      const v2 = w.hosted(
        assets(
          "v2",
          [
            [pin.kitHash, k1Text],
            [k2, canonicalJson(manifest2)],
          ],
          k2,
        ),
      );

      const one = await v1("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(one.status, JSON.stringify(one.body).slice(0, 600)).toBe(200);
      expect((await w.deployments("preview"))[0]!.state.kitHash).toBe(pin.kitHash);

      // Studio v2 promotes the build Preview runs: with the kit Preview ran (K1), not its own (K2)
      const promoted = await v2("POST", `${P}/production/promote`, {}, w.session, w.orgId);
      expect(promoted.status, JSON.stringify(promoted.body).slice(0, 600)).toBe(200);
      expect((await w.deployments("production"))[0]!.state.kitHash).toBe(pin.kitHash);

      // a new revision on v2 composes with v2's own kit
      const change = await v2(
        "POST",
        `/api/projects/${PROJECT}/ops`,
        {
          summary: "two",
          ops: [{ opId: "op_note2", type: "add_entity", entity: { name: "kit_note_two", fields: [{ name: "text", type: "string", required: false }] } }],
        },
        w.session,
        w.orgId,
      );
      expect(change.status, JSON.stringify(change.body).slice(0, 600)).toBe(200);
      const two = await v2("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(two.status, JSON.stringify(two.body).slice(0, 600)).toBe(200);
      const previews = await w.deployments("preview");
      expect(previews[previews.length - 1]!.state.kitHash).toBe(k2);

      // rolling back to the first deployment replays K1 (read from the assets by its hash; the lock has no pins)
      const rolled = await v2("POST", `${P}/preview/rollback`, { targetDeploymentId: previews[0]!.deployId }, w.session, w.orgId);
      expect(rolled.status, JSON.stringify(rolled.body).slice(0, 600)).toBe(200);
      const after = await w.deployments("preview");
      expect(after[after.length - 1]!.state.kitHash).toBe(pin.kitHash);
      expect(w.bundlerCalls()).toBe(0);
    },
  );

  test("hosted with no kit installed (a fresh clone): KITS_NOT_CONFIGURED, and nothing is uploaded", { timeout: 180_000 }, async () => {
    const w = await world();
    const empty = join(KITS_DIR, "hosted", "empty");
    mkdirSync(empty, { recursive: true });
    const refused = await w.hosted(empty)("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(errorCode(refused.body), JSON.stringify(refused.body).slice(0, 600)).toBe("KITS_NOT_CONFIGURED");
    expect(w.uploads).toEqual([]);
  });

  /** Studio assets holding K1 (the kit built for these tests), with this current.json. */
  const ownAssets = (name: string, current: Record<string, unknown>, extra: Array<[string, string]> = []) => {
    const root = join(KITS_DIR, "hosted", name, "__kits");
    rmSync(root, { recursive: true, force: true });
    const k1Folder = join(KITS_DIR, pin.kitHash);
    for (const [hash, manifestText] of [[pin.kitHash, readFileSync(join(k1Folder, KIT_MANIFEST_FILE), "utf8")] as [string, string], ...extra]) {
      mkdirSync(join(root, hash), { recursive: true });
      writeFileSync(join(root, hash, KIT_MANIFEST_FILE), manifestText);
      copyFileSync(join(k1Folder, KIT_PACK_FILE), join(root, hash, KIT_PACK_FILE));
    }
    writeFileSync(join(root, CURRENT_KIT_FILE), JSON.stringify(current));
    return join(KITS_DIR, "hosted", name);
  };

  test(
    "hosted: current.json's bricks are not trusted; the kit's own manifest decides (BUILD_SOURCE_MISMATCH, nothing uploaded)",
    { timeout: 180_000 },
    async () => {
      const w = await world();
      // a kit whose verified manifest has another credit-wallet version, named by a current.json that claims the build's bricks
      const k1Manifest = JSON.parse(readFileSync(join(KITS_DIR, pin.kitHash, KIT_MANIFEST_FILE), "utf8")) as KitManifest;
      const other = { ...k1Manifest, bricks: { ...k1Manifest.bricks, "credit-wallet": "999.0.0" } };
      const otherHash = await kitHashOf(other);
      const dir = ownAssets("lying-current", { ...pin, kitHash: otherHash, release: "this-studio" }, [[otherHash, canonicalJson(other)]]);
      const refused = await w.hosted(dir)("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(errorCode(refused.body), JSON.stringify(refused.body).slice(0, 600)).toBe("BUILD_SOURCE_MISMATCH");
      expect(w.uploads).toEqual([]);
    },
  );

  test("hosted: a failed current.json read is not cached; the next deploy reads it again and deploys", { timeout: 180_000 }, async () => {
    const w = await world();
    const dir = ownAssets("flaky-current", { ...pin, release: "this-studio" });
    let currentReads = 0;
    const flaky = w.hosted(dir, (path) =>
      path.endsWith(`/${CURRENT_KIT_FILE}`) && ++currentReads === 1 ? new Response("unavailable", { status: 503 }) : null,
    );
    const first = await flaky("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(errorCode(first.body), JSON.stringify(first.body).slice(0, 600)).toBe("KITS_NOT_CONFIGURED");
    expect(w.uploads).toEqual([]);
    const second = await flaky("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
    expect(second.status, JSON.stringify(second.body).slice(0, 600)).toBe(200);
    expect(currentReads).toBe(2);
    expect((await w.deployments("preview"))[0]!.state.kitHash).toBe(pin.kitHash);
  });
});
