import { cn } from "./lib/utils.ts";

// Chip list (component-specs 3; EXPERIENCE.md Bricks, story 10.2): what a brick adds (routes, steps, tables) as small
// read-only chips under a label. Chips are not controls: no hover, no focus. Paths and table names are mono.

export interface ChipListProps {
  /** Names the list for assistive technology and shows above the chips ("Routes"). */
  label: string;
  items: readonly string[];
  /** Mono for paths, ids and table names. */
  mono?: boolean;
  /** Layout classes only. */
  className?: string;
}

export function ChipList({ label, items, mono = false, className }: ChipListProps) {
  return (
    <div data-slot="chip-list" className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <span className="type-caption text-text-muted">{label}</span>
      <ul aria-label={label} className="flex min-w-0 flex-wrap gap-1.5">
        {items.map((item) => (
          <li
            key={item}
            className={cn(
              "inline-flex h-tag-height max-w-full min-w-0 items-center rounded-sm bg-surface-3 px-2 ring-1 ring-border-2 ring-inset",
              mono ? "type-mono text-text-primary" : "type-caption text-text-primary",
            )}
          >
            <span className="truncate">{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
