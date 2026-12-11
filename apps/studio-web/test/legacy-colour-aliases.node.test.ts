// Story 7.12: Studio moved to Tailwind 4, and tailwind.config.ts became the @theme block in src/styles.css. Every
// name the old config defined, and every default-palette shade Studio uses, stays there as a legacy alias with its
// Tailwind 3 value, so pages render as before until their epic redesigns them (AD-3).
// Story 7.1: the generated tokens (src/design/tokens.css) take the names they share with a legacy alias. text-primary,
// text-secondary and text-muted have the token values; legacy `rounded-sm` (4px) is bare `rounded`, the 4px control
// radius, so corners keep their size. Story 7.7 removed the old top bar's 56px legacy-topbar-height with the old bar;
// the new one is the token topbar-height, 52px. Story 7.11 removed the aliases no page used any more. Story 12.15 moved
// the surfaces, borders and text-on-accent onto the black token ladder. Story 13.1 (owner 2026-12-11: "remove whatever
// colour from old design") removed every remaining colour alias and palette shade: only the DESIGN.md tokens are left,
// and lint:studio-ui's legacy-palette rule refuses them in code. This file checks the stylesheet itself.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isNewCodeFile } from "../../../scripts/lib/ui-baseline.ts";

const studioWebRoot = resolve(import.meta.dirname, "..");
const css = readFileSync(resolve(studioWebRoot, "src/styles.css"), "utf8");
const theme = css.match(/@theme\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
const tokensCss = readFileSync(resolve(studioWebRoot, "src/design/tokens.css"), "utf8");
const tokenTheme = tokensCss.match(/@theme\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

function themeValue(name: string, block = theme): string | undefined {
  return block.match(new RegExp(`(?:^|\\s)--${name}:\\s*([^;]+);`))?.[1]?.trim();
}

function hexToRgb(hex: string): string {
  const full = hex.length === 4 ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}` : hex;
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

// The legacy font stacks are the only non-token names left from tailwind.config.ts (STUDIO_DESIGN_TOKENS).
const LEGACY_FONTS: Record<string, string> = {
  "font-sans": "Inter, system-ui, -apple-system, sans-serif",
  "font-mono": "JetBrains Mono, ui-monospace, SFMono-Regular, monospace",
};

// Story 13.1: the pre-redesign names, removed with every user of them; none may come back.
const REMOVED_LEGACY = [
  "color-accent",
  "color-accent-hover",
  "radius-lg",
  "color-surface-base",
  "color-surface-canvas",
  "color-surface-raised",
  "color-surface-control",
  "color-border",
  "color-border-strong",
  "color-text-on-accent",
  "color-amber-200",
];
const OLD_NAVY = ["#020617", "#090d16", "#0f172a", "#1e293b", "#334155"];

// Story 7.11: names from the @theme block in src/styles.css (once tailwind.config.ts) that no page used any more, removed with their :root variables.
// Story 8.13: the violet shades, whose last user was the old pending-approvals panel (replaced by the Inbox in epic 8).
// Story 9.12: slate-600 and slate-800, whose last user was the canvas's old run history drawer (replaced in story 9.8).
// Story 11.21: the shades and radius-xl no page used once the shell's deploy and promote chrome moved to the tokens.
const REMOVED_UNUSED = [
  "color-success",
  "color-success-text",
  "color-info",
  "spacing-base",
  "spacing-left-panel-width",
  "spacing-canvas-grid",
  "color-violet-200",
  "color-violet-400",
  "color-violet-500",
  "color-slate-600",
  "color-slate-800",
  // Story 11.21: no user left once the shell's deploy and promote chrome moved to the tokens.
  "color-amber-50",
  "color-amber-600",
  "color-emerald-100",
  "color-emerald-400",
  "color-emerald-600",
  "color-emerald-700",
  "color-emerald-800",
  "color-emerald-900",
  "color-emerald-950",
  "color-indigo-300",
  "color-indigo-500",
  "color-purple-200",
  "color-purple-400",
  "color-red-100",
  "color-red-800",
  "color-red-900",
  "color-rose-100",
  "color-rose-400",
  "color-rose-600",
  "color-rose-700",
  "color-rose-900",
  "color-sky-600",
  "color-sky-700",
  "color-sky-900",
  "color-sky-950",
  "color-slate-100",
  "color-slate-200",
  "color-slate-300",
  "color-slate-400",
  "color-slate-500",
  "color-black",
  "radius-xl",
  // Story 12.15: the last slate shades, replaced by the tokens in the legacy files that used them.
  "color-slate-700",
  "color-slate-900",
  "color-slate-950",
];

describe("legacy colour aliases in styles.css", () => {
  it("imports Tailwind 4 and has no Tailwind 3 directives", () => {
    expect(css).toContain('@import "tailwindcss";');
    expect(css).not.toMatch(/@tailwind\s/);
    expect(theme).not.toBe("");
  });

  it.each(Object.entries(LEGACY_FONTS))("keeps --%s at its Tailwind 3 value", (name, value) => {
    expect(themeValue(name)).toBe(value);
  });

  it.each(REMOVED_LEGACY)("no longer defines the pre-redesign --%s (story 13.1)", (name) => {
    expect(themeValue(name)).toBeUndefined();
    expect(css).not.toMatch(new RegExp(`--${name}:`));
  });

  it("defines no colour of its own: every --color-* comes from tokens.css (story 13.1)", () => {
    expect([...theme.matchAll(/--(color-[a-z0-9-]+):/g)].map((m) => m[1])).toEqual([]);
    const outsideComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(outsideComments).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
  });

  it("leaves no old navy or slate surface in the styles, index.html or the page base (story 12.15)", () => {
    const html = readFileSync(resolve(studioWebRoot, "index.html"), "utf8");
    for (const hex of OLD_NAVY) {
      expect(css.toLowerCase()).not.toContain(hex);
      expect(html.toLowerCase()).not.toContain(hex);
    }
    expect(css).toMatch(/body\s*\{\s*background-color:\s*var\(--color-surface-0\);/);
    expect(themeValue("color-surface-0", tokenTheme)).toBe("#000000");
    expect(html).toMatch(/<meta name="theme-color" content="#000000"/);
    expect(html).toMatch(/<html[^>]*style="background-color: #000000/);
    expect(html).toMatch(/<body[^>]*style="background-color: #000000/);
    expect(html).not.toMatch(/bg-slate/);
  });

  it("gives the installed app (the web manifest) the same black ground (story 12.15)", () => {
    const manifest = JSON.parse(readFileSync(resolve(studioWebRoot, "public/manifest.webmanifest"), "utf8")) as Record<string, string>;
    expect(manifest.background_color?.toLowerCase()).toBe("#000000");
    expect(manifest.theme_color?.toLowerCase()).toBe("#000000");
  });

  it("uses no slate shade in any page (story 12.15)", () => {
    const files = readdirSync(resolve(studioWebRoot, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
    for (const file of files) {
      expect(readFileSync(resolve(studioWebRoot, "src", file), "utf8"), file).not.toMatch(/\b(?:bg|text|border|ring)-slate-\d/);
    }
  });

  it.each(REMOVED_UNUSED)("no longer defines the unused --%s", (name) => {
    expect(themeValue(name)).toBeUndefined();
    const bare = name.replace(/^(color|spacing)-/, "");
    expect(css).not.toMatch(new RegExp(`--${bare}:`));
  });

  it("defines no palette colour in OKLCH", () => {
    expect(theme).not.toMatch(/oklch\(/i);
  });

  it("gives the colours the e2e suite asserts", () => {
    // The body background read in read-only-views and r45-performance (story 12.15: black).
    expect(hexToRgb(themeValue("color-surface-0", tokenTheme)!)).toBe("rgb(0, 0, 0)");
  });

  it("gives the default border and ring the tokens (story 13.1) and keeps hover on every device", () => {
    expect(css).toMatch(/::file-selector-button\s*\{\s*border-color:\s*var\(--color-border-2\);/);
    expect(themeValue("default-ring-color")).toBe("var(--color-platinum)");
    expect(css).toContain("@custom-variant hover (&:hover);");
  });

  it("uses no Tailwind 3 class names that changed meaning in Tailwind 4", () => {
    const files = readdirSync(resolve(studioWebRoot, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
    for (const file of files) {
      const text = readFileSync(resolve(studioWebRoot, "src", file), "utf8");
      expect(text, file).not.toMatch(/\boutline-none\b/);
      // Legacy `rounded-sm` (4px) was rewritten to bare `rounded`, which tokens.css maps to the 4px control radius.
      // `rounded-sm` is now the 3px chip tier, so it would shrink a legacy corner. New code (src/ui, src/pages and the
      // other new-code folders) uses it on purpose, for chips, pills and kbd (story 7.4).
      if (!isNewCodeFile(`src/${file.replace(/\\/g, "/")}`)) expect(text, file).not.toMatch(/\brounded-sm\b/);
    }
  });

  it("leaves the names tokens.css defines to the tokens: one value per name", () => {
    const tokenNames = [...tokenTheme.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]!);
    expect(tokenNames.length).toBeGreaterThan(0);
    const legacyNames = new Set([...theme.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]!));
    expect(tokenNames.filter((name) => legacyNames.has(name))).toEqual([]);
    expect(css).toContain('@import "./design/tokens.css";');
  });

  it("gives the clashing names the token values (decided 2026-12-03)", () => {
    expect(themeValue("color-text-primary", tokenTheme)).toBe("#f3f4f6");
    expect(themeValue("color-text-secondary", tokenTheme)).toBe("#c0c3c8");
    expect(themeValue("color-text-muted", tokenTheme)).toBe("#93979d");
    // Bare `rounded` (the old rounded-sm) stays 4px; md and full keep their legacy size.
    expect(themeValue("radius", tokenTheme)).toBe("4px");
    expect(themeValue("radius-md", tokenTheme)).toBe("6px");
    expect(themeValue("radius-full", tokenTheme)).toBe("9999px");
    expect(themeValue("spacing-topbar-height", tokenTheme)).toBe("52px");
    expect(css).not.toContain("legacy-topbar-height");
  });

  // Story 7.3: the Fontsource families are the tokens' alone. Legacy text keeps its `Inter` / `JetBrains Mono` stacks,
  // which name no Fontsource family, so loading Studio's fonts changes no legacy page.
  it("keeps the legacy font stacks apart from the self-hosted token fonts", () => {
    for (const name of ["font-sans", "font-mono"]) {
      expect(themeValue(name)).not.toMatch(/Inter Variable|Geist Mono/);
    }
    expect(themeValue("font-ui", tokenTheme)).toMatch(/^"Inter Variable",/);
    expect(themeValue("font-code", tokenTheme)).toMatch(/^"Geist Mono Variable",/);
    expect(css).not.toMatch(/@font-face|https?:\/\//);
  });

  it("is the only Tailwind configuration: tailwind.config.ts is gone", () => {
    expect(() => readFileSync(resolve(studioWebRoot, "tailwind.config.ts"))).toThrow();
  });
});
