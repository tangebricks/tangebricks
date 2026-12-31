// Story 14.54: the Worker a deploy really uploads runs the app's timed jobs. Both builds (esbuild, and the prebuilt kit of a
// hosted Studio) are run as the text that is uploaded, in workerd, and their Cron Trigger is fired.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { OUT_DIR, writeProject } from "../../../test/support/emitted.ts";
import { bundleWorker } from "../src/bundle.ts";
import { buildKit, writeKit } from "../src/kit/build-kit.ts";
import { compose } from "../src/kit/compose.ts";
import type { LoadedKit } from "../src/kit/compose.ts";
import { createFsKitSource } from "../src/kit/fs-source.ts";
import { loadKit } from "../src/kit/source.ts";
import { createGatedWorker } from "../src/worker/gate.ts";

const KEY = "deploy-test-key-0123456789abcdef";
const KITS_DIR = join(OUT_DIR, "timed-jobs-test", "kits");
const WITH_JOBS = { project: "timed-app", bricks: ["multi-workspace", "cron-alarms", "queue-jobs"] };
const WITHOUT = { project: "untimed-app", bricks: ["multi-workspace"] };

interface Built {
  modules: Array<{ type: "ESModule"; path: string; contents: unknown }>;
  flags: string[];
}
let kit: LoadedKit;
const running: Miniflare[] = [];

const filesOf = (blueprint: object) => {
  const assembled = assemble(blueprint as never, catalog);
  if (!assembled.ok) throw new Error(assembled.errors.join("; "));
  return assembled.files;
};
const builds: Record<string, (blueprint: { project: string }) => Promise<Built>> = {
  bundled: async (blueprint) => {
    const projectDir = join(OUT_DIR, "timed-jobs-test", blueprint.project);
    await writeProject(projectDir, filesOf(blueprint));
    const bundle = await bundleWorker({ projectDir, resolveRepoBricks: true });
    return { modules: [{ type: "ESModule", path: "index.js", contents: bundle.code }], flags: bundle.compatibilityFlags ?? [] };
  },
  composed: async (blueprint) => {
    const made = await compose({ files: filesOf(blueprint), kit, environment: "staging" });
    return {
      modules: [...made.modules]
        .sort((a, b) => Number(b.name === made.mainModule) - Number(a.name === made.mainModule))
        .map((m) => ({ type: "ESModule", path: m.name, contents: m.content })),
      flags: made.compatibilityFlags,
    };
  },
};
async function start(built: Built, blueprint: object) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: built.modules,
      compatibilityDate: "2026-10-01",
      ...(built.flags.length > 0 ? { compatibilityFlags: built.flags } : {}),
      d1Databases: ["DB"],
      bindings: { POC_ACCESS_KEY: KEY },
    } as never),
  );
  running.push(mf);
  await mf.ready;
  const db = (await mf.getD1Database("DB")) as unknown as D1Like;
  const files = filesOf(blueprint);
  for (const path of Object.keys(files)
    .filter((p) => p.startsWith("migrations/"))
    .sort())
    await applyMigration(db, files[path]!);
  const worker = (await mf.getWorker()) as unknown as { scheduled(options: { scheduledTime: Date; cron: string }): Promise<{ outcome: string }> };
  return { db, fire: async (at: number) => (await worker.scheduled({ scheduledTime: new Date(at), cron: "* * * * *" })).outcome };
}

beforeAll(async () => {
  rmSync(KITS_DIR, { recursive: true, force: true });
  mkdirSync(KITS_DIR, { recursive: true });
  const built = await buildKit();
  writeKit(KITS_DIR, built);
  kit = await loadKit(createFsKitSource(KITS_DIR), { catalogVersion: built.manifest.catalogVersion, kitHash: built.kitHash }, { verifyModules: true });
}, 120_000);
afterAll(async () => {
  await Promise.all(running.map((mf) => mf.dispose()));
  rmSync(join(OUT_DIR, "timed-jobs-test"), { recursive: true, force: true });
});

describe.each(Object.keys(builds))("the %s Worker", (how) => {
  test("runs the app's jobs, fires no slot from before, and a job that fails is a failed run", async () => {
    const app = await start(await builds[how]!(WITH_JOBS), WITH_JOBS);
    const NOW = Date.parse("2026-06-15T10:20:00.000Z");
    const add = async (id: string, cron: string, slot: string) => {
      await app.db
        .prepare(
          "INSERT INTO cron_schedules (id, workspace_id, target_url, cron_expression, next_run_at, catch_up) VALUES (?, 'ws', 'http://127.0.0.1/x', ?, ?, 'all')",
        )
        .bind(id, cron, slot)
        .run();
      await app.db
        .prepare("INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, next_run_at) VALUES (?, 'ws', 'cron-alarms', ?, ?, ?)")
        .bind(id, id, cron, slot)
        .run();
    };
    await add("asleep", "0 9 * * *", "2026-02-01T09:00:00.000Z");
    expect(await app.fire(NOW)).toBe("ok");
    const row = async (id: string) => app.db.prepare("SELECT next_run_at FROM cron_schedules WHERE id = ?").bind(id).first();
    const history = async () => (await app.db.prepare("SELECT schedule_id, scheduled_time, status FROM cron_history").all()).results;
    expect(await row("asleep")).toEqual({ next_run_at: "2026-06-16T09:00:00.000Z" });
    expect(await history()).toEqual([]);

    // A slot that comes while the app is awake is run (the address is an internal one, which the brick refuses to call).
    await add("due", "21 10 * * *", "2026-06-15T10:21:00.000Z");
    expect(await app.fire(NOW + 60_000)).toBe("ok");
    expect(await history()).toEqual([{ schedule_id: "due", scheduled_time: "2026-06-15T10:21:00.000Z", status: "failure" }]);

    await app.db.prepare("DROP TABLE cron_history").run();
    await app.db.prepare("DROP TABLE cron_schedules").run();
    await app.db.prepare("UPDATE px_schedules SET next_run_at = '2026-06-15T10:22:00.000Z' WHERE id = 'due'").run();
    expect(await app.fire(NOW + 120_000)).toBe("exception");
  }, 120_000);
});

describe("the wrapper", () => {
  const fetch = async () => new Response("app");
  const skipping = (run: (...a: unknown[]) => Promise<void>) => Object.assign(run, { skipsMissedSlots: true });
  test("has the handlers the app has, and gives them the same arguments", async () => {
    const calls: unknown[][] = [];
    const worker = createGatedWorker({
      app: { fetch, scheduled: skipping(async (...a) => void calls.push(a)), queue: async (...a) => void calls.push(a) },
      demoHtml: "",
    });
    const [controller, batch, env, ctx] = [{ cron: "* * * * *" }, { queue: "q", messages: [] }, { DB: 1 }, { waitUntil() {} }];
    await worker.scheduled!(controller, env, ctx);
    await worker.queue!(batch, env, ctx);
    expect(calls[0]![0]).toBe(controller);
    expect(calls[1]![0]).toBe(batch);
    for (const call of calls) {
      expect(call[1]).toBe(env);
      expect(call[2]).toBe(ctx);
    }
  });
  test("a failing job rejects", async () => {
    const worker = createGatedWorker({ app: { fetch, scheduled: skipping(async () => Promise.reject(new Error("broke"))) }, demoHtml: "" });
    await expect(worker.scheduled!({}, {}, {})).rejects.toThrow("broke");
  });
  test("the jobs of a build from before stay off: it would make up for every missed time at once", () => {
    const worker = createGatedWorker({ app: { fetch, scheduled: async () => {} }, demoHtml: "" });
    expect(Object.keys(worker)).toEqual(["fetch"]);
  });
  test("an app without them gives a Worker without them", () => {
    const worker = createGatedWorker({ app: { fetch }, demoHtml: "" });
    expect(Object.keys(worker)).toEqual(["fetch"]);
    expect(filesOf(WITHOUT)["src/index.ts"]).toContain("export default app;");
  });
});
