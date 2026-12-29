import { PowerIcon } from "@phosphor-icons/react";
import { retiredBrick } from "@tangebricks/assembler";
import { RETIRED_BRICK_COPY } from "../../copy/bricks.ts";
import { Callout } from "../../ui/callout.tsx";

// Story 14.5: a project saved before a brick was retired still lists it, and the catalog has no card for it. The Bricks
// page and the inspector say what replaced it and offer Turn off, which opens the ordinary turn-off sheet.

/** Says a brick was retired and what replaces it. `onTurnOff` is absent for a person who may not change the project now. */
export function RetiredBrickNotice({ brickId, onTurnOff }: { brickId: string; onTurnOff?: (brickId: string) => void }) {
  const retired = retiredBrick(brickId);
  if (!retired) return null;
  return (
    <div data-testid={`retired-brick-${brickId}`}>
      <Callout
        variant="warn"
        title={RETIRED_BRICK_COPY.title(brickId, retired.replacement)}
        {...(onTurnOff ? { action: { label: RETIRED_BRICK_COPY.turnOff(brickId), icon: PowerIcon, onClick: () => onTurnOff(brickId) } } : {})}
      >
        {RETIRED_BRICK_COPY.body(retired.replacement)}
      </Callout>
    </div>
  );
}
