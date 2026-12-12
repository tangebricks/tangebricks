// Generates src/design/tokens.css from src/design/tokens.json (AD-4): a Tailwind 4 `@theme` block, one type utility per
// ramp role (`type-h1`: family, features, optical size, size, line height, tracking, weight, wrap), the elevation classes
// (`elev-sunk`, `elev-1` to `elev-4`), the status halos (`halo-ok`) and the material utilities (`platinum`). tokens.json is the only place design
// values live; tokens.css is never edited by hand.
//
//   node apps/studio-web/scripts/build-tokens.ts           writes tokens.css
//   node apps/studio-web/scripts/build-tokens.ts --check   exits 1 when tokens.css is not what tokens.json generates
//   node apps/studio-web/scripts/build-tokens.ts --check --css <path>   checks that file instead of src/design/tokens.css
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const designDir = resolve(import.meta.dirname, "../src/design");
export const TOKENS_JSON_PATH = resolve(designDir, "tokens.json");
export const TOKENS_CSS_PATH = resolve(designDir, "tokens.css");

interface DtcgColor {
  colorSpace: string;
  components: number[];
  alpha?: number;
  hex?: string;
}
interface DtcgDimension {
  value: number;
  unit: string;
}
type TokenGroup = { [key: string]: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokensOf(group: unknown): Array<[string, Record<string, unknown>]> {
  if (!isRecord(group)) throw new Error("token group is not an object");
  return Object.entries(group).filter((entry): entry is [string, Record<string, unknown>] => !entry[0].startsWith("$") && isRecord(entry[1]));
}

function lookup(root: TokenGroup, ref: string): unknown {
  const path = ref.slice(1, -1).split(".");
  let node: unknown = root;
  for (const key of path) {
    if (!isRecord(node) || !(key in node)) throw new Error(`unresolved token reference ${ref}`);
    node = node[key];
  }
  if (!isRecord(node) || !("$value" in node)) throw new Error(`token reference ${ref} is not a token`);
  return node.$value;
}

function resolveRef(root: TokenGroup, value: unknown): unknown {
  return typeof value === "string" && /^\{[^}]+\}$/.test(value) ? resolveRef(root, lookup(root, value)) : value;
}

function round(n: number, digits = 4): string {
  return String(Number(n.toFixed(digits)));
}

function color(root: TokenGroup, value: unknown): string {
  const c = resolveRef(root, value);
  if (!isRecord(c) || !Array.isArray(c.components)) throw new Error(`not a colour: ${JSON.stringify(value)}`);
  const col = c as unknown as DtcgColor;
  if (col.colorSpace !== "srgb") throw new Error(`only srgb colours are supported, got ${col.colorSpace}`);
  // `components` is the one source of a colour's value. `hex` is kept for readers of tokens.json and must agree.
  const [r, g, b] = col.components.map((x) => Math.round(x * 255)) as [number, number, number];
  const hex = `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  if (typeof col.hex === "string" && col.hex.toLowerCase() !== hex) {
    throw new Error(`colour hex ${col.hex} disagrees with its components (${hex}): ${JSON.stringify(value)}`);
  }
  const alpha = col.alpha ?? 1;
  return alpha === 1 ? hex : `rgb(${r} ${g} ${b} / ${round(alpha)})`;
}

/** A colour token at another alpha (status halos), multiplied with the colour's own alpha. */
function colorWithAlpha(root: TokenGroup, value: unknown, alpha: number): string {
  const c = resolveRef(root, value);
  if (!isRecord(c) || !Array.isArray(c.components)) throw new Error(`not a colour: ${JSON.stringify(value)}`);
  color(root, value); // validates the colour space and the hex
  const [r, g, b] = (c.components as number[]).map((x) => Math.round(x * 255)) as [number, number, number];
  const own = typeof c.alpha === "number" ? c.alpha : 1;
  return `rgb(${r} ${g} ${b} / ${round(own * alpha)})`;
}

function dimension(root: TokenGroup, value: unknown): string {
  const d = resolveRef(root, value);
  if (!isRecord(d) || typeof d.value !== "number" || typeof d.unit !== "string") throw new Error(`not a dimension: ${JSON.stringify(value)}`);
  const dim = d as unknown as DtcgDimension;
  return `${round(dim.value)}${dim.unit}`;
}

function fontFamily(root: TokenGroup, value: unknown): string {
  const f = resolveRef(root, value);
  const names = Array.isArray(f) ? f : [f];
  return names.map((n) => (typeof n === "string" && /[\s]/.test(n) ? `"${n}"` : String(n))).join(", ");
}

/**
 * Studio's own DTCG extension. On a font token: `opticalSize` (a number) pins Inter's opsz axis (Inter Display) and
 * `fontFeatures` (OpenType tags) turns features on. On a typography token: `textWrap` (headings: `balance`).
 */
const STUDIO_EXTENSION = "com.tangebricks.studio";

function studioExtension(token: Record<string, unknown>, key: string): unknown {
  const ext = token.$extensions;
  const studio = isRecord(ext) ? ext[STUDIO_EXTENSION] : undefined;
  return isRecord(studio) ? studio[key] : undefined;
}

function opticalSize(token: Record<string, unknown>): number | undefined {
  const size = studioExtension(token, "opticalSize");
  if (size === undefined) return undefined;
  if (typeof size !== "number") throw new Error(`opticalSize must be a number, got ${JSON.stringify(size)}`);
  return size;
}

function fontFeatures(token: Record<string, unknown>): string | undefined {
  const tags = studioExtension(token, "fontFeatures");
  if (tags === undefined) return undefined;
  if (!Array.isArray(tags) || tags.length === 0 || !tags.every((t) => typeof t === "string" && /^[a-z0-9]{4}$/.test(t))) {
    throw new Error(`fontFeatures must be a list of four-character OpenType tags, got ${JSON.stringify(tags)}`);
  }
  return tags.map((t) => `"${t}"`).join(", ");
}

function textWrap(token: Record<string, unknown>): string | undefined {
  const wrap = studioExtension(token, "textWrap");
  if (wrap === undefined) return undefined;
  if (typeof wrap !== "string" || !/^[a-z-]+$/.test(wrap)) throw new Error(`textWrap must be a CSS keyword, got ${JSON.stringify(wrap)}`);
  return wrap;
}

/** The `font.<name>` a typography role's fontFamily refers to, or undefined when it is a literal family. */
function fontTokenName(value: unknown): string | undefined {
  return typeof value === "string" ? /^\{font\.([^.}]+)\}$/.exec(value)?.[1] : undefined;
}

function shadow(root: TokenGroup, value: unknown): string {
  const layers = resolveRef(root, value);
  if (!Array.isArray(layers)) throw new Error("a shadow token's value must be a list of layers");
  return layers
    .map((layer: unknown) => {
      if (!isRecord(layer)) throw new Error("shadow layer is not an object");
      const parts = [
        dimension(root, layer.offsetX),
        dimension(root, layer.offsetY),
        dimension(root, layer.blur),
        dimension(root, layer.spread),
        color(root, layer.color),
      ];
      return `${layer.inset === true ? "inset " : ""}${parts.join(" ")}`;
    })
    .join(", ");
}

function background(root: TokenGroup, token: Record<string, unknown>): string {
  if (token.$type === "color") return color(root, token.$value);
  if (token.$type === "gradient") {
    const stops = resolveRef(root, token.$value);
    if (!Array.isArray(stops)) throw new Error("a gradient token's value must be a list of stops");
    const css = stops.map((stop: unknown) => {
      if (!isRecord(stop) || typeof stop.position !== "number") throw new Error("gradient stop needs a colour and a position");
      return `${color(root, stop.color)} ${round(stop.position * 100)}%`;
    });
    return `linear-gradient(180deg, ${css.join(", ")})`;
  }
  throw new Error(`unsupported background type ${String(token.$type)}`);
}

/** The tokens.css text tokens.json generates. Pure, so the unit test and `--check` compare the same output. */
export function buildTokensCss(tokens: TokenGroup): string {
  const theme: string[] = [];
  const section = (title: string) => theme.push(`${theme.length > 0 ? "\n" : ""}  /* ${title} */`);
  const decl = (name: string, value: string) => theme.push(`  --${name}: ${value};`);

  section("Colours (DESIGN.md colors)");
  for (const [name, token] of tokensOf(tokens.colors)) decl(`color-${name}`, color(tokens, token.$value));

  section("Font families (Fontsource, self-hosted); an optical size pins Inter's opsz axis; OpenType features");
  const fontsWithOpsz = new Set<string>();
  const fontsWithFeatures = new Set<string>();
  for (const [name, token] of tokensOf(tokens.font)) {
    decl(`font-${name}`, fontFamily(tokens, token.$value));
    const features = fontFeatures(token);
    if (features !== undefined) {
      decl(`font-${name}--font-feature-settings`, features);
      fontsWithFeatures.add(name);
    }
    const opsz = opticalSize(token);
    if (opsz !== undefined) {
      decl(`font-${name}--font-variation-settings`, `"opsz" ${round(opsz)}`);
      fontsWithOpsz.add(name);
    }
  }

  section("Type ramp (DESIGN.md typography): text-<role> sets size, line height, tracking and weight");
  const typeUtilities: string[] = [];
  for (const [name, token] of tokensOf(tokens.typography)) {
    const t = token.$value;
    if (!isRecord(t)) throw new Error(`typography.${name} is not a composite`);
    // Tailwind's --text-* sub-properties carry no font family, so each role also gets a `type-<role>` utility that sets
    // the whole role. A font token's family is a var(), so `font-<name>` and `type-<role>` never disagree.
    const family = fontFamily(tokens, t.fontFamily);
    const fontName = fontTokenName(t.fontFamily);
    const body = [`  font-family: ${fontName !== undefined ? `var(--font-${fontName})` : family};`];
    if (fontName !== undefined && fontsWithFeatures.has(fontName)) body.push(`  font-feature-settings: var(--font-${fontName}--font-feature-settings);`);
    if (fontName !== undefined && fontsWithOpsz.has(fontName)) body.push(`  font-variation-settings: var(--font-${fontName}--font-variation-settings);`);
    body.push(`  font-size: var(--text-${name});`, `  line-height: var(--text-${name}--line-height);`);
    if (t.letterSpacing !== undefined) body.push(`  letter-spacing: var(--text-${name}--letter-spacing);`);
    body.push(`  font-weight: var(--text-${name}--font-weight);`);
    const wrap = textWrap(token);
    if (wrap !== undefined) body.push(`  text-wrap: ${wrap};`);
    typeUtilities.push(`@utility type-${name} {\n${body.join("\n")}\n}`);
    decl(`text-${name}`, dimension(tokens, t.fontSize));
    decl(`text-${name}--line-height`, dimension(tokens, t.lineHeight));
    if (t.letterSpacing !== undefined) decl(`text-${name}--letter-spacing`, dimension(tokens, t.letterSpacing));
    decl(`text-${name}--font-weight`, String(t.fontWeight));
  }

  section("Radius tiers (DESIGN.md rounded); DEFAULT is the bare `rounded` class");
  for (const [name, token] of tokensOf(tokens.rounded)) decl(name === "DEFAULT" ? "radius" : `radius-${name}`, dimension(tokens, token.$value));

  section("Spacing, control and row heights, layout widths (DESIGN.md spacing)");
  for (const [name, token] of tokensOf(tokens.spacing)) decl(`spacing-${name}`, dimension(tokens, token.$value));

  section("Breakpoints (DESIGN.md Layout): `<name>:` from the width up, `max-<name>:` below it");
  for (const [name, token] of tokensOf(tokens.breakpoint)) decl(`breakpoint-${name}`, dimension(tokens, token.$value));

  section("Motion");
  const motion = tokens.motion;
  if (!isRecord(motion)) throw new Error("motion group is missing");
  // Tailwind has no theme namespace for durations, so each one also becomes a `duration-<name>` utility.
  const motionUtilities: string[] = [];
  for (const [name, token] of tokensOf(motion.duration)) {
    decl(`duration-${name}`, dimension(tokens, token.$value));
    motionUtilities.push(`@utility duration-${name} {\n  transition-duration: var(--duration-${name});\n}`);
  }
  for (const [name, token] of tokensOf(motion.ease)) {
    const v = resolveRef(tokens, token.$value);
    if (!Array.isArray(v) || v.length !== 4) throw new Error(`motion.ease.${name} must be four numbers`);
    decl(`ease-${name}`, `cubic-bezier(${v.map((n) => round(Number(n))).join(", ")})`);
  }
  if (!isRecord(motion.press)) throw new Error("motion.press is missing");
  decl("press-depth", dimension(tokens, motion.press.$value));
  motionUtilities.push("@utility press {\n  translate: 0 var(--press-depth);\n}");

  section("Focus ring (DESIGN.md: 2px platinum, offset 2px)");
  const focus = tokens.focus;
  if (!isRecord(focus) || !isRecord(focus.width) || !isRecord(focus.offset) || !isRecord(focus.color)) {
    throw new Error("focus needs a width, an offset and a color");
  }
  decl("focus-ring-width", dimension(tokens, focus.width.$value));
  decl("focus-ring-offset", dimension(tokens, focus.offset.$value));
  decl("focus-ring-color", color(tokens, focus.color.$value));
  const focusUtility =
    "@utility focus-ring {\n  outline: var(--focus-ring-width) solid var(--focus-ring-color);\n  outline-offset: var(--focus-ring-offset);\n}";

  const utilities: string[] = [];
  for (const [level, token] of tokensOf(tokens.elevation)) {
    const bg = token.background;
    const sh = token.shadow;
    if (!isRecord(bg) || !isRecord(sh)) throw new Error(`elevation.${level} needs a background and a shadow`);
    utilities.push(`@utility elev-${level} {\n  background: ${background(tokens, bg)};\n  box-shadow: ${shadow(tokens, sh.$value)};\n}`);
  }

  // Status halos: a hard ring of the colour at the halo's alpha (no blur, so never a coloured glow).
  const halos: string[] = [];
  const halo = tokens.halo;
  if (!isRecord(halo) || !isRecord(halo.width) || !isRecord(halo.alpha) || !isRecord(halo.colors)) {
    throw new Error("halo needs a width, an alpha and colors");
  }
  const haloAlpha = halo.alpha.$value;
  if (typeof haloAlpha !== "number" || haloAlpha <= 0 || haloAlpha > 1)
    throw new Error(`halo.alpha must be a number in (0, 1], got ${JSON.stringify(haloAlpha)}`);
  const haloWidth = dimension(tokens, halo.width.$value);
  for (const [name, token] of tokensOf(halo.colors)) {
    const ring = colorWithAlpha(tokens, token.$value, haloAlpha);
    halos.push(`@utility halo-${name} {\n  box-shadow: 0 0 0 ${haloWidth} ${ring};\n}`);
  }

  // The scrim behind e4 layers (sheets, dialogs): the page dimmed and blurred.
  const scrim = tokens.scrim;
  if (!isRecord(scrim) || !isRecord(scrim.color) || !isRecord(scrim.blur)) throw new Error("scrim needs a color and a blur");
  const scrimUtility = `@utility scrim {
  background: ${color(tokens, scrim.color.$value)};
  backdrop-filter: blur(${dimension(tokens, scrim.blur.$value)});
}`;

  // The translucent bars (the top bar, canvas toolbars): black at an alpha, blurring the content under them.
  const bar = tokens.bar;
  if (!isRecord(bar) || !isRecord(bar.color) || !isRecord(bar.blur)) throw new Error("bar needs a color and a blur");
  const barUtility = `@utility bar {
  background: ${color(tokens, bar.color.$value)};
  backdrop-filter: blur(${dimension(tokens, bar.blur.$value)});
}`;

  // The light pool (DESIGN.md Elevation rules: under the selected canvas step): a radial falloff to transparent.
  const pool = tokens.pool;
  if (!isRecord(pool) || !isRecord(pool.color)) throw new Error("pool needs a color");
  const poolUtility = `@utility light-pool {
  background: radial-gradient(closest-side, ${color(tokens, pool.color.$value)}, transparent);
}`;

  const materials: string[] = [];
  for (const [name, token] of tokensOf(tokens.material)) {
    const bg = token.background;
    if (!isRecord(bg)) throw new Error(`material.${name} needs a background`);
    materials.push(`@utility ${name} {\n  background: ${background(tokens, bg)};\n}`);
  }

  return [
    "/*",
    " * Generated from tokens.json by apps/studio-web/scripts/build-tokens.ts. Do not edit: change tokens.json and run",
    " * `node apps/studio-web/scripts/build-tokens.ts`. The unit suite and `--check` fail when this file is stale (AD-4).",
    " */",
    "@theme {",
    ...theme,
    "}",
    "",
    "/* Type ramp roles (DESIGN.md Typography): type-<role> sets family, features, optical size, size, line height, tracking, weight, wrap. */",
    typeUtilities.join("\n\n"),
    "",
    "/* Elevation (DESIGN.md Elevation & Depth): background plus ring, edge and shadow layers. */",
    utilities.join("\n\n"),
    "",
    "/* Status halos (DESIGN.md Components, Status dot): a hard ring in the dot's own colour. */",
    halos.join("\n\n"),
    "",
    "/* Materials (DESIGN.md Colors): platinum, a vertical gradient only on actions and checked states; raised, the secondary control fill. */",
    materials.join("\n\n"),
    "",
    "/* Light pool (DESIGN.md Elevation rules): the faint pool of light under the selected canvas step. */",
    poolUtility,
    "",
    "/* Scrim (DESIGN.md Elevation, e4): the page behind a sheet or dialog, dimmed and blurred. */",
    scrimUtility,
    "",
    "/* Bar (DESIGN.md Elevation rules): the top bar and canvas toolbars, translucent black with a backdrop blur. */",
    barUtility,
    "",
    "/* Motion (EXPERIENCE.md): duration-<name> sets a transition's duration; press moves a pressed button down. */",
    motionUtilities.join("\n\n"),
    "",
    "/* Focus (DESIGN.md Do's): apply it under focus-visible, as `focus-visible:focus-ring`. */",
    focusUtility,
    "",
  ].join("\n");
}

export function readTokens(): TokenGroup {
  return JSON.parse(readFileSync(TOKENS_JSON_PATH, "utf8")) as TokenGroup;
}

function main(argv: string[]): number {
  const expected = buildTokensCss(readTokens());
  if (argv.includes("--check")) {
    // `--css <path>` checks another copy of tokens.css (the tests check a hand-edited copy this way).
    const cssIndex = argv.indexOf("--css");
    const cssPath = cssIndex >= 0 && argv[cssIndex + 1] ? resolve(argv[cssIndex + 1]!) : TOKENS_CSS_PATH;
    let actual = "";
    try {
      actual = readFileSync(cssPath, "utf8");
    } catch {
      actual = "";
    }
    if (actual.replace(/\r\n/g, "\n") !== expected) {
      console.error("build-tokens: src/design/tokens.css is stale or hand-edited. Run `node apps/studio-web/scripts/build-tokens.ts`.");
      return 1;
    }
    console.log("build-tokens: tokens.css matches tokens.json");
    return 0;
  }
  writeFileSync(TOKENS_CSS_PATH, expected);
  console.log("build-tokens: wrote src/design/tokens.css");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
