// Story 11.9 (epic R8): the Monitor searches other pages link in with, and no link left to the old logs drawer. An old
// `?drawer=logs` URL still redirects to Monitor's Logs tab (navigation.test.ts), so bookmarks keep working; what this
// file checks is that nothing in Studio builds such a link any more.
import { describe, expect, it } from "vitest";
import { failedRunsSearch } from "../src/pages/_shared/monitor-links.ts";

describe("Story 11.9: the Monitor search pages link in with", () => {
  it("opens Runs filtered to a workflow's failed runs over the window, keeping a non-default window", () => {
    expect(failedRunsSearch({}, "24h", "wf_billing")).toEqual({ status: "failed", workflow: "wf_billing", since: "24h" });
    expect(failedRunsSearch({ env: "production", proposal: "prop_1" }, "7d", "wf_billing")).toEqual({
      env: "production",
      proposal: "prop_1",
      window: "7d",
      status: "failed",
      workflow: "wf_billing",
      since: "7d",
    });
  });
});

describe("Story 11.9: no link to the old logs drawer remains", () => {
  // Every source file, as text (comments may still tell the history; code may not build the link).
  const sources = import.meta.glob("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const code = (text: string) =>
    text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .map((line) => line.replace(/\s\/\/.*$/, ""))
      .join("\n");

  it("reads the whole source tree", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
  });

  it("builds no ?drawer=logs URL and sets no logs drawer anywhere in the source", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.endsWith("routeTree.gen.ts"))
      .filter(([, text]) => /drawer=logs|drawer:\s*["']logs["']|drawerTab:\s*["']logs["']|setWorkflowDrawer\(\s*["']logs["']/.test(code(text)))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
