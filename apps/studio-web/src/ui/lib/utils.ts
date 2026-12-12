import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import tokens from "../../design/tokens.json";

// `cn()` (AD-5): clsx, then tailwind-merge taught Studio's token names, read from tokens.json so they never drift.
// Without this, tailwind-merge would read `text-micro` (a size) and `text-text-primary` (a colour) as the same group and
// drop one of them, and it would not know that `elev-2` replaces `elev-sunk` or that `type-label` replaces `type-body`.

const keys = (group: object) => Object.keys(group).filter((k) => !k.startsWith("$"));

const colors = keys(tokens.colors);
const typeRoles = keys(tokens.typography);
const spacing = keys(tokens.spacing);
const radii = keys(tokens.rounded).filter((k) => k !== "DEFAULT");
const elevations = keys(tokens.elevation);
const materials = keys(tokens.material);
const durations = keys(tokens.motion.duration);
const halos = keys(tokens.halo.colors);

const twMerge = extendTailwindMerge<"type-role" | "elevation" | "halo" | "motion-duration" | "focus-ring" | "press">({
  extend: {
    theme: {
      color: colors,
      text: typeRoles,
      spacing,
      radius: radii,
    },
    classGroups: {
      "type-role": [{ type: typeRoles }],
      // An elevation level and a material both set the background and the shadow: the last one wins.
      elevation: [{ elev: elevations }, ...materials],
      halo: [{ halo: halos }],
      "motion-duration": [{ duration: durations }],
      "focus-ring": ["focus-ring"],
      press: ["press"],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * The focus ring every interactive part shows (DESIGN.md: 2px platinum, offset 2px). It appears at once: keyboard
 * moves are never animated (EXPERIENCE.md motion), so a focused control drops its hover transition.
 */
export const FOCUS_RING = "outline-hidden focus-visible:focus-ring focus-visible:transition-none";

/**
 * How floating layers (tooltip, menu, popover, select and combobox lists) enter and leave: a fade plus 6px towards
 * their trigger, ease-out. Reduced motion keeps the fade only.
 */
export const POPUP_MOTION =
  "transition duration-base ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 " +
  "motion-safe:data-[side=bottom]:data-starting-style:-translate-y-1.5 motion-safe:data-[side=top]:data-starting-style:translate-y-1.5 " +
  "motion-safe:data-[side=left]:data-starting-style:translate-x-1.5 motion-safe:data-[side=right]:data-starting-style:-translate-x-1.5 " +
  "motion-reduce:transition-opacity";

/** How long a fix-it jump highlights its field, in ms (tokens.json motion.duration.highlight). */
export const HIGHLIGHT_MS = tokens.motion.duration.highlight.$value.value;

/** Hover changes light only (ring and surface), over the fast duration; nothing moves under reduced motion. */
export const HOVER_MOTION = "transition duration-fast ease-out motion-reduce:transition-none";

/**
 * How e4 layers enter and leave: the scrim fades, and the panel fades plus 6px (a sheet from the right, a dialog from
 * below), over the slow duration. Reduced motion keeps the fades only.
 */
export const SCRIM_MOTION = "transition-opacity duration-slow ease-out data-starting-style:opacity-0 data-ending-style:opacity-0";
export const SHEET_MOTION =
  "transition duration-slow ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 " +
  "motion-safe:data-starting-style:translate-x-1.5 motion-safe:data-ending-style:translate-x-1.5 motion-reduce:transition-opacity";
export const DIALOG_MOTION =
  "transition duration-base ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 " +
  "motion-safe:data-starting-style:translate-y-1.5 motion-safe:data-ending-style:translate-y-1.5 motion-reduce:transition-opacity";
/** A floating card that mounts open (Inbox pop-up, toast content): it fades in plus 6px, or only fades. */
export const ENTER_MOTION = "transition duration-slow ease-out starting:opacity-0 motion-safe:starting:-translate-y-1.5 motion-reduce:transition-opacity";

/** A layout breakpoint from tokens.json, in px (story 12.1: `phone`, 1024; `hints`, 1180; `sidebar`, 1280). */
export function breakpointPx(name: keyof typeof tokens.breakpoint): number {
  const token = tokens.breakpoint[name] as { $value: { value: number } };
  return token.$value.value;
}
