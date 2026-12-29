// Story 14.16: the app's own `hono` in the upgrade. Every brick is built with one exact hono, and the app mounts the
// bricks' Hono apps in its own, so a second copy in node_modules fails the app's type check. The upgrade therefore keeps
// one copy: it raises an older pin to the version the packages will be built with, and when some package stays on another
// version (a brick held back), adds npm's `overrides` entry `"hono": "$hono"`, which gives every package the app's copy.
// It never lowers the app's hono, never moves it to another major without `--accept-major hono`, and leaves a range or
// version that is new enough, and the user's own override, as they are.
import ts from "typescript";
import { compareSemver, parseSemver, satisfiesSemver } from "@tangebricks/assembler";

const HONO = "hono";
/** The override that points at the app's own dependency, so there is one version to keep. */
const OVERRIDE = "$hono";

/** What a package that will be in the app says about hono: an exact dependency (a brick) or a peer range (the sdk). */
export interface HonoUser {
  /** `<package> <version>`, for the report. */
  label: string;
  dependency?: string | undefined;
  peer?: string | undefined;
}

export interface HonoPlan {
  /** The new value of `dependencies.hono`, when it is raised. */
  pin: { from: string; to: string } | undefined;
  /** `overrides.hono` is added. */
  override: boolean;
  /** The app's range takes the needed version but its lockfile holds an older one: `npm update hono` after the install. */
  update: boolean;
  /** What the preview prints about a change. */
  lines: string[];
  /** Why the app's hono is left as it is although the packages are built with another. */
  leftAlone: string | undefined;
}

export interface HonoPackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

interface Spec {
  /** What stands before the version: "" for an exact pin. */
  operator: "" | "^" | "~" | ">=";
  /** The lowest version it takes. */
  lowest: string;
  /** The same as a range satisfiesSemver reads. */
  range: string;
}

/** An exact version, or a one-part range (`^4.13.20`, `~4.13`, `4.x`, `>=4.13.20`); undefined for anything else. */
export function readSpec(raw: string): Spec | undefined {
  const m = /^(\^|~|>=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/i.exec(raw.trim());
  if (!m) return undefined;
  const operator = (m[1] ?? "") as Spec["operator"];
  const number = (part: string | undefined) => (part !== undefined && /^\d+$/.test(part) ? part : undefined);
  const minor = number(m[3]);
  const patch = minor === undefined ? undefined : number(m[4]);
  const lowest = `${m[2]}.${minor ?? 0}.${patch ?? 0}`;
  if (operator === "" && patch !== undefined) return { operator, lowest, range: lowest };
  if (operator === ">=") return { operator, lowest, range: `>=${lowest}` };
  // Without a minor every operator means the whole major; without a patch, no operator means the whole minor.
  const wide = minor === undefined || operator === "^" ? "^" : "~";
  return { operator: wide, lowest, range: `${wide}${lowest}` };
}

const major = (version: string) => parseSemver(version)!.major;
const newest = (versions: readonly string[]) => versions.reduce<string | undefined>((a, b) => (a && compareSemver(a, b) >= 0 ? a : b), undefined);

function named(users: readonly HonoUser[]): string {
  const labels = users.map((u) => u.label);
  return labels.length > 3 ? `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more` : labels.join(", ");
}

/**
 * What the upgrade does to the app's hono. `users` are the app's @tangebricks packages as they will be after it,
 * `installed` the hono the app's lockfile (or node_modules) holds, `moving` whether any package moves.
 */
export function planHono(input: {
  pkg: HonoPackageJson;
  users: readonly HonoUser[];
  installed: string | undefined;
  /** Every other package in the lockfile that names hono, and the range it takes: the override would apply to it too. */
  others?: ReadonlyArray<{ label: string; range: string }>;
  moving: boolean;
  accept: readonly string[];
}): HonoPlan {
  const none: HonoPlan = { pin: undefined, override: false, update: false, lines: [], leftAlone: undefined };
  const spec = input.pkg.dependencies?.[HONO];
  const lowestOf = (u: HonoUser) =>
    newest([u.dependency, u.peer].flatMap((s) => (s === undefined ? [] : [readSpec(s)?.lowest])).filter((v) => v !== undefined));
  const known = input.users.filter((u) => lowestOf(u) !== undefined);
  const needed = newest(known.map((u) => lowestOf(u)!));
  if (spec === undefined || needed === undefined) return none;
  const wanting = known.filter((u) => lowestOf(u) === needed);
  const builtWith = `${needed}, which ${named(wanting)} ${wanting.length === 1 ? "is" : "are"} built with`;

  const app = readSpec(spec);
  if (!app) return { ...none, leftAlone: `hono: "${spec}" is not an exact version or a simple range; check that it gives ${builtWith}` };
  // ">=4.13.20" also takes hono 5: `npm update` or the override would carry the app and every brick over a major.
  if (app.operator === ">=") {
    if (known.every((u) => u.dependency === undefined || u.dependency === input.installed)) return none;
    return {
      ...none,
      leftAlone:
        `hono: "${spec}" also takes the next major, so the upgrade does not move it. The type check can fail while the app has another hono ` +
        `than ${builtWith}: set it to "^${needed}" and run again`,
    };
  }
  const fits = satisfiesSemver(needed, app.range);
  const older = !fits && compareSemver(app.lowest, needed) < 0;
  if (older && major(app.lowest) < major(needed) && !input.accept.some((a) => a === HONO || a === `${HONO}@${major(needed)}`))
    return {
      ...none,
      leftAlone:
        `hono: ${spec} is an older major than ${builtWith}. A major can break your own routes, so it is not raised, and the ` +
        "type check can fail until it is: read hono's migration guide, then run again with --accept-major hono",
    };
  if (!older && major(app.lowest) > major(needed)) return { ...none, leftAlone: `hono: ${spec} is a newer major than ${builtWith}` };

  const own = Object.entries(input.pkg.overrides ?? {}).filter(([key]) => key === HONO || key.startsWith(`${HONO}@`));
  const overridden = own.length === 1 && own[0]![0] === HONO && own[0]![1] === OVERRIDE;
  if (own.length > 0 && !overridden)
    return older ? { ...none, leftAlone: `hono: package.json has its own overrides for hono, so ${spec} is not raised; set both to ${builtWith}` } : none;

  const pin = older ? { from: spec, to: `${app.operator}${needed}` } : undefined;
  const exact = app.operator === "";
  const final = older ? needed : app.lowest;
  const update = !exact && input.installed !== undefined && parseSemver(input.installed) !== null && compareSemver(input.installed, needed) < 0;
  // A package pinned to another version than the app ends up with gets a copy of its own, unless the override is there.
  const apart = known.filter((u) => u.dependency !== undefined && (!exact || u.dependency !== final));
  const sameMajor = apart.every((u) => major(readSpec(u.dependency!)?.lowest ?? needed) === major(final));
  const changing = input.moving || pin !== undefined || update;
  // npm applies the override to the whole tree, so a package that does not take the app's hono rules it out.
  const refusing = (input.others ?? []).filter((o) => {
    const range = readSpec(o.range)?.range;
    return range === undefined || !satisfiesSemver(final, range);
  });
  const wanted = !overridden && apart.length > 0 && changing;
  const override = wanted && sameMajor && refusing.length === 0;
  const lines: string[] = [];
  if (pin) lines.push(`hono ${pin.from} -> ${pin.to} (the app's own pin, to match ${named(wanting)})`);
  if (update) lines.push(`hono: "${pin?.to ?? spec}" stays in package.json; the lockfile's ${input.installed} is updated within it (npm update hono)`);
  if (override)
    lines.push(`hono: adds "overrides": { "hono": "$hono" } to package.json, so every package uses the app's copy, not a second one (${named(apart)})`);
  if (wanted && !override)
    lines.push(
      `hono: ${named(apart)} can keep a second copy, and the type check can then fail. No npm override is added, because ` +
        (sameMajor ? refusing.map((o) => `${o.label} takes hono "${o.range}"`).join(", ") : `they are built with another major than ${final}`),
    );
  return { pin, override, update, lines, leftAlone: undefined };
}

/** The members of an object in package.json, by position, so an edit leaves the rest of the text as the user wrote it. */
const member = (object: ts.ObjectLiteralExpression, name: string) =>
  object.properties.filter(ts.isPropertyAssignment).findLast((p) => ts.isStringLiteral(p.name) && p.name.text === name)?.initializer;

/** package.json with the plan's hono: the pin replaced in place and the override inserted; every other character stays. */
export function withHono(packageText: string, plan: HonoPlan): string {
  if (!plan.pin && !plan.override) return packageText;
  const source = ts.parseJsonText("package.json", packageText);
  const root = source.statements[0]?.expression;
  if (!root || !ts.isObjectLiteralExpression(root)) throw new Error("package.json is not an object");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  if (plan.pin) {
    const dependencies = member(root, "dependencies");
    const pin = dependencies && ts.isObjectLiteralExpression(dependencies) ? member(dependencies, HONO) : undefined;
    if (!pin || !ts.isStringLiteral(pin) || pin.text !== plan.pin.from) throw new Error(`package.json: expected dependencies.hono to be "${plan.pin.from}"`);
    edits.push({ start: pin.getStart(source), end: pin.end, text: JSON.stringify(plan.pin.to) });
  }
  if (plan.override) {
    const newline = packageText.includes("\r\n") ? "\r\n" : "\n";
    const indent = /^([ \t]+)"/m.exec(packageText)?.[1] ?? "  ";
    const overrides = member(root, "overrides");
    const inside = overrides && ts.isObjectLiteralExpression(overrides) ? overrides : undefined;
    if (overrides && !inside) throw new Error("package.json: overrides is not an object");
    const entry = `${indent}${indent}"${HONO}": "${OVERRIDE}"`;
    const object = inside ?? root;
    const text = inside ? entry : `${indent}"overrides": {${newline}${entry}${newline}${indent}}`;
    const last = object.properties.at(-1);
    // After the last member, or as the only one of an empty object.
    if (last) edits.push({ start: last.end, end: last.end, text: `,${newline}${text}` });
    else edits.push({ start: object.getStart(source), end: object.end, text: `{${newline}${text}${newline}${inside ? indent : ""}}` });
  }
  let text = packageText;
  for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  return text;
}
