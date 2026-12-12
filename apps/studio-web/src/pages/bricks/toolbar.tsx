import { FlaskIcon, LockSimpleIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { BRICKS_COPY, brickCategoryName } from "../../copy/bricks.ts";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";
import { Input } from "../../ui/input.tsx";

// Story 10.1 (EXPERIENCE.md Bricks, State Patterns; AD-2, AD-13): the row under the Bricks tabs. Search, the category
// chips (All plus the categories the tab has) and, on Catalog, "Include experimental"; all of them live in the URL, so
// the page passes the values and the changes. A viewer's lock and the reason sit at its end.

export interface BricksToolbarProps {
  query: string;
  onQueryChange: (query: string) => void;
  /** The chips to offer, by category id. None: no chips (Imported APIs). */
  categories: string[];
  /** The pressed category id, or "" for All. */
  category: string;
  onCategoryChange: (category: string) => void;
  /** Absent where the toggle means nothing (In your app lists every brick it has). */
  experimental?: { pressed: boolean; onChange: (pressed: boolean) => void };
  /** Why this person can't change the project (a viewer), if they can't. */
  readOnlyReason: string | null;
}

export function BricksToolbar({ query, onQueryChange, categories, category, onCategoryChange, experimental, readOnlyReason }: BricksToolbarProps) {
  return (
    <div data-testid="bricks-toolbar" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <Input
          type="search"
          icon={MagnifyingGlassIcon}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={BRICKS_COPY.searchPlaceholder}
          aria-label={BRICKS_COPY.searchLabel}
          data-testid="bricks-search-input"
          className="max-w-inspector-max min-w-0 flex-1"
        />
        <span className="flex-1" />
        {readOnlyReason ? (
          <span data-testid="bricks-read-only" className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
            <span>{readOnlyReason}</span>
          </span>
        ) : null}
      </div>
      {categories.length > 0 || experimental ? (
        <div className="flex min-w-0 items-start gap-3">
          {categories.length > 0 ? (
            <ChipGroup label={BRICKS_COPY.categoriesLabel} className="flex-1">
              <FilterChip pressed={category === ""} onClick={() => onCategoryChange("")} data-testid="bricks-category-all">
                {BRICKS_COPY.allCategories}
              </FilterChip>
              {categories.map((id) => (
                <FilterChip
                  key={id}
                  pressed={category === id}
                  onClick={() => onCategoryChange(category === id ? "" : id)}
                  data-testid={`bricks-category-${id}`}
                >
                  {brickCategoryName(id)}
                </FilterChip>
              ))}
            </ChipGroup>
          ) : (
            <span className="flex-1" />
          )}
          {experimental ? (
            <FilterChip
              icon={FlaskIcon}
              pressed={experimental.pressed}
              onClick={() => experimental.onChange(!experimental.pressed)}
              data-testid="bricks-experimental-toggle"
            >
              {BRICKS_COPY.includeExperimental}
            </FilterChip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
