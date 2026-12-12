// Story 7.1 (AD-4): src/design/tokens.json is the only source of design values; src/design/tokens.css is generated
// from it by scripts/build-tokens.ts and fails this suite when stale or hand-edited.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TOKENS_CSS_PATH, buildTokensCss, readTokens } from "../scripts/build-tokens.ts";

const script = resolve(import.meta.dirname, "../scripts/build-tokens.ts");
const runCheck = (...extra: string[]) => spawnSync(process.execPath, [script, "--check", ...extra], { encoding: "utf8" });

const committed = () => readFileSync(TOKENS_CSS_PATH, "utf8").replace(/\r\n/g, "\n");

describe("design tokens", () => {
  it("tokens.css is what tokens.json generates (not stale, not hand-edited)", () => {
    expect(committed()).toBe(buildTokensCss(readTokens()));
  });

  it("the check passes on the committed tree", () => {
    const result = runCheck();
    expect(result.status).toBe(0);
  });

  it("the check fails on a hand-edited tokens.css", () => {
    // A copy in an OS temp folder, so the working tree is never touched.
    const dir = mkdtempSync(join(tmpdir(), "tokens-check-"));
    try {
      const edited = join(dir, "tokens.css");
      writeFileSync(edited, committed().replace("--color-surface-0: #000000;", "--color-surface-0: #010101;"));
      const result = runCheck("--css", edited);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("stale or hand-edited");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changing one colour in tokens.json changes tokens.css", () => {
    const tokens = readTokens() as { colors: Record<string, { $value: { components: number[]; hex: string } }> };
    tokens.colors["surface-0"]!.$value = { ...tokens.colors["surface-0"]!.$value, components: [16 / 255, 0, 0], hex: "#100000" };
    const css = buildTokensCss(tokens);
    expect(css).toContain("--color-surface-0: #100000;");
    expect(css).not.toBe(committed());
  });

  it("has every DESIGN.md colour role, the radius tiers and the elevation classes", () => {
    const css = committed();
    for (const role of [
      "surface-0",
      "surface-1",
      "surface-2",
      "surface-3",
      "surface-4",
      "surface-sunk",
      "border-1",
      "border-2",
      "border-3",
      "border-4",
      "text-primary",
      "text-secondary",
      "text-muted",
      "platinum-high",
      "platinum",
      "platinum-low",
      "on-platinum",
      "status-ok",
      "status-warn",
      "status-danger",
      "status-info",
    ]) {
      expect(css).toMatch(new RegExp(`--color-${role}: [^;]+;`));
    }
    for (const radius of ["--radius-xs: 2px;", "--radius-sm: 3px;", "--radius: 4px;", "--radius-md: 6px;", "--radius-full: 9999px;"]) {
      expect(css).toContain(radius);
    }
    for (const level of ["sunk", "1", "2", "3", "4"]) {
      expect(css).toMatch(new RegExp(String.raw`@utility elev-${level} \{\n  background: [^;]+;\n  box-shadow: [^;]+;\n\}`));
    }
    expect(css).toContain("--text-body: 14px;");
    expect(css).toContain("--spacing-control-height: 32px;");
    expect(css).toContain("--duration-fast: 110ms;");
  });

  // Story 7.3: each ramp role carries its family (Tailwind's --text-* sub-properties cannot), Inter Display is Inter's
  // optical size axis, and platinum is a material utility.
  it("gives every type role a utility with its family, features, size, line height, tracking, weight and wrap", () => {
    const css = committed();
    expect(css).toContain('--font-ui: "Inter Variable", system-ui, -apple-system, sans-serif;');
    expect(css).toContain('--font-display: "Inter Variable", system-ui, -apple-system, sans-serif;');
    expect(css).toContain('--font-display--font-variation-settings: "opsz" 32;');
    expect(css).toContain('--font-code: "Geist Mono Variable", ui-monospace, SFMono-Regular, monospace;');
    // DESIGN.md Typography: Inter with tnum, cv11 and ss01 on; numbers always tabular, so Geist Mono gets tnum.
    expect(css).toContain('--font-ui--font-feature-settings: "tnum", "cv11", "ss01";');
    expect(css).toContain('--font-display--font-feature-settings: "tnum", "cv11", "ss01";');
    expect(css).toContain('--font-code--font-feature-settings: "tnum";');
    const tracked = new Set(["display", "h1", "h2", "mono-stat"]);
    const headings = new Set(["display", "h1", "h2"]);
    const families: Record<string, string> = {
      display: "display",
      h1: "display",
      h2: "ui",
      lead: "ui",
      body: "ui",
      label: "ui",
      caption: "ui",
      micro: "ui",
      mono: "code",
      "mono-stat": "code",
    };
    for (const [role, family] of Object.entries(families)) {
      const rule = css.match(new RegExp(String.raw`@utility type-${role} \{\n([^}]*)\}`))?.[1] ?? "";
      expect(rule, role).toContain(`  font-family: var(--font-${family});\n`);
      expect(rule, role).toContain(`  font-size: var(--text-${role});\n`);
      expect(rule, role).toContain(`  line-height: var(--text-${role}--line-height);\n`);
      expect(rule, role).toContain(`  font-weight: var(--text-${role}--font-weight);\n`);
      expect(rule, role).toContain(`  font-feature-settings: var(--font-${family}--font-feature-settings);\n`);
      const tracking = `  letter-spacing: var(--text-${role}--letter-spacing);\n`;
      if (tracked.has(role)) expect(rule, role).toContain(tracking);
      else expect(rule, role).not.toContain(tracking);
      if (headings.has(role)) expect(rule, role).toContain("  text-wrap: balance;\n");
      else expect(rule, role).not.toContain("text-wrap");
      const opsz = "  font-variation-settings: var(--font-display--font-variation-settings);\n";
      if (family === "display") expect(rule, role).toContain(opsz);
      else expect(rule, role).not.toContain(opsz);
    }
  });

  it("has the platinum material: a vertical gradient platinum-high, platinum, platinum-low", () => {
    expect(committed()).toContain("@utility platinum {\n  background: linear-gradient(180deg, #eef0f3 0%, #d3d7dc 50%, #b7bcc2 100%);\n}");
  });

  // Story 7.5: the display components' sizes, the status halo and the fix-it highlight time.
  it("has the display sizes, a hard 3px halo per status colour, and the 2s highlight", () => {
    const css = committed();
    for (const decl of [
      "--spacing-row-height-two-line: 56px;",
      "--spacing-tag-height: 20px;",
      "--spacing-badge-height: 18px;",
      "--spacing-status-dot: 6px;",
      "--duration-highlight: 2000ms;",
    ]) {
      expect(css).toContain(decl);
    }
    expect(css).toContain("@utility halo-ok {\n  box-shadow: 0 0 0 3px rgb(76 207 138 / 0.22);\n}");
    expect(css).toContain("@utility halo-neutral {\n  box-shadow: 0 0 0 3px rgb(147 151 157 / 0.22);\n}");
    // The halo follows its status colour, and refuses an alpha outside (0, 1].
    const tokens = readTokens() as { colors: Record<string, { $value: { components: number[]; hex: string } }>; halo: { alpha: { $value: number } } };
    tokens.colors["status-ok"]!.$value = { ...tokens.colors["status-ok"]!.$value, components: [0, 0, 1], hex: "#0000ff" };
    expect(buildTokensCss(tokens)).toContain("@utility halo-ok {\n  box-shadow: 0 0 0 3px rgb(0 0 255 / 0.22);\n}");
    tokens.halo.alpha.$value = 1.5;
    expect(() => buildTokensCss(tokens)).toThrow(/halo.alpha/);
  });

  // Story 7.6: the overlay widths and the e4 scrim (the page behind a sheet or dialog, dimmed 55% and blurred 2px).
  it("has the overlay sizes and the scrim", () => {
    const css = committed();
    for (const decl of [
      "--spacing-inspector-min: 320px;",
      "--spacing-inspector-max: 560px;",
      "--spacing-inspector-width: 384px;",
      "--spacing-sheet-min: 560px;",
      "--spacing-sheet-max: 720px;",
      "--spacing-dialog-max: 480px;",
    ]) {
      expect(css).toContain(decl);
    }
    expect(css).toContain("@utility scrim {\n  background: rgb(0 0 0 / 0.55);\n  backdrop-filter: blur(2px);\n}");
    const tokens = readTokens() as { scrim?: unknown };
    delete tokens.scrim;
    expect(() => buildTokensCss(tokens)).toThrow(/scrim/);
  });

  // Story 7.7: the top bar is translucent black with a 12px backdrop blur, and its search shrinks from 320px to 150px.
  it("has the bar utility and the search widths", () => {
    const css = committed();
    expect(css).toContain("--spacing-search-min: 150px;");
    expect(css).toContain("--spacing-search-max: 320px;");
    expect(css).toContain("@utility bar {\n  background: rgb(0 0 0 / 0.72);\n  backdrop-filter: blur(12px);\n}");
    const tokens = readTokens() as { bar?: unknown };
    delete tokens.bar;
    expect(() => buildTokensCss(tokens)).toThrow(/bar/);
  });

  // Story 9.1: the selected canvas step is lit (a platinum ring with a 4px platinum halo, hard rings with no blur), and a
  // faint radial pool of light sits under it (DESIGN.md: the one brand moment).
  it("has the lit elevation and the light pool", () => {
    const css = committed();
    expect(css).toContain(
      "@utility elev-lit {\n  background: linear-gradient(180deg, #23262a 0%, #1a1c20 100%);\n  box-shadow: 0px 0px 0px 1px #d3d7dc, 0px 0px 0px 4px rgb(211 215 220 / 0.1),",
    );
    expect(css).toContain("@utility light-pool {\n  background: radial-gradient(closest-side, rgb(211 215 220 / 0.07), transparent);\n}");
    const tokens = readTokens() as { pool?: unknown };
    delete tokens.pool;
    expect(() => buildTokensCss(tokens)).toThrow(/pool/);
  });

  it("changing a font family or a platinum colour in tokens.json changes tokens.css", () => {
    const tokens = readTokens() as {
      font: Record<string, { $value: string[] }>;
      colors: Record<string, { $value: { components: number[]; hex: string } }>;
    };
    tokens.font.code!.$value = ["Other Mono", "monospace"];
    tokens.colors["platinum-high"]!.$value = { ...tokens.colors["platinum-high"]!.$value, components: [1, 1, 1], hex: "#ffffff" };
    const css = buildTokensCss(tokens);
    expect(css).toContain('--font-code: "Other Mono", monospace;');
    expect(css).toContain("background: linear-gradient(180deg, #ffffff 0%, #d3d7dc 50%, #b7bcc2 100%);");
    expect(css).not.toBe(committed());
  });

  it("the check fails on a tokens.css whose font family was hand-edited", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokens-check-"));
    try {
      const edited = join(dir, "tokens.css");
      writeFileSync(edited, committed().replace('--font-ui: "Inter Variable"', "--font-ui: Arial"));
      expect(runCheck("--css", edited).status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a type role whose font family names a font token that does not exist", () => {
    const tokens = readTokens() as { typography: Record<string, { $value: { fontFamily: string } }> };
    tokens.typography.h1!.$value.fontFamily = "{font.no-such-font}";
    expect(() => buildTokensCss(tokens)).toThrow(/unresolved token reference/);
  });

  it("emits the letter-spacing values the tracked roles carry", () => {
    const css = committed();
    for (const decl of [
      "--text-display--letter-spacing: -0.028em;",
      "--text-h1--letter-spacing: -0.022em;",
      "--text-h2--letter-spacing: -0.01em;",
      "--text-mono-stat--letter-spacing: -0.02em;",
    ]) {
      expect(css).toContain(decl);
    }
  });

  it("refuses font features that are not OpenType tags and a text wrap that is not a keyword", () => {
    const fonts = readTokens() as { font: Record<string, { $extensions: Record<string, { fontFeatures: unknown }> }> };
    fonts.font.ui!.$extensions["com.tangebricks.studio"]!.fontFeatures = ["tabular-nums"];
    expect(() => buildTokensCss(fonts)).toThrow(/fontFeatures must be a list of four-character OpenType tags/);
    const type = readTokens() as { typography: Record<string, { $extensions: Record<string, { textWrap: unknown }> }> };
    type.typography.h1!.$extensions["com.tangebricks.studio"]!.textWrap = "balance; color: red";
    expect(() => buildTokensCss(type)).toThrow(/textWrap must be a CSS keyword/);
  });

  it("refuses a font optical size that is not a number", () => {
    const tokens = readTokens() as { font: Record<string, { $extensions: Record<string, { opticalSize: unknown }> }> };
    tokens.font.display!.$extensions["com.tangebricks.studio"]!.opticalSize = "32";
    expect(() => buildTokensCss(tokens)).toThrow(/opticalSize must be a number/);
  });

  it("refuses a colour whose hex disagrees with its components", () => {
    const tokens = readTokens() as { colors: Record<string, { $value: { hex: string } }> };
    tokens.colors["surface-1"]!.$value.hex = "#123456";
    expect(() => buildTokensCss(tokens)).toThrow(/disagrees with its components/);
  });

  it("refuses a reference to a token that does not exist", () => {
    const tokens = readTokens() as { elevation: { sunk: { background: { $value: string } } } };
    tokens.elevation.sunk.background.$value = "{colors.no-such-role}";
    expect(() => buildTokensCss(tokens)).toThrow(/unresolved token reference/);
  });
});
