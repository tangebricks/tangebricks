// Story 0.12 (R54): the README's "What works today" section is generated from evidence, live evidence carries its run
// date and a stale label, stored live results cannot change without a new run, and release:check guards releases.
// The proof:check end-to-end tamper case lives in proof-check.tamper.node.test.ts (it re-runs verify.ts).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkReadme, extractWhatWorks, loadReadmeInputs, renderWhatWorks } from "../generate-readme.ts";
import {
  INTEGRITY_REL,
  checkLiveIntegrity,
  KNOWN_HAND_EDITS,
  isStale,
  latestReleaseFromChangelog,
  loadLiveRuns,
  readIntegrity,
  readLatestRelease,
  recordLiveIntegrity,
} from "../lib/live-evidence.ts";
import { findUnlabelledLiveEvidence } from "../release-check.ts";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const generateReadmeScript = resolve(repoRoot, "scripts/generate-readme.ts");
const readme = () => readFileSync(join(repoRoot, "README.md"), "utf8").replace(/\r\n/g, "\n");

const temps: string[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "readme-evidence-"));
  temps.push(root);
  cpSync(join(repoRoot, "evidence"), join(root, "evidence"), { recursive: true });
  cpSync(join(repoRoot, "proof", "hypotheses.json"), join(root, "proof", "hypotheses.json"));
  cpSync(join(repoRoot, "README.md"), join(root, "README.md"));
  return root;
}
/** The committed integrity entry of the first pinned hand edit (the October H12 result), wherever it now lives. */
function handEditedEntry(): { path: string; pin: (typeof KNOWN_HAND_EDITS)[number] } {
  const pin = KNOWN_HAND_EDITS[0]!;
  const files = readIntegrity(repoRoot)!.files;
  const path = Object.keys(files).find((rel) => files[rel]!.sha256 === pin.sha256 && files[rel]!.runTimestamp === pin.runTimestamp);
  if (!path) throw new Error(`no integrity entry holds the pinned hand edit first made at ${pin.firstPath}`);
  return { path, pin };
}
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("README generated section (readme:check)", () => {
  it("README_IN_SYNC: the committed README equals the generated section", () => {
    expect(checkReadme(repoRoot)).toEqual([]);
  });

  it("README numbers match verdicts.json", () => {
    const section = extractWhatWorks(readme())!;
    const verdicts = JSON.parse(readFileSync(join(repoRoot, "evidence/verdicts.json"), "utf8")) as {
      verdicts: Record<string, { verdict: string; measured: string }>;
    };
    for (const [id, v] of Object.entries(verdicts.verdicts)) {
      expect(section).toContain(`| ${id} |`);
      const row = section.split("\n").find((l) => l.startsWith(`| ${id} |`))!;
      expect(row).toContain(`| ${v.verdict} | ${v.measured} |`);
    }
  });

  it("README_DRIFT: a hand-edited number in the section fails readme:check and names the section", () => {
    const root = tempRoot();
    const p = join(root, "README.md");
    const text = readFileSync(p, "utf8");
    const tampered = text.replace(/(\d+) cases over/, (_m, n: string) => `${Number(n) + 1} cases over`);
    expect(tampered).not.toBe(text);
    writeFileSync(p, tampered, "utf8");
    const errors = checkReadme(root, repoRoot);
    expect(errors.join("\n")).toContain("What works today");

    const res = spawnSync(process.execPath, [generateReadmeScript, "--check", "--root", root], { cwd: repoRoot, encoding: "utf8" });
    expect(res.status).toBe(1);
    expect(`${res.stdout}\n${res.stderr}`).toContain("What works today");
  });

  it("VERDICT_CHANGE: verdicts.json changes and the README is not regenerated, so the check fails", () => {
    const root = tempRoot();
    const vp = join(root, "evidence/verdicts.json");
    const data = JSON.parse(readFileSync(vp, "utf8"));
    data.verdicts.H1.measured = "119 lines";
    writeFileSync(vp, JSON.stringify(data, null, 2), "utf8");
    expect(checkReadme(root, repoRoot).length).toBeGreaterThan(0);
  });

  it("HAND_EDIT_NOTE: a live row carries the hand-edit note exactly while its current result is a pinned hand-edited file", () => {
    // the committed H12 result is a fresh run (story 6.16): its row carries no hand-edit note
    const h12Row = (section: string) => section.split("\n").find((l) => l.startsWith("| H12 | H12, whole hypothesis |"))!;
    expect(h12Row(extractWhatWorks(readme())!)).not.toContain("hand-edited");
    // put the October hand-edited result back as the current one: the pinned label follows its content to this path
    const root = tempRoot();
    const hand = handEditedEntry();
    cpSync(join(root, hand.path), join(root, "evidence/deployed/h12-result.json"));
    const p = join(root, INTEGRITY_REL);
    const data = JSON.parse(readFileSync(p, "utf8"));
    data.files["evidence/deployed/h12-result.json"] = { sha256: hand.pin.sha256, runTimestamp: hand.pin.runTimestamp, status: "recorded" };
    writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
    expect(checkLiveIntegrity(root).some((e) => e.includes("LIVE_LABEL_CHANGED") && e.includes("evidence/deployed/h12-result.json"))).toBe(true);
    const rec = recordLiveIntegrity(root);
    expect(rec.ok).toBe(true);
    expect(rec.relabelled).toEqual(["evidence/deployed/h12-result.json"]);
    expect(checkLiveIntegrity(root)).toEqual([]);
    expect(h12Row(renderWhatWorks(loadReadmeInputs(root)))).toContain(`**hand-edited, unverified**: ${hand.pin.note}`);
  });

  it("lists every quarantined brick from brick-tiers.json", () => {
    const tiers = JSON.parse(readFileSync(join(repoRoot, "evidence/brick-tiers.json"), "utf8")) as {
      bricks: Array<{ id: string; reason?: string }>;
    };
    const quarantined = tiers.bricks.filter((b) => (b.reason ?? "").startsWith("QUARANTINED")).map((b) => b.id);
    expect(quarantined.length).toBeGreaterThan(0);
    const section = extractWhatWorks(readme())!;
    for (const id of quarantined) expect(section).toContain(`- \`${id}\`:`);
  });

  it("WRONG_CLAIMS: none of the seven recon §4 claims remains in the README", () => {
    const text = readme();
    const banned: RegExp[] = [
      /\b107[- ]lines?\b/i, // validator line count (actual 114)
      /14\.1\s*%/, // H9 ratio
      /[≤<]\s*40\s*%|\\le\$?\s*40\s*%/, // H9 pass threshold stated as 40%
      /\b4 (deterministic |MCP )?(MCP )?tools\b/i, // "4 MCP tools"
      /double-entry/i, // the ledger is single-entry
      /default (payment )?gateway is a fake/i, // since 0.9 there is no default gateway (503 NOT_CONFIGURED)
      /packages\/credit-wallet/, // the wallet lives in bricks/
      /843\.5\s*KiB/i, // the MCP Worker bundle, not the project
      /thresholds?[^.\n]*before[^.\n]*(code|implemented)/i, // "thresholds before code" is false for H0–H3
    ];
    for (const pattern of banned) expect(pattern.test(text), `README still matches ${pattern}`).toBe(false);
  });

  it("names the project Tangebricks, links SECURITY.md, CONTRIBUTING.md and the threat model, and states pre-1.0 status", () => {
    const text = readme();
    // The title is either a Markdown heading or the centred <h1> holding the lockup, whose alt text is the name.
    expect(text).toMatch(/^# Tangebricks|<h1[^>]*>\s*<picture>[\s\S]*?alt="Tangebricks"[\s\S]*?<\/h1>/m);
    expect(text).toContain("](SECURITY.md)");
    expect(text).toContain("](CONTRIBUTING.md)");
    expect(text).toContain("](docs/threat-model.md)");
    expect(text).toMatch(/pre-1\.0/);
    expect(text).toMatch(/not production-ready/i);
    expect(text).toMatch(/Apache-2\.0/);
  });
});

describe("live evidence staleness (STALE_LABEL)", () => {
  const run = "2026-10-21T03:23:00.872Z";

  it("is stale when the run started before the newest released version's date, current otherwise", () => {
    expect(isStale(run, "2026-11-21")).toBe(true);
    expect(isStale(run, "2026-10-21")).toBe(false);
    expect(isStale(run, undefined)).toBe(false);
    expect(isStale(undefined, undefined)).toBe(true);
  });

  it("reads the reference release from CHANGELOG.md (newest dated version, Unreleased skipped)", () => {
    const text = ["## [Unreleased]", "", "## [0.3.0] - 2026-12-05", "", "## [0.1.0] - 2026-11-21", ""].join("\n");
    expect(latestReleaseFromChangelog(text)).toEqual({ version: "0.3.0", date: "2026-12-05" });
    expect(latestReleaseFromChangelog("## [Unreleased]\n")).toBeUndefined();
    expect(readLatestRelease(repoRoot, repoRoot)).toEqual({ version: "0.6.0", date: "2026-12-15" });
  });

  it("the generated section depends on committed files only: same inputs, same output", () => {
    expect(renderWhatWorks(loadReadmeInputs(repoRoot))).toBe(renderWhatWorks(loadReadmeInputs(repoRoot)));
  });

  it("the README shows 'stale (run YYYY-MM-DD)' for stale runs and 'current' for fresh ones", () => {
    const inputs = loadReadmeInputs(repoRoot);
    // derived from the committed H10 run, so a later re-run does not need this test edited
    const h10 = loadLiveRuns(repoRoot).find((r) => r.key === "H10")!;
    const dayAfter = new Date(Date.parse(`${h10.runDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const stale = renderWhatWorks({ ...inputs, release: { version: "9.9.9", date: dayAfter } });
    expect(stale).toContain(`| H10 | H10, whole hypothesis | ${h10.runTimestamp} | **stale (run ${h10.runDate})** |`);
    const fresh = renderWhatWorks({ ...inputs, release: { version: "0.0.1", date: "2026-10-01" } });
    expect(fresh).toContain(`| H10 | H10, whole hypothesis | ${h10.runTimestamp} | current (run ${h10.runDate}) |`);
    expect(fresh).not.toContain("stale (run");
  });
});

describe("live evidence integrity (evidence/deployed/integrity.json)", () => {
  it("passes on the committed evidence; every pinned hand-edited file is labelled wherever it now lives, and the fresh H12 run is not", () => {
    expect(checkLiveIntegrity(repoRoot)).toEqual([]);
    const files = readIntegrity(repoRoot)!.files;
    for (const pin of KNOWN_HAND_EDITS) {
      const found = Object.values(files).filter((e) => e.sha256 === pin.sha256 && e.runTimestamp === pin.runTimestamp);
      expect(found.length, pin.firstPath).toBeGreaterThan(0);
      for (const e of found) expect(e).toMatchObject({ status: "hand-edited, unverified", note: pin.note });
    }
    // story 6.16: H12 was re-run live, so the current result is a plain recorded run
    expect(files["evidence/deployed/h12-result.json"]).toMatchObject({ status: "recorded" });
    expect(files["evidence/deployed/h12-result.json"]!.note).toBeUndefined();
  });

  it("LIVE_TAMPER: a changed byte with the same run timestamp fails, naming the file", () => {
    const root = tempRoot();
    const p = join(root, "evidence/deployed/h10-result.json");
    const text = readFileSync(p, "utf8");
    const tampered = text.replace(/"secondsToCorrectAnswer": ([\d.]+)/, (_m, n: string) => `"secondsToCorrectAnswer": ${(Number(n) + 0.001).toFixed(3)}`);
    expect(tampered).not.toBe(text);
    writeFileSync(p, tampered, "utf8");
    const errors = checkLiveIntegrity(root);
    expect(errors.some((e) => e.includes("LIVE_TAMPER") && e.includes("evidence/deployed/h10-result.json"))).toBe(true);
    // record-live refuses to record an edit as a run, and writes nothing
    const before = readFileSync(join(root, INTEGRITY_REL), "utf8");
    const rec = recordLiveIntegrity(root);
    expect(rec.ok).toBe(false);
    expect(readFileSync(join(root, INTEGRITY_REL), "utf8")).toBe(before);
  });

  it("LIVE_RERUN: a new result with a new timestamp fails until recorded with evidence:record-live, then passes", () => {
    const root = tempRoot();
    const p = join(root, "evidence/deployed/h11-result.json");
    const data = JSON.parse(readFileSync(p, "utf8"));
    // a re-run one hour after the recorded one (a later timestamp than any refresh has written)
    const rerunAt = new Date(Date.parse(data.commandStartedAt) + 3_600_000).toISOString();
    data.commandStartedAt = rerunAt;
    data.finishedAt = new Date(Date.parse(rerunAt) + 60_000).toISOString();
    writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    expect(checkLiveIntegrity(root).join("\n")).toContain("LIVE_UNRECORDED_RUN");

    const res = spawnSync(process.execPath, [resolve(repoRoot, "scripts/record-live-evidence.ts"), "--root", root], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(checkLiveIntegrity(root)).toEqual([]);
    const entry = readIntegrity(root)!.files["evidence/deployed/h11-result.json"]!;
    expect(entry.runTimestamp).toBe(rerunAt);
    expect(entry.status).toBe("recorded");
  });

  it("INTEGRITY_UNREADABLE: a malformed integrity.json is reported, not thrown, and record-live refuses it", () => {
    const root = tempRoot();
    writeFileSync(join(root, INTEGRITY_REL), "{ not json", "utf8");
    const errors = checkLiveIntegrity(root);
    expect(errors.some((e) => e.startsWith("INTEGRITY_UNREADABLE"))).toBe(true);
    expect(recordLiveIntegrity(root).ok).toBe(false);
    // the README check does not crash either; it reports the section as out of date
    expect(() => checkReadme(root, repoRoot)).not.toThrow();
  });

  it("LIVE_LABEL_CHANGED: dropping a pinned hand-edit status or note fails, wherever the file lives", () => {
    const hand = handEditedEntry();
    expect(hand.pin.note).toBe("result file edited by hand on 2026-10-28 (commit 8f83415) without a re-run");
    for (const mutate of [
      (e: Record<string, unknown>) => {
        e.status = "recorded";
      },
      (e: Record<string, unknown>) => {
        delete e.note;
      },
    ]) {
      const root = tempRoot();
      const p = join(root, INTEGRITY_REL);
      const data = JSON.parse(readFileSync(p, "utf8"));
      mutate(data.files[hand.path]);
      writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
      const errors = checkLiveIntegrity(root);
      expect(errors.some((e) => e.includes("LIVE_LABEL_CHANGED") && e.includes(hand.path))).toBe(true);
    }
  });

  it("LIVE_LABEL_CHANGED: a fresh run carrying an old hand-edit label fails too", () => {
    const root = tempRoot();
    const p = join(root, INTEGRITY_REL);
    const data = JSON.parse(readFileSync(p, "utf8"));
    Object.assign(data.files["evidence/deployed/h12-result.json"], { status: "hand-edited, unverified", note: handEditedEntry().pin.note });
    writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
    expect(checkLiveIntegrity(root).some((e) => e.includes("LIVE_LABEL_CHANGED") && e.includes("evidence/deployed/h12-result.json"))).toBe(true);
  });

  it("UNTRACKED_LIVE: a live result file with no integrity entry fails", () => {
    const root = tempRoot();
    writeFileSync(
      join(root, "evidence/deployed/h13-result.json"),
      `${JSON.stringify({ schema: 1, commandStartedAt: "2026-11-22T00:00:00.000Z" }, null, 2)}\n`,
      "utf8",
    );
    const errors = checkLiveIntegrity(root);
    expect(errors.some((e) => e.includes("UNTRACKED_LIVE") && e.includes("evidence/deployed/h13-result.json"))).toBe(true);
  });
});

describe("release:check", () => {
  it("passes on the committed README for a release cut after the live runs (all labelled stale)", () => {
    const problems = findUnlabelledLiveEvidence(readme(), loadLiveRuns(repoRoot), "2026-11-21T00:00:00Z");
    expect(problems).toEqual([]);
  });

  it("fails when live evidence predates the release commit and is not labelled stale", () => {
    const unlabelled = readme().replace(/\*\*stale \(run (\d{4}-\d{2}-\d{2})\)\*\*/g, "current (run $1)");
    const cutoff = "2026-11-21T00:00:00Z";
    const older = loadLiveRuns(repoRoot).filter((r) => r.runTimestamp !== undefined && Date.parse(r.runTimestamp) < Date.parse(cutoff));
    expect(older.length).toBeGreaterThan(0);
    const problems = findUnlabelledLiveEvidence(unlabelled, loadLiveRuns(repoRoot), cutoff);
    expect(problems.length).toBe(older.length);
    for (const run of older) expect(problems.join("\n")).toContain(run.key);
  });

  it("looks only at the Live evidence table: removing the label there fails even though the hypotheses table keeps it", () => {
    const text = readme();
    const lines = text.split("\n");
    // any run labelled stale in the Live evidence table (H9's deployed half at the time of writing)
    const run = loadLiveRuns(repoRoot).find((r) => lines.some((l) => l.startsWith(`| ${r.key} | `) && l.includes(`**stale (run ${r.runDate})**`)))!;
    expect(run).toBeDefined();
    const liveRow = lines.find((l) => l.startsWith(`| ${run.key} | `) && l.includes(`**stale (run ${run.runDate})**`))!;
    const unlabelled = text.replace(liveRow, liveRow.replace(`**stale (run ${run.runDate})**`, `current (run ${run.runDate})`));
    const hypKey = run.key.split(" ")[0]!;
    const hypRow = unlabelled
      .split("\n")
      .find((l) => l.startsWith(`| ${hypKey} | `) && l !== liveRow.replace(`**stale (run ${run.runDate})**`, `current (run ${run.runDate})`))!;
    expect(hypRow).toContain(`stale (run ${run.runDate})`);
    const problems = findUnlabelledLiveEvidence(unlabelled, loadLiveRuns(repoRoot), `${readLatestRelease(repoRoot, repoRoot)!.date}T00:00:00Z`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(run.key);
  });

  it("uses the README's predicate: a run from the release day itself is current, an older unlabelled one fails (story 6.7)", () => {
    const runs = loadLiveRuns(repoRoot).filter((r) => r.runTimestamp !== undefined);
    const newest = runs.reduce((a, b) => (Date.parse(a.runTimestamp!) >= Date.parse(b.runTimestamp!) ? a : b));
    const unlabelled = readme().replace(/\*\*stale \(run (\d{4}-\d{2}-\d{2})\)\*\*/g, "current (run $1)");
    // released on the newest run's day, hours after it started: not stale, so no label is needed
    const problems = findUnlabelledLiveEvidence(unlabelled, runs, newest.runDate);
    expect(problems.join("\n")).not.toContain(`${newest.key} (`);
    const older = runs.filter((r) => r.runDate < newest.runDate);
    expect(older.length).toBeGreaterThan(0);
    expect(problems).toHaveLength(older.length);
  });

  it("ignores live runs newer than the release commit", () => {
    const unlabelled = readme().replace(/\*\*stale \(run (\d{4}-\d{2}-\d{2})\)\*\*/g, "current (run $1)");
    expect(findUnlabelledLiveEvidence(unlabelled, loadLiveRuns(repoRoot), "2026-10-01T00:00:00Z")).toEqual([]);
  });

  it("the CLI passes for the newest released version's tag, the release the README labels staleness against", () => {
    // release:check runs when a release is tagged (story 0.13). At an untagged HEAD, a live run newer than the last release
    // but older than HEAD is rightly "current" in the README, so the CLI is checked against the release the README refers to.
    const release = readLatestRelease(repoRoot, repoRoot)!;
    // Story 4.5: pushing a release tag publishes to npm, so the release PR is reviewed before its tag is pushed. Until
    // then, check the commit that added the release's catalog snapshot (the commit the tag will point at).
    const tag = `v${release.version}`;
    const tagged = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: repoRoot, encoding: "utf8" }).status === 0;
    const ref = tagged ? tag : spawnSync("git", ["log", "-1", "--format=%H", "--", `releases/${tag}.json`], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
    expect(ref, `neither the tag ${tag} nor a commit adding releases/${tag}.json`).not.toBe("");
    const res = spawnSync(process.execPath, [resolve(repoRoot, "scripts/release-check.ts"), "--ref", ref], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });
});
