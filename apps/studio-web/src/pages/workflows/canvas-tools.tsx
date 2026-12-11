import { ListBulletsIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import type { Ref } from "react";
import { CANVAS_TOOLS_COPY } from "../../copy/workflow-page.ts";
import { Button } from "../../ui/button.tsx";
import { Input } from "../../ui/input.tsx";

// Story 13.3 (audit P0-6): the slim row above the canvas, on the shared primitives. Find a step (ui/Input; Ctrl+F on
// the canvas focuses it), the outline toggle (its state is aria-pressed, never its label), and, after a test run,
// clearing the run's marks from the steps. Wiring is 'Connect to…' (C on a step); counts and strips are gone.

export interface CanvasToolsProps {
  search: string;
  onSearch: (value: string) => void;
  searchRef: Ref<HTMLInputElement>;
  outline: boolean;
  onOutline: (next: boolean) => void;
  /** Clears the last test run's marks; absent when there are none to clear. */
  onClearRun?: (() => void) | null;
}

export function CanvasTools({ search, onSearch, searchRef, outline, onOutline, onClearRun }: CanvasToolsProps) {
  return (
    <div role="group" aria-label={CANVAS_TOOLS_COPY.label} data-testid="canvas-tools" className="flex min-w-0 flex-wrap items-center gap-2">
      <Input
        ref={searchRef}
        type="search"
        size="dense"
        icon={MagnifyingGlassIcon}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        placeholder={CANVAS_TOOLS_COPY.findPlaceholder}
        aria-label={CANVAS_TOOLS_COPY.find}
        data-testid="workflow-node-search"
        className="w-64 max-w-full"
      />
      <Button
        variant="ghost"
        size="dense"
        icon={ListBulletsIcon}
        aria-pressed={outline}
        data-testid="workflow-outline-toggle"
        onClick={() => onOutline(!outline)}
      >
        {CANVAS_TOOLS_COPY.outline}
      </Button>
      {onClearRun ? (
        <Button variant="ghost" size="dense" data-testid="clear-workflow-telemetry-button" onClick={onClearRun}>
          {CANVAS_TOOLS_COPY.clearRun}
        </Button>
      ) : null}
    </div>
  );
}
