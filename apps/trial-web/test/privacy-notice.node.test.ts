// The privacy notice says how long things are kept. These are the backend's own numbers: change one and this fails, so the
// notice is changed with it.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { FAILED, PRIVACY, REFUSED, WORKER } from "../src/copy.ts";
import { TERMS, TERMS_VERSION } from "../src/legal.ts";
import { TRIAL_TERMS_VERSION } from "../../trial-api/src/env.ts";

const source = (name: string) => readFileSync(new URL(`../../trial-api/${name}`, import.meta.url), "utf8");
const says = (what: string) => PRIVACY.find(([title]) => title === what)![1];

it("the times in the notice are the backend's", () => {
  const gate = source("src/gate-do.ts");
  expect(gate).toContain("const HOUR_MS = 3_600_000;");
  expect(gate).toContain('"DELETE FROM slots WHERE at <= ?", now - HOUR_MS');
  expect(says("Your network address")).toContain("about an hour");
  expect(gate).toContain("const ACCEPTANCE_KEPT_MS = 90 * 24 * HOUR_MS;");
  expect(says("Your acceptance")).toContain("90 days");
  const trial = source("src/trial-do.ts");
  expect(trial).toContain("const ENDED_KEPT_MS = 60 * 60_000;");
  expect(says("How the setup went")).toContain("until an hour after the trial ends");
  expect(source("src/deploy-template.ts")).toContain("now + HOUR_MS)");
  expect(says("The way into your app")).toContain("60 minutes at most");
});

it("the backend stores what the notice lists, and nothing more", () => {
  const gate = source("src/gate-do.ts");
  expect(gate.match(/CREATE TABLE IF NOT EXISTS [^"]+/g)).toEqual([
    "CREATE TABLE IF NOT EXISTS slots (at INTEGER NOT NULL, address TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS acceptances (trial TEXT PRIMARY KEY, at INTEGER NOT NULL, terms_of_service TEXT NOT NULL, privacy_policy TEXT NOT NULL, trial_terms TEXT NOT NULL)",
  ]);
  expect(says("Your acceptance")).toContain("our terms and Cloudflare's documents");
  const stored = /interface Stored \{([\s\S]*?)\n\}/.exec(source("src/trial-do.ts"))![1]!;
  expect([...stored.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1])).toEqual(["phase", "template", "createdAt", "steps", "error", "expiresAt", "sealed"]);
  // Request logs would hold the session key, which the notice says is never stored.
  expect(source("wrangler.jsonc")).toContain('"invocation_logs": false');
});

it("every way a trial can fail has its own words", () => {
  const messages = /const MESSAGES[^{]*\{([\s\S]*?)\n\};/.exec(source("src/trial-do.ts"))![1]!;
  const codes = [...messages.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]!);
  expect(codes.length).toBeGreaterThan(3);
  expect(Object.keys(FAILED).sort()).toEqual(codes.sort());
  for (const code of ["address_limit", "hourly_limit", "bot_check_failed", "terms_changed"]) {
    expect(source("src/worker.ts")).toContain(`  ${code}: [`);
    expect(REFUSED[code]).toBeDefined();
  }
});

it("the terms and the backend name the same version, and the same hour", () => {
  expect(TERMS_VERSION).toBe(TRIAL_TERMS_VERSION);
  expect(TERMS.find(([title]) => title === "What you get")![1]).toContain("up to 60 minutes");
});

it("the address is given up after the five minutes the page names", () => {
  expect(source("src/deploy-template.ts")).toContain("readyWithinMs: 300_000");
  expect(FAILED.address_not_ready!.text).toContain("five minutes");
});

it("the commands name the Worker a trial makes", () => {
  expect(source("src/deploy-template.ts")).toMatch(new RegExp(`APP = "${WORKER}"`));
});
