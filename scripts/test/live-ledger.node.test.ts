import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { STUDIO_TEST_NAME_POLICY, memoryStore, openLedger } from "../../packages/deploy/src/provisioner/index.ts";
import type { LedgerData } from "../../packages/deploy/src/provisioner/index.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { runTeardownOnly } from "../lib/live-studio.ts";
import { runRegistryTeardown } from "../lib/registry-live.ts";

// The ledger of a live run belongs to one Cloudflare account, and Ctrl+C in the command itself.

const TOKEN = "cfut_LedgerAccountTestTokenaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MINE = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const NAME = "px-tangebricks-test-0a0a0a0a-preview";
const quick = async () => {};

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function madeIn(accountId: string) {
  const store = memoryStore();
  openLedger(store, () => "0a0a0a0a", undefined, STUDIO_TEST_NAME_POLICY, accountId).planned("worker_script", NAME);
  return store;
}
const teardownWith = (accountId: string, ledgerStore: ReturnType<typeof memoryStore>, log?: (line: string) => void) => {
  const fake = createFakeCloudflare({ token: TOKEN, accountId, tokenKind: "user" });
  return {
    fake,
    run: () => runTeardownOnly({ credentials: { token: TOKEN, accountId }, cloudflareFetch: fake.fetch, ledgerStore, sleep: quick, ...(log ? { log } : {}) }),
  };
};

test("a teardown with another account's credentials is refused: nothing is sent and the ledger stays as it is", async () => {
  const store = madeIn(MINE);
  const before = store.snapshot();
  const { fake, run } = teardownWith(OTHER, store);
  await expect(run()).rejects.toThrow(/another Cloudflare account/);
  const registry = { credentials: { token: TOKEN, accountId: OTHER }, cloudflareFetch: fake.fetch, ledgerStore: store, sleep: quick };
  await expect(runRegistryTeardown(registry)).rejects.toThrow(/another Cloudflare account/);
  expect(fake.requests).toEqual([]);
  expect(store.snapshot()).toEqual(before);
  await teardownWith(MINE, store).run();
  expect(store.snapshot()!.entries[0]!.status).toBe("removed");
});

test("the ledger holds a fingerprint and never the account id, and another one in every ledger", () => {
  const store = madeIn(MINE);
  expect(store.snapshot()!.account).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(store.snapshot())).not.toContain(MINE);
  const second = memoryStore();
  openLedger(second, () => "0b0b0b0b", undefined, STUDIO_TEST_NAME_POLICY, MINE);
  expect(second.snapshot()!.account).not.toBe(store.snapshot()!.account);
});

test("a ledger from before the fingerprint is torn down with a warning; a finished one may be used for another account", async () => {
  const old: LedgerData = { suffix: "0a0a0a0a", entries: [{ kind: "worker_script", name: NAME, status: "created", at: "" }] };
  const said: string[] = [];
  const store = memoryStore(old);
  await teardownWith(MINE, store, (line) => said.push(line)).run();
  expect(said.join()).toMatch(/may be in another account/);
  openLedger(store, () => "", undefined, STUDIO_TEST_NAME_POLICY, OTHER).planned("worker_script", NAME);
  await expect(teardownWith(MINE, store).run()).rejects.toThrow(/another Cloudflare account/);
});

test("Ctrl+C twice in the real command: it ends with 130, only after the teardown, and nothing is left", { timeout: 120_000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), "live-ledger-"));
  folders.push(folder);
  const left = join(folder, "left.json");
  const root = join(import.meta.dirname, "../..");
  const done = spawnSync(
    process.execPath,
    [
      "--import",
      new URL("./live-run-offline.ts", import.meta.url).href,
      join(root, "scripts/live-studio-deploy.ts"),
      "--state-dir",
      folder,
      "--evidence-root",
      folder,
      "--blueprint",
      "safe-deploys",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: MINE,
        PX_TELEMETRY_SECRET: "offline-root-secret-live-ledger-0123456789",
        PX_DEPLOY_BUILDER: "esbuild",
        LIVE_RUN_LEFT: left,
      },
    },
  );
  const output = done.stdout + done.stderr;
  expect(done.status, output).toBe(130);
  expect(JSON.parse(readFileSync(left, "utf8"))).toEqual({ pressed: true, left: [] });
  expect(output).toMatch(/teardown: removed [1-9]/);
  const ledger = JSON.parse(readFileSync(join(folder, "studio-ledger.json"), "utf8")) as LedgerData;
  expect(ledger.entries.length).toBeGreaterThan(0);
  expect(ledger.entries.every((e) => e.status === "removed")).toBe(true);
});
