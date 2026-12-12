// Story 11.20: scripts/check-no-simulated-success.ts. Fed a fixture holding each known fake (the '4/4 Verified' token
// line, the Case B preview and a simulation hook in client code) it flags each; studio-web's own source passes. The
// production bundle is checked by the same script in CI (`pnpm lint:simulated`, a real `vite build`).
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { SIMULATED_SUCCESS_RULES, findSimulatedSuccess, readTree, studioWebSource } from "../check-no-simulated-success.ts";

const FIXTURE = [
  {
    path: "apps/studio-web/src/pages/deploys/token-line.tsx",
    text: ["export function TokenLine() {", '  return <p className="type-caption">Token permissions: 4/4 Verified</p>;', "}"].join("\n"),
  },
  {
    path: "apps/studio-web/src/pages/connections/case-b.tsx",
    text: [
      "const caseBPreviewStates = ['connected', 'syncing'] as const;",
      'export const CaseB = () => <div data-testid="case-b-widget-preview">{caseBPreviewStates[0]}</div>;',
    ].join("\n"),
  },
  {
    path: "apps/studio-web/src/api.ts",
    text: [
      "export async function recheck(orgId: string, ref: string) {",
      '  return fetch(`/api/orgs/${orgId}/cloudflare-tokens/${ref}/recheck`, { method: "POST", body: JSON.stringify({ simulatedStatus: "active" }) });',
      "}",
      "export const drift = (p: string) => post(`/api/projects/${p}/environments/preview/check-drift`, { simulateOutOfBand: { deleteWorker: true } });",
    ].join("\n"),
  },
  // A minified bundle: one long line, the fakes inside it.
  { path: "dist/assets/index-abc.js", text: 'var a="x";function b(){return"4/4  verified"}var c={simulatedStatus:"expired"};' },
];

describe("story 11.20: the simulated-success check", () => {
  test("flags the token line, the Case B preview and each simulation hook, with file and line", () => {
    const findings = findSimulatedSuccess(FIXTURE);
    const at = (path: string) => findings.filter((f) => f.file === path).map((f) => `${f.line}:${f.rule}`);
    expect(at("apps/studio-web/src/pages/deploys/token-line.tsx")).toEqual(["2:token-line"]);
    expect(at("apps/studio-web/src/pages/connections/case-b.tsx")).toEqual(["1:case-b-preview", "2:case-b-preview"]);
    expect(at("apps/studio-web/src/api.ts")).toEqual(["2:simulation-hook", "4:simulation-hook"]);
    expect(at("dist/assets/index-abc.js")).toEqual(["1:token-line", "1:simulation-hook"]);
    // Each finding names what matched.
    expect(findings.find((f) => f.file.endsWith("token-line.tsx"))!.excerpt).toContain("4/4 Verified");
    expect(new Set(findings.map((f) => f.rule))).toEqual(new Set(SIMULATED_SUCCESS_RULES.map((r) => r.id)));
  });

  test("flags rewordings too: any N/N Verified, 'N of N verified', and any letter case", () => {
    const reworded = [
      "Token permissions: 3/4 Verified",
      "5 / 5 VERIFIED",
      "permissions 4/4verified",
      "4 of 4 verified",
      "All 4 of 4 permissions verified",
      'data-testid="CASE-B-WIDGET-PREVIEW"',
      "const CaseBPreviewStates = [];",
    ];
    const findings = findSimulatedSuccess([{ path: "apps/studio-web/src/x.tsx", text: reworded.join("\n") }]);
    expect(findings.map((f) => `${f.line}:${f.rule}`)).toEqual([
      "1:token-line",
      "2:token-line",
      "3:token-line",
      "4:token-line",
      "5:token-line",
      "6:case-b-preview",
      "7:case-b-preview",
    ]);
  });

  test("real checks and honest words pass: a token's last check, the words Verified and Connected from an API", () => {
    const honest = [
      {
        path: "apps/studio-web/src/pages/deploys/plan-face.ts",
        text: [
          "const goodAge = token.lastVerifiedAt ? relativeAge(token.lastVerifiedAt, now) : '';",
          'if (token.status === "active") return { status: "ok", word: STATUS_WORDS.connected };',
          "const line = `Checked ${checked}: ${granted} of ${required} permissions`;",
          "const simulated = false; // the word simulated alone is no hook",
        ].join("\n"),
      },
    ];
    expect(findSimulatedSuccess(honest)).toEqual([]);
  });

  test("studio-web's source passes, and the read is not vacuous", () => {
    const source = studioWebSource();
    expect(source.length).toBeGreaterThan(100);
    expect(source.some((f) => f.path === "apps/studio-web/src/api.ts")).toBe(true);
    expect(findSimulatedSuccess(source)).toEqual([]);
  });

  test("reads a tree by extension, with repository-relative paths", () => {
    const files = readTree(fileURLToPath(new URL("../../apps/studio-web/src/copy", import.meta.url)), new Set([".ts"]));
    expect(files.length).toBeGreaterThan(5);
    expect(files.every((f) => f.path.startsWith("apps/studio-web/src/copy/") && f.path.endsWith(".ts"))).toBe(true);
  });
});
