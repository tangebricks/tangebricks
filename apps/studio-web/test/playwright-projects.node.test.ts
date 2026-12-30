import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../../../playwright.config.ts";

// Story 13.5 (audit P2-29): the phone suite also runs in mobile WebKit at 390px (touch, a mobile viewport, so
// `viewport-fit=cover` and the safe-area insets are exercised), and CI's browser jobs run in
// Playwright's own image, which has WebKit next to Chromium.

const here = dirname(fileURLToPath(import.meta.url));
const E2E = join(here, "..", "e2e");
const CI = join(here, "..", "..", "..", ".github", "workflows", "ci.yml");
const ROOT_PACKAGE = join(here, "..", "..", "..", "package.json");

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

  it("CI's browser jobs run in the image of the Playwright version package.json names, by digest, and check it", () => {
    const ci = readFileSync(CI, "utf8");
    const version = (JSON.parse(readFileSync(ROOT_PACKAGE, "utf8")) as { devDependencies: Record<string, string> }).devDependencies["@playwright/test"];
    const job = (name: string) => ci.slice(ci.indexOf(`\n  ${name}:\n`)).split(/\n(?= {2}[a-z][\w-]*:\n)/)[1]!;
    const images = ["e2e", "trial-web"].map((name) => {
      expect(job(name), name).toContain("run: node scripts/check-playwright-image.ts\n");
      return /^ {6}image: (\S+)$/m.exec(job(name))?.[1];
    });
    expect(images[0]).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(images[0]!.split("@")[0]).toBe(`mcr.microsoft.com/playwright:v${version}-noble`);
    expect(images[1]).toBe(images[0]);
  });
});
