import { describe, expect, it } from "vitest";
import { playwrightImageProblem } from "../check-playwright-image.ts";

// Story 15.13: CI's browser jobs run in Playwright's own image; an upgrade of @playwright/test without it must say so.

const info = (driverVersion: string) => JSON.stringify({ driverVersion, dockerImageName: `mcr.microsoft.com/playwright:v${driverVersion}-noble` });

describe("the browser jobs' container image", () => {
  it("passes when it was made for the installed version", () => {
    expect(playwrightImageProblem("1.65.1", info("1.65.1"))).toBeNull();
  });

  it("fails for another version, a patch apart too, and names both and the image to use", () => {
    const problem = playwrightImageProblem("1.65.2", info("1.65.1"));
    expect(problem).toContain("is for Playwright 1.65.1, but @playwright/test 1.65.2 is installed");
    expect(problem).toContain("mcr.microsoft.com/playwright:v1.65.2-noble@<digest>");
    expect(problem).toContain(".github/workflows/ci.yml");
  });

  it("fails outside a Playwright image, or in one that names no version", () => {
    expect(playwrightImageProblem("1.65.1", null)).toContain("does not run in a Playwright image");
    expect(playwrightImageProblem("1.65.1", "{}")).toContain("Playwright (unknown)");
  });
});
