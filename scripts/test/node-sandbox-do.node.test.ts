// Story 8.15: the Node stand-in for Studio's SANDBOX_DO (used by the e2e backend and scripts/lib/studio-node-env.ts) runs
// the real SandboxDO class over node:sqlite: a template's migrations apply, two platforms share one sandbox, the app's
// data route reads what was written, a wake rebuilds from storage, and teardown leaves nothing.
import { describe, expect, it } from "vitest";
import { assemble, computeBuildHash, computeCodeHash, computeGraphHash } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import aiCreditsSaasJson from "../../presets/ai-credits-saas.blueprint.json";
import { HostedSandboxTarget, PlatformSandboxDeployTargetSchema } from "../../packages/deploy/src/target.ts";
import { DurableSandboxPlatform } from "../../apps/studio-api/src/sandbox-do.ts";
import { createNodeSandboxDurableObjectNamespace } from "../lib/node-sandbox-do.ts";

describe("Story 8.15: the Node SANDBOX_DO stand-in", () => {
  it("deploys a template sandbox that a second platform reads, dispatches to and tears down", async () => {
    const assembled = assemble(aiCreditsSaasJson, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const migrations = Object.entries(assembled.files)
      .filter(([path]) => path.startsWith("migrations/") && path.endsWith(".sql"))
      .map(([path, sql]) => ({ name: path.slice("migrations/".length), sql, sha256: `sha256_${path}` }));
    const codeHash = await computeCodeHash(assembled.files);
    const artifact = {
      project: "node-sbx",
      buildHash: await computeBuildHash(assembled.files),
      codeHash,
      graphHash: await computeGraphHash(assembled.files),
      bundle: { code: assembled.files["src/index.ts"] ?? "export default {};", sha256: codeHash },
      migrations,
      graphs: Object.fromEntries((aiCreditsSaasJson.workflows ?? []).map((wf) => [wf.id, JSON.stringify(wf)])),
    };
    const { namespace, closeAll } = createNodeSandboxDurableObjectNamespace();
    try {
      const a = new DurableSandboxPlatform(namespace, "node-sbx");
      const b = new DurableSandboxPlatform(namespace, "node-sbx");
      const target = PlatformSandboxDeployTargetSchema.parse({
        type: "platform-sandbox",
        sandboxId: "sbx-node",
        dispatchNamespace: "px-sandbox-preview",
        projectId: "node-sbx",
      });
      const deployed = await new HostedSandboxTarget({ platform: a }).apply(artifact, target);
      expect((await b.getWorker("px-sandbox-preview", "sbx-node"))?.versionId).toBe(deployed.versionId);
      expect((await b.getDatabase("sbx-node"))?.appliedMigrations).toHaveLength(migrations.length);
      expect((await new HostedSandboxTarget({ platform: b }).apply(artifact, target)).action).toBe("noop");

      const db = (await b.getDatabase("sbx-node"))!;
      await db.rawD1.prepare("CREATE TABLE node_notes (id TEXT PRIMARY KEY, body TEXT)").run();
      const insert = await a.dispatchRequest(
        new Request("https://sbx-node.sandbox.tangebricks.com/data/node_notes", { method: "POST", body: JSON.stringify({ id: "n1", body: "hi" }) }),
      );
      expect(insert.status).toBe(201);
      const read = await b.dispatchRequest(new Request("https://sbx-node.sandbox.tangebricks.com/data/node_notes"));
      expect(((await read.json()) as { rows: unknown[] }).rows).toEqual([{ id: "n1", body: "hi" }]);
      const usage = await a.getSandboxUsage("sbx-node");
      expect(usage).toMatchObject({ hasWorker: true, dailyRequestsUsed: 2 });
      expect(usage.storage?.totalBytes).toBeGreaterThan(0);

      expect(await b.destroySandbox("px-sandbox-preview", "sbx-node")).toEqual({ removedWorker: true, removedDatabase: true });
      expect(await a.getSandbox("sbx-node")).toBeNull();
      expect((await a.dispatchRequest(new Request("https://sbx-node.sandbox.tangebricks.com/health"))).status).toBe(404);
    } finally {
      closeAll();
    }
  });

  it("writes the Worker's code and the migrations' SQL once, under their own keys: a secret or a redeploy rewrites only the small records (review 8.15, finding 4)", async () => {
    const writes: string[] = [];
    const { namespace, closeAll } = createNodeSandboxDurableObjectNamespace({ onStorageWrite: (_object, key, kind) => writes.push(`${kind} ${key}`) });
    try {
      const platform = new DurableSandboxPlatform(namespace, "node-writes");
      await platform.applyMigration("sbx-writes", { name: "0001_notes.sql", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY);", sha256: "s1" });
      const code = `export default { fetch() { return new Response(${JSON.stringify("x".repeat(500_000))}); } };`;
      const worker = {
        dispatchNamespace: "px-sandbox-preview",
        sandboxId: "sbx-writes",
        projectId: "node-writes",
        code,
        buildHash: "b1",
        codeHash: "c1",
        graphHash: "g1",
      };
      await platform.putWorker(worker);
      // The code (over one chunk) and the migration's SQL each went to their own keys, once.
      expect(writes.filter((w) => w.startsWith("put blob:code:")).length).toBe(3); // two chunks and the count
      expect(writes.filter((w) => w.startsWith("put blob:migration:0:")).length).toBe(2);
      // The snapshot holds neither.
      const snapshotWrites = writes.filter((w) => w.startsWith("put state:"));
      expect(snapshotWrites.length).toBeGreaterThan(0);

      writes.length = 0;
      await platform.putSecret("px-sandbox-preview", "sbx-writes", "OPENAI_API_KEY", "sk-test-node-writes");
      expect(writes.filter((w) => w.includes("blob:"))).toEqual([]);
      expect(writes).toEqual(["put state:0", "put state:count"]);

      writes.length = 0;
      await platform.putWorker({ ...worker, buildHash: "b2" });
      expect(writes.filter((w) => w.includes("blob:"))).toEqual([]);

      writes.length = 0;
      await platform.putWorker({ ...worker, code: "export default {};", buildHash: "b3", codeHash: "c3" });
      expect(writes.filter((w) => w.includes("blob:"))).toEqual(["put blob:code:0", "delete blob:code:1", "put blob:code:count"]);

      // Studio never receives the code or the secrets' values; the sandbox still has them.
      const seen = await platform.getWorker("px-sandbox-preview", "sbx-writes");
      expect(seen?.code).toBe("");
      expect(seen?.secrets).toEqual({ OPENAI_API_KEY: "" });
      expect(seen?.codeHash).toBe("c3");
    } finally {
      closeAll();
    }
  });

  it("refuses transaction control and ATTACH in sql.exec, as a real Durable Object does (review 8.15, finding 6)", async () => {
    const { namespace, closeAll } = createNodeSandboxDurableObjectNamespace();
    try {
      const platform = new DurableSandboxPlatform(namespace, "node-refuse");
      const db = await platform.ensureDatabase("sbx-refuse");
      for (const statement of [
        "BEGIN",
        "BEGIN TRANSACTION",
        "COMMIT",
        "END",
        "ROLLBACK",
        "SAVEPOINT sp1",
        "RELEASE sp1",
        "ATTACH DATABASE ':memory:' AS other",
        "DETACH DATABASE other",
        "  /* a comment */ -- and another\n begin",
      ]) {
        await expect(db.rawD1.prepare(statement).run(), statement).rejects.toThrow(/not authorized/);
      }
      // A migration that holds one is refused whole: the statements before it are rolled back.
      await expect(db.rawD1.prepare("CREATE TABLE refused_first (id TEXT);\nBEGIN;\nCREATE TABLE refused_second (id TEXT);").run()).rejects.toThrow(
        /not authorized/,
      );
      expect(await db.rawD1.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'refused%'").all()).toMatchObject({ results: [] });
      // Ordinary statements still run.
      expect((await db.rawD1.prepare("CREATE TABLE begin_notes (id TEXT)").run()).success).toBe(true);
    } finally {
      closeAll();
    }
  });
});
