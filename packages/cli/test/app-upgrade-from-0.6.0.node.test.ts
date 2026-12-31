// An app people really have: made with @tangebricks/cli 0.6.0 from npm, upgraded to the packages of this repository. The
// tests beside this one make a "newer release" out of today's files, so they can't see what a released app runs into.
//
// fixtures/app-from-0.6.0.json.gz holds `files` (the app's own: `eject` of a blueprint with core-auth, multi-workspace,
// public-api-keys, rbac-policy, subscription-plans, checkout-gateway, credit-wallet and a table `tasks`, then
// `npm run add-entity notes title:text body:longtext`) and `packages` (the package.json and brick.manifest.json of each
// @tangebricks package it pins, from npm). fixtures/app-many-bricks-from-0.6.0.json.gz is the same with 31 of the 34 bricks that
// 0.6.0 published: all but oidc-verify and identity-federation (core-auth is the app's identity) and subscription-plans
// (it can't be in one app with outbound-webhooks). Both record what was published: never regenerate them from this repository.
//
// When a brick needs something from every app (a secret, a binding), the first test names it. Then say in
// docs/upgrading-an-app.md what a person has to do, and change the expectation here.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { compareSemver } from "@tangebricks/assembler";
import { beforeAll, describe, expect, test } from "vitest";
import type { UpgradeRegistry } from "../src/npm-registry.ts";
import { made, run } from "./upgrade-fixture.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
type Manifest = Record<string, unknown> & { version: string };
interface Released {
  files: Record<string, string>;
  packages: Record<string, Record<string, Manifest>>;
}
const fixture = (name: string) =>
  JSON.parse(gunzipSync(readFileSync(join(repoRoot, "packages", "cli", "test", "fixtures", name))).toString("utf8")) as Released;

const folderOf = (name: string): string => {
  const short = name.slice("@tangebricks/".length);
  return ["bricks", "packages"].map((d) => join(repoRoot, d, short)).find((d) => existsSync(join(d, "package.json")))!;
};
const manifestAt = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Manifest & Record<string, Record<string, string> | undefined>;
const isBrick = (name: string) => existsSync(join(folderOf(name), "brick.manifest.json"));

/** The version this repository would publish: a brick's own, and for the platform packages the release after 0.6. */
const newVersion = (name: string): string => {
  const { version } = manifestAt(join(folderOf(name), "package.json"));
  return isBrick(name) || compareSemver(version, "0.7.0") > 0 ? version : "0.7.0";
};

/** A package's files as they would be packed: its workspace ranges name the versions of this repository. */
function newFiles(name: string): Map<string, Buffer> {
  const dir = folderOf(name);
  const pkg = manifestAt(join(dir, "package.json"));
  const packed = (deps: Record<string, string> | undefined) =>
    Object.fromEntries(Object.entries(deps ?? {}).map(([n, r]) => [n, r.startsWith("workspace:") ? `${r === "workspace:^" ? "^" : ""}${newVersion(n)}` : r]));
  const out = new Map([
    [
      "package.json",
      Buffer.from(JSON.stringify({ name, version: newVersion(name), dependencies: packed(pkg.dependencies), peerDependencies: packed(pkg.peerDependencies) })),
    ],
  ]);
  for (const f of ["brick.manifest.json", "CHANGELOG.md"]) if (existsSync(join(dir, f))) out.set(f, readFileSync(join(dir, f)));
  if (existsSync(join(dir, "migrations")))
    for (const f of readdirSync(join(dir, "migrations"))) out.set(`migrations/${f}`, readFileSync(join(dir, "migrations", f)));
  return out;
}

const registryOf = (released: Released): UpgradeRegistry => ({
  latest: (name) => ({ ok: true, value: newVersion(name) }),
  files(name, version) {
    if (version === newVersion(name)) return { ok: true, value: newFiles(name) };
    const old = released.packages[name];
    if (old?.["package.json"]?.version !== version) return { ok: false, problem: `${name}@${version} is not in the fixture` };
    const out = new Map(Object.entries(old).map(([path, value]) => [path, Buffer.from(JSON.stringify(value))]));
    for (const [path, sql] of Object.entries(released.files)) {
      const own = path.split(`_${name.slice("@tangebricks/".length)}__`);
      if (path.startsWith("migrations/") && own.length === 2) out.set(`migrations/${own[1]}`, Buffer.from(sql));
    }
    return { ok: true, value: out };
  },
});

/** Made-up rows, one of each kind a workspace has, as 0.6.0 stores them. */
const ROWS = `
INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES
  ('u_owner','Owner','owner@example.test',0,'2026-11-01T10:00:00.000Z','2026-11-01T10:00:00.000Z'),
  ('u_member','Member','member@example.test',1,'2026-11-01T10:00:00.000Z','2026-11-01T10:00:00.000Z');
INSERT INTO "account" ("id","accountId","providerId","userId","password","accessToken","refreshToken","createdAt","updatedAt") VALUES
  ('a_owner','u_owner','credential','u_owner','a stored password',NULL,NULL,'2026-11-01T10:00:00.000Z','2026-11-01T10:00:00.000Z'),
  ('a_member','4242','github','u_member',NULL,'a token','another token','2026-11-01T10:00:00.000Z','2026-11-01T10:00:00.000Z'),
  ('a_member_again','4242','github','u_member',NULL,'a token','another token','2026-11-01T10:00:00.001Z','2026-11-01T10:00:00.001Z');
INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","userId") VALUES
  ('s_owner','2099-01-01T00:00:00.000Z','a session','2026-11-01T10:00:00.000Z','2026-11-01T10:00:00.000Z','u_owner');
INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws','Acme','u_owner');
INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES ('ws','u_owner','owner','2026-11-01 10:00:00.000'), ('ws','u_member','member','2026-11-02 10:00:00.000');
INSERT INTO mw_invites (token, workspace_id, role, created_by, email) VALUES ('inv_open','ws','owner','u_owner',NULL), ('inv_mailed','ws','member','u_owner','new@example.test');
INSERT INTO key_api_keys (id, workspace_id, key_hash, key_prefix, name, scopes_json, role, created_by, created_at) VALUES
  ('key_1','ws','${"0".repeat(64)}','a prefix','CI','["*"]','admin','u_owner','2026-11-03T10:00:00.000Z');
INSERT INTO rbac_roles (id, workspace_id, name) VALUES ('role_1','ws','billing');
INSERT INTO rbac_permissions (role_id, resource, action) VALUES ('role_1','reports','read');
INSERT INTO rbac_role_assignments (workspace_id, user_id, role_id, member_since) VALUES ('ws','u_member','role_1','2026-11-02 10:00:00.000');
INSERT INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('pro','Pro',100,'month');
INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES ('ws','pro','active','2099-01-01T00:00:00.000Z');
INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, status, refilled) VALUES
  ('ord_paid','ws','u_owner','pro',100,'USD','applied',1), ('ord_open','ws','u_owner','pro',100,'USD','pending',0);
INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES ('ws',99800);
INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES
  ('l_1','ws','system','topup',100000,100000,'plan credits','k_1'), ('l_2','ws','u_member','deduction',-200,99800,'email','k_2');
INSERT INTO pay_checkout_sessions (id, workspace_id, gateway, amount_cents, currency, total_cents, status, checkout_url) VALUES ('cs_1','ws','stripe',1000,'usd',1000,'pending','https://pay.example.test/cs_1');
INSERT INTO ent_tasks (id, workspace_id, title, status, points) VALUES ('t_1','ws','A task','open',3);
INSERT INTO ent_notes (id, workspace_id, title, body) VALUES ('n_1','ws','A note','two
lines');
`;

/** The same for bricks that only the larger app has. */
const MORE_ROWS = `
INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws','Acme','u_owner');
INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES ('ws','u_owner','owner','2026-11-01 10:00:00.000');
INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES ('ws',100000);
INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES ('l_1','ws','system','topup',100000,100000,'top-up','k_1');
INSERT INTO cron_schedules (id, workspace_id, target_url, cron_expression, next_run_at) VALUES
  ('sch_daily','ws','https://example.test/hook','0 9 * * *','2026-12-15T10:00:00.000Z'), ('sch_hourly','ws','https://example.test/hook','0 * * * *','2026-12-15T10:00:00.000Z');
INSERT INTO cron_history (id, schedule_id, workspace_id, scheduled_time, actual_start_time, duration_ms, status) VALUES ('h_1','sch_daily','ws','2026-12-15T09:00:00.000Z','2026-12-15T09:00:01.000Z',12,'success');
INSERT INTO audit_events (id, workspace_id, actor_id, action, target_type, target_id, ip_address) VALUES ('ev_1','ws','u_owner','record.created','tasks','t_1','an address code');
INSERT INTO arm_ip_rules (id, workspace_id, ip_or_cidr, action) VALUES ('rule_1','ws','203.0.113.0/24','block');
INSERT INTO arm_blocked_requests (id, workspace_id, ip_address, path, block_reason) VALUES ('blk_1','ws','203.0.113.7','/api/tasks','ip_block');
INSERT INTO notif_notifications (id, workspace_id, user_id, title, body) VALUES ('no_1','ws','u_owner','Hello','A notification');
INSERT INTO int_connections (id, workspace_id, provider, sealed_credentials) VALUES ('co_1','ws','slack','a sealed value');
INSERT INTO ent_tasks (id, workspace_id, title, status) VALUES ('t_1','ws','A task','open');
INSERT INTO ent_notes (id, workspace_id, title, body) VALUES ('n_1','ws','A note','text');
`;

describe.each([
  { fixtureFile: "app-from-0.6.0.json.gz", packages: 12, notes: "0029_entity__notes.sql", ROWS, filled: 17 },
  { fixtureFile: "app-many-bricks-from-0.6.0.json.gz", packages: 34, notes: "0056_entity__notes.sql", ROWS: MORE_ROWS, filled: 13 },
])("$fixtureFile", ({ fixtureFile, packages, notes, ROWS, filled }) => {
  const released = fixture(fixtureFile);
  const registry = registryOf(released);
  let dir: string;
  let preview: { code: number; out: string };
  let applied: { code: number; out: string };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "px-upgrade-0.6.0-"));
    made.push(dir);
    for (const [path, text] of Object.entries(released.files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    writeFileSync(join(dir, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
    preview = run(dir, [], registry);
    // What a person does: the command the preview ends with, with --apply.
    const flags = [...(/^ {2}npx @tangebricks\/cli@latest upgrade (.*)$/m.exec(preview.out)?.[1] ?? "").matchAll(/--accept-major (\S+)/g)];
    applied = run(dir, ["--apply", ...flags.flatMap((m) => ["--accept-major", m[1]!])], registry);
  });

  const dependencies = () => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies;

  test("the command alone takes an app of 0.6.0 to this version: nothing is held back, and the preview says how", () => {
    expect(preview.code).toBe(0);
    expect(preview.out).not.toContain("held back");
    expect(preview.out).not.toContain("In the way");
    expect(applied.out).not.toContain("held back");
    expect(applied.code).toBe(0);
    // Every package says what changed: a brick from its own CHANGELOG.md, a platform package with the release's notes.
    expect(preview.out).not.toContain("(no CHANGELOG section)");
    expect(preview.out).toContain("0.7.0: what changed: https://github.com/tangebricks/tangebricks/releases/tag/v0.7.0");
    const names = Object.keys(released.packages);
    expect(names).toHaveLength(packages);
    expect(Object.fromEntries(names.map((n) => [n, dependencies()[n]]))).toEqual(Object.fromEntries(names.map((n) => [n, newVersion(n)])));
    // The app's own table keeps its place, and an app of before 0.7 deploys without its migrations unless it is told.
    expect(readFileSync(join(dir, "src", "index.ts"), "utf8")).toContain(`"name": "${notes}"`);
    expect(applied.out).toContain("first run `npx wrangler d1 migrations apply DB --remote`, then deploy");
  });

  test("the migrations it adds run on a database with data and keep every row as it was", () => {
    const db = new DatabaseSync(":memory:");
    const migrations = readdirSync(join(dir, "migrations")).sort();
    const old = Object.keys(released.files)
      .filter((p) => p.startsWith("migrations/"))
      .map((p) => p.slice("migrations/".length))
      .sort();
    // The new ones come after every one the app has, whose text is untouched.
    expect(migrations.slice(0, old.length)).toEqual(old);
    expect(migrations.length).toBeGreaterThan(old.length);
    const apply = (file: string) => db.exec(readFileSync(join(dir, "migrations", file), "utf8"));
    for (const file of old) {
      expect(readFileSync(join(dir, "migrations", file), "utf8")).toBe(released.files[`migrations/${file}`]);
      apply(file);
    }
    db.exec(ROWS);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    // Such a table is read in the order of its key.
    const withoutRowid = new Set((db.prepare("PRAGMA table_list").all() as Array<{ name: string; wr: number }>).filter((l) => l.wr === 1).map((l) => l.name));
    const rows = () =>
      Object.fromEntries(
        tables.map(({ name }) => [
          name,
          db
            .prepare(`SELECT * FROM "${name}"${withoutRowid.has(name) ? "" : " ORDER BY rowid"}`)
            .all()
            .map((row) => ({ ...row })),
        ]),
      );
    const before = rows();
    for (const file of migrations.slice(old.length)) apply(file);
    const after = rows();

    // core-auth 3.0.0 clears the tokens of sign-in providers and keeps one of two copies of the same link; its changelog says so.
    const account = before.account!.filter((row) => row.id !== "a_member_again").map((row) => ({ ...row, accessToken: null, refreshToken: null }));
    for (const [table, was] of Object.entries({ ...before, account })) {
      expect(after[table], table).toHaveLength(was.length);
      was.forEach((row, i) => expect(after[table]![i], table).toMatchObject(row));
    }
    expect(Object.values(before).filter((list) => list.length > 0).length).toBeGreaterThanOrEqual(filled);
    db.close();
  });
});
