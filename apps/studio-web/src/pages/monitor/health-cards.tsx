import { MONITOR_COPY } from "../../copy/monitor.ts";
import { HealthCard } from "../../ui/health-card.tsx";
import { HEALTH_CARD_IDS, healthCards } from "./health-face.ts";
import type { EnvironmentHealthPayload } from "../../api.ts";

// Story 11.6: the six health cards in a grid, three to a row: each card's face from the summary (health-face.ts), or
// skeletons at the same layout while the summary loads.

export function HealthCards({ label, summary }: { label: string; summary: EnvironmentHealthPayload | null }) {
  if (!summary) {
    return (
      <section aria-label={label} aria-busy="true" data-testid="monitor-cards" data-loading className="grid min-w-0 grid-cols-3 gap-3">
        {HEALTH_CARD_IDS.map((id) => (
          <HealthCard key={id} title={MONITOR_COPY.cards[id].title} value="" loading />
        ))}
      </section>
    );
  }
  return (
    <section aria-label={label} data-testid="monitor-cards" className="grid min-w-0 grid-cols-3 gap-3">
      {healthCards(summary).map((card) => (
        <HealthCard
          key={card.id}
          title={card.title}
          {...(card.term ? { term: card.term } : {})}
          value={card.value}
          {...(card.valueLabel ? { valueLabel: card.valueLabel } : {})}
          {...(card.unit ? { unit: card.unit } : {})}
          detail={card.detail}
          {...(card.status ? { status: card.status } : {})}
          quiet={card.quiet}
          testId={`monitor-card-${card.id}`}
          valueTestId={`monitor-card-value-${card.id}`}
        />
      ))}
    </section>
  );
}
