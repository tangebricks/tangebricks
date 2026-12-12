import { NEW_PROJECT_COPY } from "../copy/projects.ts";

// Story 13.2: the New project dialog's name step. A person types a name ("Invoice tool"); the project's slug, which
// is its address and id (`/p/invoice-tool`), is made from it. The slug follows the server's rule (the blueprint's
// PROJECT_SLUG_PATTERN: a lowercase letter, then up to 39 lowercase letters, digits or dashes); the name is kept as the
// project's display name (64 characters at most, as Settings saves it).

const PROJECT_SLUG_RULE = /^[a-z][a-z0-9-]{0,39}$/;
const PROJECT_NAME_MAX = 64;
const RESERVED_SLUGS: ReadonlySet<string> = new Set(["default"]);

/** The slug a name gives: lowercase, accents dropped, runs of anything else as one dash, at most 40 characters. */
export function slugFromName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

/** Why the name can't be used yet, in a sentence that says what to do; null when it can. */
export function nameProblem(name: string, taken: readonly string[]): string | null {
  const copy = NEW_PROJECT_COPY.problems;
  const trimmed = name.trim();
  if (trimmed === "") return copy.empty;
  if (trimmed.length > PROJECT_NAME_MAX) return copy.tooLong(PROJECT_NAME_MAX);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return copy.hidden;
  const slug = slugFromName(trimmed);
  if (!PROJECT_SLUG_RULE.test(slug)) return copy.noLetter;
  if (RESERVED_SLUGS.has(slug)) return copy.reserved(slug);
  if (taken.includes(slug)) return copy.taken(slug);
  return null;
}
