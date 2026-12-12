import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../../../playwright.config.ts";

// Story 13.5 (audit P2-29): the phone suite also runs in mobile WebKit at 390px (touch, a mobile viewport, so
// `viewport-fit=cover` and the safe-area insets are exercised), and CI installs WebKit for it.

const here = dirname(fileURLToPath(import.meta.url));
const E2E = join(here, "..", "e2e");
const CI = join(here, "..", "..", "..", ".github", "workflows", "ci.yml");

const phoneWebkit = () => config.projects?.find((p) => p.name === "phone-webkit");

describe("the phone-webkit Playwright project", () => {
  it("is mobile WebKit at 390px with touch", () => {
    const project = phoneWebkit();
    expect(project, "a phone-webkit project").toBeTruthy();
    expect(project!.use?.browserName).toBe("webkit");
    expect(project!.use?.isMobile).toBe(true);
    expect(project!.use?.hasTouch).toBe(true);
    expect(project!.use?.viewport).toEqual({ width: 390, height: 844 });
  });

  it("runs every phone spec and no other", () => {
    const match = phoneWebkit()!.testMatch as RegExp;
    const specs = readdirSync(E2E).filter((f) => f.endsWith(".spec.ts"));
    const phone = specs.filter((f) => f.startsWith("phone-"));
    expect(phone.length).toBeGreaterThan(5);
    for (const spec of specs) expect(match.test(join(E2E, spec)), spec).toBe(spec.startsWith("phone-"));
  });

  it("CI installs WebKit next to Chromium", () => {
    expect(readFileSync(CI, "utf8")).toMatch(/playwright install --with-deps chromium webkit/);
  });
});
