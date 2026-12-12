// Story 13.7 (audit P2-1, P2-27): one way to say when something happened, everywhere. An age for lists and meta lines
// ("just now", "5 min ago", "3 h ago", "2 d ago"), an absolute time in UTC for tooltips and sentences ("14:02 UTC on
// 30 Nov 2026") and a date ("30 Nov 2026"). A time that doesn't parse gives nothing, never the raw value.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago"; empty for a time that doesn't parse. */
export function relativeAge(iso: string | null | undefined, now: number): string {
  const at = parse(iso);
  if (!at) return "";
  const elapsed = Math.max(0, now - at.getTime());
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}

/** "30 Nov 2026" (UTC); undefined for a time that doesn't parse. */
export function absoluteDate(iso: string | null | undefined): string | undefined {
  const at = parse(iso);
  return at ? `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}` : undefined;
}

/** "14:02 UTC on 30 Nov 2026"; undefined for a time that doesn't parse. */
export function absoluteTime(iso: string | null | undefined): string | undefined {
  const at = parse(iso);
  if (!at) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC on ${absoluteDate(iso)}`;
}
