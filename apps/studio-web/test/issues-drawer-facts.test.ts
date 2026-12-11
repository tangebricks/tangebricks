// Story 11.21 review: the issues drawer says "nothing to fix" only when the blueprint of the project shown now and its
// secrets list have both loaded; otherwise it says which check is still running or could not run.
import { describe, expect, it } from "vitest";
import { issuesDrawerFacts, projectCheckState } from "../src/shell/issues-drawer-facts.tsx";

describe("the issues drawer's facts (story 11.21)", () => {
  it("counts the blueprint check only for the project shown now", () => {
    expect(projectCheckState({ activeProjectId: "a", loadedProject: "a", loadStatus: "ok" })).toBe("ok");
    expect(projectCheckState({ activeProjectId: "a", loadedProject: "a", loadStatus: "loading" })).toBe("ok");
    // a previous project's blueprint still in the store
    expect(projectCheckState({ activeProjectId: "b", loadedProject: "a", loadStatus: "ok" })).toBe("loading");
    expect(projectCheckState({ activeProjectId: null, loadedProject: "a", loadStatus: "ok" })).toBe("loading");
    expect(projectCheckState({ activeProjectId: "b", loadedProject: "a", loadStatus: "error" })).toBe("error");
  });

  it("claims nothing to fix only with both checks run", () => {
    const at = (project: "loading" | "ok" | "error", secrets: "loading" | "ok" | "error", issueCount = 0) =>
      issuesDrawerFacts({ project, secrets, issueCount, revision: 7 });
    expect(at("ok", "ok")).toEqual({
      title: "Readiness checks: 0 issues",
      listIssues: true,
      status: "Studio's checks found nothing to fix in revision r7.",
    });
    expect(at("ok", "ok", 1)).toEqual({ title: "Readiness checks: 1 issue", listIssues: true, status: null });
    expect(at("ok", "loading").status).toBe("The secret checks are still running.");
    expect(at("ok", "error").status).toBe("The secrets could not be loaded, so the secret checks could not run.");
    expect(at("loading", "ok")).toEqual({
      title: "Readiness checks",
      listIssues: false,
      status: "The project is still loading; its checks run once it has loaded.",
    });
    expect(at("error", "ok")).toEqual({
      title: "Readiness checks",
      listIssues: false,
      status: "The project could not be loaded, so its checks could not run.",
    });
    for (const project of ["loading", "ok", "error"] as const)
      for (const secrets of ["loading", "ok", "error"] as const)
        if (project !== "ok" || secrets !== "ok") expect(at(project, secrets).status ?? "").not.toContain("nothing to fix");
  });
});
