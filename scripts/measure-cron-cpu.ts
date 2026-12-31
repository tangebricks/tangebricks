#!/usr/bin/env node
/**
 * scripts/measure-cron-cpu.ts: `pnpm cron:cpu-bench`, story 14.15.
 *
 * What one cron run of a deployed app costs in CPU. It builds the app of the timed-jobs drill (docs/live-deploy.md) the way a
 * deploy does and runs the bundle in Node, whose V8 is the engine of Workers, with a SQLite database behind the D1 calls. The
 * time inside SQLite is taken off: on Cloudflare that is another machine's work. Each sample is a new process:
 *   - load: evaluating the script (Cloudflare calls it startup);
 *   - first: the first cron run in that process, in which V8 compiles each function it meets;
 *   - warm: a later run, when the code is compiled.
 * A run is measured with nothing due and with one schedule of cron-alarms due, which calls a web address.
 * These are this machine's milliseconds, not Cloudflare's. Compare two builds on one machine, never with the 10 ms of Free.
 *
 * Usage: node scripts/measure-cron-cpu.ts [--runs 15] [--profile <file.cpuprofile>]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assemble } from "../packages/assembler/src/index.ts";
import { catalog } from "../packages/assembler/catalog.generated.ts";
import { bundleWorker } from "../packages/deploy/src/bundle.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const option = (name: string) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const runs = Math.max(3, Number(option("--runs")) || 15);
const profile = option("--profile");

/** Runs in the child: loads the bundle, fires its trigger, and prints the three times. */
const CHILD = `
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
registerHooks({
  resolve: (name, context, next) => (name.startsWith("cloudflare:") ? { url: name, shortCircuit: true } : next(name, context)),
  load: (url, context, next) =>
    url.startsWith("cloudflare:")
      ? { format: "module", shortCircuit: true, source: "export class WorkflowEntrypoint {} export class WorkerEntrypoint {} export class DurableObject {} export const env = {}; export class NonRetryableError extends Error {} export default {};" }
      : next(url, context),
});
const { migrations, now } = JSON.parse(readFileSync(new URL("./input.json", import.meta.url), "utf8"));
const db = new DatabaseSync(":memory:");
for (const sql of migrations) db.exec(sql);
let inSqlite = 0;
const timed = (work) => {
  const from = performance.now();
  try { return work(); } finally { inSqlite += performance.now() - from; }
};
const statement = (sql, values = []) => {
  const all = () => timed(() => { const s = db.prepare(sql); const results = s.all(...values); return { results, success: true, meta: { changes: Number(db.prepare("SELECT changes() AS n").get().n) } }; });
  return { bind: (...v) => statement(sql, v), all: async () => all(), run: async () => all(), first: async (column) => { const row = all().results[0] ?? null; return column && row ? row[column] : row; }, now: all };
};
const env = { DB: { prepare: (sql) => statement(sql), batch: async (list) => list.map((s) => s.now()) }, POC_ACCESS_KEY: "bench-key-0123456789abcdef" };
const ctx = { waitUntil() {}, passThroughOnException() {} };
globalThis.fetch = async (url) =>
  String(url).includes("cloudflare-dns.com") ? Response.json({ Status: 0, Answer: [{ type: 1, data: "104.16.0.1" }] }) : new Response("ok");
// Node loads these on first use; in Workers they are there from the start.
await Response.json(await new Request("https://example.com", { method: "POST", headers: { a: "b" }, body: "x", signal: AbortSignal.timeout(1000) }).text()).body.cancel();
crypto.randomUUID();
let from = performance.now();
const worker = (await import("./worker.mjs")).default;
const load = performance.now() - from;
const fire = async (minute) => {
  inSqlite = 0;
  from = performance.now();
  await worker.scheduled({ scheduledTime: now + minute * 60000, cron: "* * * * *" }, env, ctx);
  return performance.now() - from - inSqlite;
};
const middle = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
const some = async (from) => {
  const times = [];
  for (let i = 0; i < 30; i += 1) times.push(await fire(from + i));
  return middle(times);
};
// One schedule that calls a web address each minute. Without it a minute has nothing due.
const at = (minute) => new Date(now + minute * 60000).toISOString();
const add = (minute) => {
  statement("INSERT INTO cron_schedules (id, workspace_id, target_url, cron_expression, next_run_at, catch_up) VALUES ('s1', 'ws', 'https://example.com/x', '* * * * *', ?, 'once')", [at(minute)]).now();
  statement("INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, next_run_at) VALUES ('s1', 'ws', 'cron-alarms', 's1', '* * * * *', ?)", [at(minute)]).now();
};
const due = process.argv[2] === "due";
if (due) add(0);
const first = await fire(0);
await some(1);
console.log(JSON.stringify({ load, first, warm: await some(31), slots: db.prepare("SELECT count(*) AS n FROM cron_history WHERE status = 'success'").get().n }));
`;

const blueprint = {
  project: "cron-bench",
  identity: "core-auth",
  bricks: [
    "multi-workspace",
    "core-auth",
    "omnichannel-outbound",
    "credit-wallet",
    { id: "subscription-plans", config: { planCredits: "free:100" } },
    "cron-alarms",
  ],
};
const made = assemble(blueprint as never, catalog);
if (!made.ok) throw new Error(made.errors.join("; "));
const dir = join(root, "out", "cron-bench");
rmSync(dir, { recursive: true, force: true });
for (const [path, text] of Object.entries(made.files)) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}
try {
  const bundle = await bundleWorker({ projectDir: dir, resolveRepoBricks: true });
  const migrations = Object.keys(made.files)
    .filter((p) => p.startsWith("migrations/"))
    .sort()
    .map((p) => made.files[p]!);
  writeFileSync(join(dir, "worker.mjs"), bundle.code);
  writeFileSync(join(dir, "input.json"), JSON.stringify({ migrations, now: Date.parse("2026-06-15T10:20:00.000Z") }));
  writeFileSync(join(dir, "child.mjs"), CHILD);
  const child = (due: boolean, ...flags: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [...flags, join(dir, "child.mjs"), due ? "due" : "quiet"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
    ) as Record<string, number>;
  // In turn, so that a machine that gets busier does it to both.
  const pairs = Array.from({ length: runs }, () => ({ quiet: child(false), due: child(true) }));
  if (pairs.some((p) => p.due.slots !== 61 || p.quiet.slots !== 0)) throw new Error("the schedule did not run once a minute");
  const row = (samples: Array<Record<string, number>>, key: string) => {
    const sorted = samples.map((s) => s[key]!).sort((a, b) => a - b);
    return { min: sorted[0]!.toFixed(2), median: sorted[Math.floor(sorted.length / 2)]!.toFixed(2), max: sorted.at(-1)!.toFixed(2) };
  };
  console.log(`${runs} processes, ${Math.round(bundle.bytes / 1024)} KiB, milliseconds`);
  const [quiet, due] = [pairs.map((p) => p.quiet), pairs.map((p) => p.due)];
  console.table({
    load: row([...quiet, ...due], "load"),
    "first, nothing due": row(quiet, "first"),
    "first, one schedule due": row(due, "first"),
    "warm, nothing due": row(quiet, "warm"),
    "warm, one schedule due": row(due, "warm"),
  });
  if (profile) {
    child(true, "--cpu-prof", "--cpu-prof-interval=50", `--cpu-prof-dir=${dir}`, "--cpu-prof-name=run.cpuprofile");
    writeFileSync(profile, readFileSync(join(dir, "run.cpuprofile")));
    if (process.argv.includes("--keep")) writeFileSync(`${profile}.worker.mjs`, bundle.code);
  }
} finally {
  if (!process.argv.includes("--keep")) rmSync(dir, { recursive: true, force: true });
}
