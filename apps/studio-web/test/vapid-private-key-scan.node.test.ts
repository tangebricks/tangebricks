// Story 12.3 (epic R8): no VAPID private key value is in the studio-web production bundle or in the repository.
//
// The bundle: a production `vite build` (in memory) made while the build's environment holds a fresh private key under
// every name Vite could expose (VAPID_PRIVATE_KEY and VITE_VAPID_PRIVATE_KEY) carries neither that value nor the
// variable's name. The repository: no tracked file assigns VAPID_PRIVATE_KEY a value (the keys are made per run, the
// owner's real one is a wrangler secret), and Studio's wrangler.jsonc names it only in comments. The key-making script
// refuses to write a pair inside the repository.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { build } from "vite";
import type { Rolldown } from "vite";
import { describe, expect, it } from "vitest";
import { generateVapidPair } from "../../../scripts/lib/vapid-pair.ts";
import { refusal, vapidKeyId, within } from "../../../scripts/vapid-keys.ts";

const studioWebRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(studioWebRoot, "..", "..");

/** A value assigned to VAPID_PRIVATE_KEY: `VAPID_PRIVATE_KEY=...`, `VAPID_PRIVATE_KEY: "..."`, `"VAPID_PRIVATE_KEY": "..."`. */
const ASSIGNED = /VAPID_PRIVATE_KEY["']?\s*[:=]\s*["'`]?([A-Za-z0-9_+/-]{32,})/g;
/** A key-shaped value under a JSON or object `privateKey` (the shape the key script once wrote to vapid.json). */
const PRIVATE_KEY_FIELD = /["']?privateKey["']?\s*:\s*["'`]([A-Za-z0-9_+/-]{32,}=*)["'`]/g;
/** The files the key script writes: never committed. */
const KEY_FILES = new Set(["vapid.json", "vapid-private-key.txt"]);

describe("the VAPID private key", () => {
  it("is not in the studio-web production bundle, even when the build's environment holds one", async () => {
    const { privateKey } = await generateVapidPair();
    const saved = { NODE_ENV: process.env.NODE_ENV, a: process.env.VAPID_PRIVATE_KEY, b: process.env.VITE_VAPID_PRIVATE_KEY };
    process.env.NODE_ENV = "production";
    process.env.VAPID_PRIVATE_KEY = privateKey;
    process.env.VITE_VAPID_PRIVATE_KEY = privateKey;
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build({
        root: studioWebRoot,
        configFile: resolve(studioWebRoot, "vite.config.ts"),
        mode: "production",
        logLevel: "silent",
        build: { write: false },
      });
    } finally {
      for (const [name, value] of [
        ["NODE_ENV", saved.NODE_ENV],
        ["VAPID_PRIVATE_KEY", saved.a],
        ["VITE_VAPID_PRIVATE_KEY", saved.b],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const files = ((Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[]).flatMap((o) => o.output);
    expect(files.length).toBeGreaterThan(0);
    const standard = privateKey.replace(/-/g, "+").replace(/_/g, "/");
    for (const file of files) {
      const text = file.type === "chunk" ? file.code : typeof file.source === "string" ? file.source : Buffer.from(file.source).toString("latin1");
      expect(text, file.fileName).not.toContain(privateKey);
      expect(text, file.fileName).not.toContain(standard);
      expect(text, file.fileName).not.toContain("VAPID_PRIVATE_KEY");
    }
  }, 240_000);

  it("is in no tracked file (no VAPID_PRIVATE_KEY or privateKey value, no key file), and wrangler.jsonc names it only in comments", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter((f) => f && !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pack|wasm|zip|gz)$/i.test(f));
    const hits: string[] = [];
    for (const file of tracked) {
      let text: string;
      try {
        text = readFileSync(join(repoRoot, file), "utf8");
      } catch {
        continue;
      }
      if (KEY_FILES.has(basename(file))) hits.push(`${file}: a key file the script writes`);
      if (text.includes("VAPID_PRIVATE_KEY")) for (const match of text.matchAll(ASSIGNED)) hits.push(`${file}: ${match[0].slice(0, 40)}`);
      if (text.includes("privateKey")) for (const match of text.matchAll(PRIVATE_KEY_FIELD)) hits.push(`${file}: ${match[0].slice(0, 30)}`);
    }
    expect(hits).toEqual([]);
    const wrangler = readFileSync(join(repoRoot, "apps/studio-api/wrangler.jsonc"), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"));
    expect(wrangler.join("\n")).not.toContain("VAPID_PRIVATE_KEY");
  });

  it("the key-making script writes the private key only to its own file, prints only the public key and key id, and never overwrites a pair", async () => {
    const outside = mkdtempSync(join(tmpdir(), "vapid-"));
    try {
      const inside = run(join(repoRoot, "out", "vapid-should-not-exist"));
      expect(inside.status).toBe(2);
      expect(inside.stderr).toContain("inside the repository");
      const made = run(outside);
      expect(made.status, made.stderr).toBe(0);
      const privateKey = readFileSync(join(outside, "vapid-private-key.txt"), "utf8");
      expect(privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const saved = JSON.parse(readFileSync(join(outside, "vapid.json"), "utf8")) as Record<string, string>;
      expect(Object.keys(saved).sort()).toEqual(["createdAt", "keyId", "publicKey"]);
      expect(saved.keyId).toBe(vapidKeyId(saved.publicKey!));
      expect(JSON.stringify(saved)).not.toContain(privateKey.slice(0, 16));
      expect(made.stdout).toContain(`VAPID_PUBLIC_KEY=${saved.publicKey}`);
      expect(made.stdout).toContain(`Key id: ${saved.keyId}`);
      expect(`${made.stdout}${made.stderr}`).not.toContain(privateKey.slice(0, 16));
      const again = run(outside);
      expect(again.status).toBe(2);
      expect(again.stderr).toContain("already holds a VAPID pair");
      expect(readFileSync(join(outside, "vapid-private-key.txt"), "utf8")).toBe(privateKey);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

const run = (dir: string) => spawnSync(process.execPath, [join(repoRoot, "scripts/vapid-keys.ts"), "--state-dir", dir], { cwd: repoRoot, encoding: "utf8" });

describe("the key-making script refuses every way into a checkout", () => {
  it("a path that doesn't exist yet but leads through a link (a junction) into the repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "vapid-link-"));
    const name = `vapid-through-link-${process.pid}`;
    try {
      symlinkSync(repoRoot, join(outside, "link"), "junction");
      const made = run(join(outside, "link", name));
      expect(made.status).toBe(2);
      expect(made.stderr).toContain("inside the repository");
      expect(existsSync(join(repoRoot, name))).toBe(false);
    } finally {
      rmSync(join(repoRoot, name), { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a path through a link that leads nowhere", () => {
    const outside = mkdtempSync(join(tmpdir(), "vapid-dangle-"));
    try {
      symlinkSync(join(outside, "nowhere"), join(outside, "dangling"), "junction");
      expect(refusal(join(outside, "dangling", "keys"))).toMatch(/can't be resolved/);
      expect(run(join(outside, "dangling", "keys")).status).toBe(2);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a folder named ..something inside the repository is inside it; a sibling of the repository is not", () => {
    expect(within(join(repoRoot, "..keys"), repoRoot)).toBe(true);
    expect(refusal(join(repoRoot, "out", "..vapid-keys"))).toContain("inside the repository");
    expect(within(join(dirname(repoRoot), "keys"), repoRoot)).toBe(false);
    expect(within(`${repoRoot}-keys`, repoRoot)).toBe(false);
  });

  it.runIf(process.platform === "win32")("on Windows, the repository's path in another case is still the repository", () => {
    expect(refusal(join(repoRoot.toUpperCase(), "out", "x"))).toContain("inside the repository");
    expect(refusal(join(repoRoot.toLowerCase(), "out", "x"))).toContain("inside the repository");
  });

  it("another git checkout (a .git folder, or a worktree's .git file) or another copy of the repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "vapid-checkouts-"));
    try {
      mkdirSync(join(outside, "clone", ".git"), { recursive: true });
      mkdirSync(join(outside, "worktree"), { recursive: true });
      writeFileSync(join(outside, "worktree", ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
      mkdirSync(join(outside, "copy"), { recursive: true });
      writeFileSync(join(outside, "copy", "package.json"), readFileSync(join(repoRoot, "package.json")));
      expect(refusal(join(outside, "clone", "deep", "keys"))).toContain("inside a git checkout");
      expect(refusal(join(outside, "worktree", "keys"))).toContain("inside a git checkout");
      expect(refusal(join(outside, "copy", "keys"))).toContain("another copy of the repository");
      expect(run(join(outside, "worktree", "keys")).status).toBe(2);
      expect(existsSync(join(outside, "worktree", "keys"))).toBe(false);
      expect(refusal(join(outside, "plain", "keys"))).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
