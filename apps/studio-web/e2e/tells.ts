import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";

// The "tells" check (AD-6, story 7.2): measurable signs of stock or AI-looking UI, read from the rendered page. Each
// finding names its tell and the element's signature (tag and sorted classes), and a page's count for a tell is its
// number of distinct signatures: the same component repeated over more data is one finding, so counts do not move with
// the project's contents. tells.spec.ts compares the counts with apps/studio-web/ui-baseline.json.

export const TELLS = [
  // Text under 12px (DESIGN.md Typography: nothing is under 12px).
  "small-text",
  // Uppercase text with positive letter spacing (no tracked all-caps).
  "tracked-caps",
  // Emoji in UI text or a placeholder.
  "emoji",
  // A blurred shadow (box or text) in a chromatic colour.
  "coloured-glow",
  // A gradient that is not one of tokens.css's (elevation and material utilities).
  "non-token-gradient",
  // Within a tier (controls; panels), more than one corner radius. Each extra radius is one finding.
  "mixed-radius",
  // A focusable element that shows no outline, ring or border change when focused from the keyboard.
  "no-focus-ring",
  // A disabled primary button with no visible reason (aria-describedby pointing at visible text).
  "disabled-primary-without-reason",
] as const;
type Tell = (typeof TELLS)[number];

export interface TellFinding {
  tell: Tell;
  signature: string;
  sample: string;
}

/** The gradient declarations of tokens.css's utilities: the only gradients Studio may draw. */
function tokenGradientDeclarations(): string[] {
  const css = readFileSync(resolve(import.meta.dirname, "../src/design/tokens.css"), "utf8");
  const out: string[] = [];
  for (const m of css.matchAll(/@utility [\w-]+ \{\n([^}]*)\}/g)) {
    const value = /background(?:-image)?: ([^;]+);/.exec(m[1]!)?.[1];
    if (value?.includes("gradient(")) out.push(value);
  }
  return out;
}

/**
 * Measures every tell on the page, or inside `scope` (a selector) when given. Transitions are turned off first so
 * computed styles are resting values, and one Tab press puts the page in keyboard modality so `:focus-visible` applies
 * to the focus moves the measurement makes.
 */
export async function measureTells(page: Page, scope?: string): Promise<TellFinding[]> {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  await page.keyboard.press("Tab");
  return page.evaluate(measureInPage, { gradients: tokenGradientDeclarations(), scope: scope ?? null });
}

/** Distinct signatures per tell. */
export function countTells(findings: TellFinding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.tell] = (counts[f.tell] ?? 0) + 1;
  return counts;
}

// Runs in the browser: self-contained, no imports or outer references.
function measureInPage({ gradients, scope }: { gradients: string[]; scope: string | null }): TellFinding[] {
  const root = scope ? document.querySelector(scope) : document.body;
  if (!root) throw new Error(`tells: no element matches ${scope}`);
  const findings: TellFinding[] = [];
  const seen = new Set<string>();

  const signatureOf = (el: Element): string => {
    const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).sort().join(".");
    return `${el.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`;
  };
  const add = (tell: Tell, signature: string, sample: string) => {
    const key = `${tell}\u0000${signature}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ tell, signature, sample: sample.replace(/\s+/g, " ").trim().slice(0, 80) });
  };
  const visible = (el: Element): boolean => {
    if (el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.visibility !== "collapse";
  };

  // Any CSS colour to sRGB bytes, by painting one pixel (handles rgb, oklch, color() and named colours alike).
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgba = (color: string): [number, number, number, number] => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
  };
  const chromatic = (color: string): boolean => {
    const [r, g, b, a] = rgba(color);
    return a >= 0.1 && Math.max(r, g, b) - Math.min(r, g, b) >= 40;
  };
  const COLOR = /(?:rgba?|oklch|oklab|lab|lch|hsla?|hwb|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
  const splitTopLevel = (value: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(value.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(value.slice(start));
    return parts.map((p) => p.trim()).filter(Boolean);
  };
  const glows = (shadow: string): boolean => {
    if (!shadow || shadow === "none") return false;
    return splitTopLevel(shadow).some((layer) => {
      const colors = layer.match(COLOR) ?? [];
      const lengths = layer
        .replace(COLOR, " ")
        .replace(/\binset\b/, " ")
        .trim()
        .split(/\s+/)
        .map((n) => parseFloat(n))
        .filter((n) => !Number.isNaN(n));
      const blur = lengths[2] ?? 0;
      return blur > 0 && colors.some(chromatic);
    });
  };

  // The token gradients, as this browser computes them.
  const allowedGradients = new Set<string>();
  for (const value of gradients) {
    const probe = document.createElement("div");
    probe.style.setProperty("background", value);
    document.body.append(probe);
    allowedGradients.add(getComputedStyle(probe).backgroundImage);
    probe.remove();
  }

  const elements = [root, ...root.querySelectorAll("*")].filter((el) => el.tagName !== "SCRIPT" && el.tagName !== "STYLE");

  for (const el of elements) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const ownText = [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent ?? "")
      .join(" ")
      .trim();
    const placeholder = el.getAttribute("placeholder") ?? "";

    if (ownText) {
      if (parseFloat(cs.fontSize) < 11.95) add("small-text", signatureOf(el), `${cs.fontSize}: ${ownText}`);
      const tracking = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing);
      const letters = ownText.replace(/[^\p{L}]/gu, "");
      const caps = cs.textTransform === "uppercase" || (letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase());
      if (tracking > 0.01 && caps) add("tracked-caps", signatureOf(el), `${cs.letterSpacing}: ${ownText}`);
    }
    for (const text of [ownText, placeholder]) {
      if (/(?![©®™])\p{Extended_Pictographic}/u.test(text)) add("emoji", signatureOf(el), text);
    }
    if (glows(cs.boxShadow) || glows(cs.textShadow)) add("coloured-glow", signatureOf(el), cs.boxShadow !== "none" ? cs.boxShadow : cs.textShadow);
    if (cs.backgroundImage.includes("gradient(") && !allowedGradients.has(cs.backgroundImage)) {
      add("non-token-gradient", signatureOf(el), cs.backgroundImage);
    }
  }

  // Mixed radius within a tier. Only shapes whose corners show (a fill, border or shadow) count, and full rounding
  // (pills, dots, switches) is its own allowed shape. An elevated link is a control, not a panel: DESIGN.md's current
  // nav item is e2 at the control radius (story 7.13).
  const ELEVATED = '[class~="elev-1"], [class~="elev-2"], [class~="elev-3"], [class~="elev-4"]';
  const TIERS: Record<string, string> = {
    control:
      'button, select, textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="hidden"]), ' +
      `a:is(${ELEVATED})`,
    panel: `:is(${ELEVATED}):not(a), [role="dialog"], dialog`,
  };
  for (const [tier, selector] of Object.entries(TIERS)) {
    const radii = new Map<number, { count: number; sample: Element }>();
    for (const el of [root, ...root.querySelectorAll(selector)]) {
      if (!el.matches(selector) || !visible(el)) continue;
      const cs = getComputedStyle(el);
      const shows = rgba(cs.backgroundColor)[3] > 0 || cs.backgroundImage !== "none" || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== "none";
      if (!shows) continue;
      const rect = el.getBoundingClientRect();
      const raw = cs.borderTopLeftRadius;
      const radius = raw.endsWith("%") ? Infinity : parseFloat(raw);
      if (radius === Infinity || radius >= Math.min(rect.width, rect.height) / 2 - 0.5) continue;
      const key = Math.round(radius * 10) / 10;
      const entry = radii.get(key);
      if (entry) entry.count++;
      else radii.set(key, { count: 1, sample: el });
    }
    const ranked = [...radii.entries()].sort((a, b) => b[1].count - a[1].count || a[0] - b[0]);
    for (const [radius, { sample }] of ranked.slice(1)) {
      add("mixed-radius", `${tier} tier: ${radius}px beside ${ranked[0]![0]}px`, signatureOf(sample));
    }
  }

  // Disabled primary buttons need a visible reason, linked by aria-describedby.
  const disabledButtons = root.querySelectorAll(
    'button:disabled, button[aria-disabled="true"], input[type="submit"]:disabled, [role="button"][aria-disabled="true"]',
  );
  for (const el of disabledButtons) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const fill = cs.backgroundImage !== "none" ? (cs.backgroundImage.match(COLOR)?.[0] ?? "transparent") : cs.backgroundColor;
    const [r, g, b, a] = rgba(fill);
    const filled = a >= 0.5 && (Math.max(r, g, b) >= 150 || Math.max(r, g, b) - Math.min(r, g, b) >= 60);
    const primary = el.getAttribute("data-variant") === "primary" || el.classList.contains("platinum") || filled;
    if (!primary) continue;
    const reasons = (el.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id))
      .filter((r): r is HTMLElement => r !== null && visible(r) && (r.textContent ?? "").trim().length > 0);
    if (reasons.length === 0) add("disabled-primary-without-reason", signatureOf(el), el.textContent ?? "");
  }

  // Focus rings: last, because focusing can run the page's focus handlers.
  const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]';
  const snapshot = (el: Element | null) => {
    if (!el) return "";
    const cs = getComputedStyle(el);
    return [cs.boxShadow, cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor].join("|");
  };
  const outlined = (el: Element) => {
    const cs = getComputedStyle(el);
    return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 && rgba(cs.outlineColor)[3] > 0;
  };
  const focusables = [root, ...root.querySelectorAll(FOCUSABLE)].filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement && el.matches(FOCUSABLE) && el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && visible(el),
  );
  // Each element's unfocused look is read while focus rests on a neutral probe (not on the element itself, which the
  // Tab or the previous step may have focused), and moving focus between elements keeps keyboard modality.
  const neutral = document.createElement("div");
  neutral.tabIndex = -1;
  neutral.style.cssText = "position: fixed; top: 0; left: 0; width: 1px; height: 1px; outline: none; opacity: 0;";
  document.body.append(neutral);
  for (const el of focusables) {
    neutral.focus({ preventScroll: true });
    const before = snapshot(el);
    const parentBefore = snapshot(el.parentElement);
    const parentOutlinedBefore = el.parentElement !== null && outlined(el.parentElement);
    el.focus({ preventScroll: true });
    if (document.activeElement !== el) continue;
    const parentOutlined = el.parentElement !== null && !parentOutlinedBefore && outlined(el.parentElement);
    const ring = outlined(el) || parentOutlined || snapshot(el) !== before || snapshot(el.parentElement) !== parentBefore;
    if (!ring) add("no-focus-ring", signatureOf(el), el.textContent || el.getAttribute("aria-label") || el.tagName);
  }
  (document.activeElement as HTMLElement | null)?.blur?.();
  neutral.remove();

  return findings;
}
