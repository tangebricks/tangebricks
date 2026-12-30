// Story 4.6: the brick reference pages (docs/bricks/) are generated from manifests and evidence, and docs:bricks:check
// fails on a stale, missing or extra page. Each case copies only what the generator reads into a temp root.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkBrickDocs,
  loadBrickDocsInputs,
  mapFuzzRoutesToBricks,
  ownerOfRoute,
  renderBrickDocs,
  renderBrickPage,
  writeBrickDocs,
} from "../generate-brick-docs.ts";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const script = resolve(repoRoot, "scripts/generate-brick-docs.ts");
const KNOWN_REL = "packages/assembler/test/attack-suite.known-failures.json";

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "brick-docs-"));
  temps.push(root);
  cpSync(join(repoRoot, "evidence"), join(root, "evidence"), { recursive: true });
  cpSync(join(repoRoot, "docs/bricks"), join(root, "docs/bricks"), { recursive: true });
  mkdirSync(join(root, "packages/assembler/test"), { recursive: true });
  cpSync(join(repoRoot, KNOWN_REL), join(root, KNOWN_REL));
  for (const id of readdirSync(join(repoRoot, "bricks"))) {
    for (const f of ["brick.manifest.json", "README.md"]) {
      const src = join(repoRoot, "bricks", id, f);
      if (!existsSync(src)) continue;
      mkdirSync(join(root, "bricks", id), { recursive: true });
      cpSync(src, join(root, "bricks", id, f));
    }
  }
  return root;
}

function runCheck(root: string) {
  const res = spawnSync(process.execPath, [script, "--check", "--root", root], { cwd: repoRoot, encoding: "utf8" });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
}

const page = (root: string, id: string) => readFileSync(join(root, "docs/bricks", `${id}.md`), "utf8").replace(/\r\n/g, "\n");
const published = () => loadBrickDocsInputs(repoRoot).published;

describe("brick reference pages (story 4.6)", () => {
  it("CURRENT: the committed pages match the generator, one per production- and beta-tier brick plus the index", () => {
    expect(checkBrickDocs(repoRoot)).toEqual([]);
    const tiers = JSON.parse(readFileSync(join(repoRoot, "evidence/brick-tiers.json"), "utf8")) as { bricks: Array<{ id: string; tier: string }> };
    const expected = tiers.bricks.filter((b) => b.tier === "production" || b.tier === "beta").map((b) => `${b.id}.md`);
    const files = readdirSync(join(repoRoot, "docs/bricks")).filter((f) => f.endsWith(".md"));
    expect(files.sort()).toEqual([...expected, "README.md"].sort());
    for (const b of tiers.bricks.filter((x) => x.tier === "experimental")) expect(files).not.toContain(`${b.id}.md`);
    const index = readFileSync(join(repoRoot, "docs/bricks/README.md"), "utf8");
    for (const id of expected) {
      const text = page(repoRoot, id.replace(/\.md$/, ""));
      expect(text).toMatch(/- Tier: \*\*(production|beta)\*\*/);
      expect(text).toContain("Cross-tenant attack suite: ");
      expect(text).toContain("Generated from `bricks/");
      expect(index).toContain(`](${id})`);
    }
  });

  it("CURRENT: --check exits 0 on an untouched copy", () => {
    const root = tempRoot();
    expect(runCheck(root).status).toBe(0);
  });

  it("STALE: a hand edit fails --check, naming the page and its first differing line", () => {
    const root = tempRoot();
    const p = join(root, "docs/bricks/core-auth.md");
    writeFileSync(p, readFileSync(p, "utf8").replace("- Blockers: none.", "- Blockers: none at all."), "utf8");
    const res = runCheck(root);
    expect(res.status).toBe(1);
    expect(res.out).toContain("docs/bricks/core-auth.md");
    expect(res.out).toMatch(/first difference at line \d+/);
    expect(res.out).toContain("none at all");
  });

  it("STALE: a CRLF copy of a current page still passes", () => {
    const root = tempRoot();
    const p = join(root, "docs/bricks/audit-trail.md");
    writeFileSync(p, readFileSync(p, "utf8").replace(/\n/g, "\r\n"), "utf8");
    expect(checkBrickDocs(root, repoRoot)).toEqual([]);
  });

  it("STALE: a manifest change without regenerating fails the check", () => {
    const root = tempRoot();
    const mp = join(root, "bricks/audit-trail/brick.manifest.json");
    const m = JSON.parse(readFileSync(mp, "utf8"));
    m.version = "99.0.0";
    writeFileSync(mp, JSON.stringify(m, null, 2), "utf8");
    const errors = checkBrickDocs(root, repoRoot);
    expect(errors.join("\n")).toContain("docs/bricks/audit-trail.md");
    writeBrickDocs(root, repoRoot);
    expect(page(root, "audit-trail")).toContain("version 99.0.0");
    expect(checkBrickDocs(root, repoRoot)).toEqual([]);
  });

  it("MISSING_EXTRA: a missing page and a page for an unpublished brick fail; generate writes one and deletes the other", () => {
    const root = tempRoot();
    rmSync(join(root, "docs/bricks/rbac-policy.md"));
    writeFileSync(join(root, "docs/bricks/oauth-server.md"), "# oauth server\n", "utf8");
    const res = runCheck(root);
    expect(res.status).toBe(1);
    expect(res.out).toContain("docs/bricks/rbac-policy.md is missing");
    expect(res.out).toContain("docs/bricks/oauth-server.md is not a published brick's page");
    const changed = writeBrickDocs(root, repoRoot);
    expect(changed.sort()).toEqual(["oauth-server.md", "rbac-policy.md"]);
    expect(existsSync(join(root, "docs/bricks/rbac-policy.md"))).toBe(true);
    expect(existsSync(join(root, "docs/bricks/oauth-server.md"))).toBe(false);
    expect(runCheck(root).status).toBe(0);
  });

  it("NO_README: a brick without a README takes its summary from ui.summary", () => {
    const root = tempRoot();
    rmSync(join(root, "bricks/feature-flags/README.md"));
    const inputs = loadBrickDocsInputs(root, repoRoot);
    const brick = inputs.published.find((b) => b.id === "feature-flags")!;
    const text = renderBrickPage(brick, inputs);
    const summary = inputs.manifests.get("feature-flags")!.ui!.summary!;
    expect(text).toContain(`> ${summary}`);
    expect(text).toContain("This brick has no README");
    expect(text).not.toContain("bricks/feature-flags/README.md");
  });

  it("NO_ROUTES: a brick that mounts no routes says so, and its attack-test line says not applicable", () => {
    const inputs = loadBrickDocsInputs(repoRoot);
    const noRoutes = inputs.published.filter((b) => {
      const m = inputs.manifests.get(b.id)!;
      return (m.httpRoutes ?? []).length === 0 && (m.worker?.routes ?? []).length === 0;
    });
    expect(noRoutes.length).toBeGreaterThan(0);
    for (const b of noRoutes) {
      const text = renderBrickPage(b, inputs);
      expect(text).toContain("No HTTP routes.");
      expect(text).toContain("Cross-tenant attack suite: not applicable (no HTTP routes).");
    }
  });

  it("FUZZ_FAILURE: failures and known failures show on the page and in the index, with which are known", () => {
    const root = tempRoot();
    const fp = join(root, "evidence/cross-tenant-fuzz.json");
    const fuzz = JSON.parse(readFileSync(fp, "utf8"));
    const roles = fuzz.routes.find((r: { method: string; route: string }) => r.method === "GET" && r.route === "/api/roles");
    const check = fuzz.routes.find((r: { method: string; route: string }) => r.method === "GET" && r.route === "/api/policies/check");
    roles.failures = ["[HEADER_B] GET /api/roles answered 200 for workspace B"];
    check.failures = ["[QUERY_B] GET /api/policies/check leaked B"];
    writeFileSync(fp, JSON.stringify(fuzz, null, 2), "utf8");
    const kp = join(root, KNOWN_REL);
    const known = JSON.parse(readFileSync(kp, "utf8"));
    known.entries = [{ route: "/api/policies/check", method: "GET", attack: "QUERY_B", story: "9.99", reason: "test" }];
    writeFileSync(kp, JSON.stringify(known, null, 2), "utf8");

    const files = renderBrickDocs(loadBrickDocsInputs(root, repoRoot));
    const text = files.get("rbac-policy.md")!;
    expect(text).toContain("1 failures, 1 known failures");
    expect(text).toContain("[HEADER_B] GET /api/roles answered 200 for workspace B |");
    expect(text).toContain("[QUERY_B] GET /api/policies/check leaked B (known, story 9.99)");
    expect(files.get("README.md")!).toMatch(/\[rbac-policy\]\(rbac-policy\.md\).*1 failures, 1 known failures/);
    expect(runCheck(root).status).toBe(1);
  });

  it("SKIPPED_CHECK: every skipped conformance check is listed with its reason", () => {
    const inputs = loadBrickDocsInputs(repoRoot);
    let seen = 0;
    for (const b of inputs.published) {
      const skipped = inputs.conformance.get(b.id)?.skipped ?? [];
      const text = page(repoRoot, b.id);
      if (skipped.length === 0) {
        expect(text).toContain("Skipped conformance checks: none.");
        continue;
      }
      seen += 1;
      for (const s of skipped) expect(text).toContain(`- \`${s.check}\`: ${s.reason}`);
    }
    expect(seen).toBeGreaterThan(0);
  });

  it("maps every attacked route of the real fuzz results to exactly one brick; only platform routes are unowned", () => {
    const inputs = loadBrickDocsInputs(repoRoot);
    const mapped = mapFuzzRoutesToBricks(inputs.fuzz, inputs.manifests);
    expect(mapped.unowned.sort()).toEqual(["GET /healthz", "GET /openapi.json", "GET /readyz"]);
    const total = [...mapped.routes.values()].reduce((n, l) => n + l.length, 0);
    expect(total + mapped.unowned.length).toBe(inputs.fuzz.routes!.length);
    // Story 14.10: the only brick routes outside /api, mounted for the brick that declares worker.mcpOAuth
    const metadata = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp"];
    for (const [id, routes] of mapped.routes) {
      expect(inputs.manifests.has(id)).toBe(true);
      const outside = routes.map((r) => r.route).filter((r) => !r.startsWith("/api/"));
      expect(outside.sort(), id).toEqual(id === "mcp-oauth" ? metadata : []);
    }
    const na = [...mapped.notAttacked.values()].reduce((n, l) => n + l.length, 0);
    // the not-attacked entries outside /api (health, OpenAPI, the MCP endpoint) belong to the platform, not a brick
    expect(na).toBe(inputs.fuzz.notAttacked!.filter((n) => n.route.startsWith("/api/") || metadata.includes(n.route)).length);
    // a declared route (httpRoutes), a prefix route, a prefix two bricks share, an entity route and an unpublished brick
    expect(ownerOfRoute("/api/auth/sign-in/email", inputs.manifests)).toBe("core-auth");
    expect(ownerOfRoute("/api/audit/events", inputs.manifests)).toBe("audit-trail");
    expect(ownerOfRoute("/api/subscriptions/current", inputs.manifests)).toBe("subscription-plans");
    expect(ownerOfRoute("/api/subscriptions/webhooks", inputs.manifests)).toBe("outbound-webhooks");
    expect(ownerOfRoute("/api/records/:id", inputs.manifests)).toBe("dynamic-entities");
    expect(ownerOfRoute("/api/scripts", inputs.manifests)).toBe("scripting-sandbox");
    expect(ownerOfRoute("/healthz", inputs.manifests)).toBeUndefined();
  });

  it("leaves out values that change on every refresh and is deterministic", () => {
    const a = renderBrickDocs(loadBrickDocsInputs(repoRoot));
    const b = renderBrickDocs(loadBrickDocsInputs(repoRoot));
    expect([...a.entries()]).toEqual([...b.entries()]);
    const tiers = JSON.parse(readFileSync(join(repoRoot, "evidence/brick-tiers.json"), "utf8"));
    const sha = tiers.bricks[0].evidence.gitSha as string;
    const runAt = tiers.bricks[0].evidence.runAt as string;
    for (const text of a.values()) {
      expect(text).not.toContain(sha);
      expect(text).not.toContain(runAt);
      expect(text).not.toContain("generatedAt");
      expect(text).not.toContain("\r");
    }
    expect(published().length).toBe(a.size - 1);
  });
});
