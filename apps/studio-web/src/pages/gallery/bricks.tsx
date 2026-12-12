import { BrainIcon, CoinsIcon, CreditCardIcon, FlaskIcon, PlugIcon, PlugsConnectedIcon, PlusIcon, PowerIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { BrickCard } from "../../ui/brick-card.tsx";
import { ChipList } from "../../ui/chip-list.tsx";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";

// Story 10.1: the brick card and the filter chip (component-specs 5, 9; EXPERIENCE.md Bricks), each in every state.
// Every cell carries `data-testid="gallery-bricks-<component>-<state>"` and `data-bricks-gallery-cell`, which
// e2e/gallery.spec.ts checks against its list.

function State({ component, state, label, children }: { component: string; state: string; label: string; children: ReactNode }) {
  return (
    <div data-testid={`gallery-bricks-${component}-${state}`} data-bricks-gallery-cell className="flex min-w-0 flex-col items-stretch gap-2">
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

const WALLET = { name: "Credit wallet", summary: "Balances, top-ups and spending, with a ledger you can audit.", icon: CoinsIcon, version: "2.3.0" };

function ChipsDemo() {
  const [category, setCategory] = useState("");
  const [experimental, setExperimental] = useState(false);
  return (
    <div className="flex min-w-0 items-start gap-3">
      <ChipGroup label="Categories" className="flex-1">
        <FilterChip pressed={category === ""} onClick={() => setCategory("")}>
          All
        </FilterChip>
        {["Accounts", "Money", "AI", "Apps"].map((name) => (
          <FilterChip key={name} pressed={category === name} onClick={() => setCategory(category === name ? "" : name)}>
            {name}
          </FilterChip>
        ))}
      </ChipGroup>
      <FilterChip icon={FlaskIcon} pressed={experimental} onClick={() => setExperimental(!experimental)}>
        Include experimental
      </FilterChip>
    </div>
  );
}

export function BricksGallery() {
  const [selected, setSelected] = useState(true);
  return (
    <section aria-labelledby="gallery-bricks-heading" data-testid="gallery-bricks" className="mt-10">
      <h2 id="gallery-bricks-heading" className="type-h2">
        Bricks
      </h2>
      <p className="mt-1 type-caption text-text-secondary">
        Brick cards, filter chips and chip lists. A card shows its state as a dot and a word, and the selected brick is lit.
      </p>

      <div className="mt-4 grid grid-cols-3 gap-x-6 gap-y-6 rounded-md p-8 elev-1">
        <State component="brick-card" state="on" label="On, with its version">
          <BrickCard {...WALLET} state="on" onOpen={() => undefined} action={{ label: "Turn off", icon: PowerIcon, onClick: () => undefined }} />
        </State>
        <State component="brick-card" state="needs-setup" label="Needs setup">
          <BrickCard
            name="Billing"
            summary="Subscriptions and one-off payments through Stripe."
            icon={CreditCardIcon}
            version="1.8.0"
            state="needs-setup"
            onOpen={() => undefined}
            action={{ label: "Turn off", icon: PowerIcon, onClick: () => undefined }}
          />
        </State>
        <State component="brick-card" state="off" label="Off, beta">
          <BrickCard
            name="AI gateway"
            summary="One endpoint for AI models, with spending limits per user."
            icon={BrainIcon}
            maturity="beta"
            state="off"
            onOpen={() => undefined}
            action={{ label: "Turn on", icon: PlusIcon, onClick: () => undefined }}
          />
        </State>
        <State component="brick-card" state="selected" label="Selected (lit); click to toggle">
          <BrickCard {...WALLET} state="on" selected={selected} onOpen={() => setSelected(!selected)} />
        </State>
        <State component="brick-card" state="experimental" label="Experimental">
          <BrickCard
            name="Scripting sandbox"
            summary="Runs your own code in an isolated Worker."
            icon={FlaskIcon}
            maturity="experimental"
            state="off"
            onOpen={() => undefined}
          />
        </State>
        <State component="brick-card" state="busy" label="Action disabled, with the reason">
          <BrickCard
            {...WALLET}
            state="off"
            onOpen={() => undefined}
            action={{ label: "Turn on", icon: PlusIcon, onClick: () => undefined, disabledReason: "Another change is still saving." }}
          />
        </State>
        <State component="brick-card" state="review-added" label="Review: added">
          <BrickCard {...WALLET} state="on" review="added" onOpen={() => undefined} />
        </State>
        <State component="brick-card" state="review-removed" label="Review: removed">
          <BrickCard {...WALLET} state="off" review="removed" onOpen={() => undefined} />
        </State>
        <State component="brick-card" state="author" label="A recent change, with its author">
          <BrickCard {...WALLET} state="on" author={{ label: "Claude Code", agent: true }} onOpen={() => undefined} />
        </State>
        <State component="brick-card" state="app" label="An app: read-only, points to Connections">
          <BrickCard
            name="Stripe"
            summary="Payments, customers and invoices."
            icon={PlugsConnectedIcon}
            maturity="beta"
            note="Apps connect through Connections. They can't be turned on here."
            action={{ label: "Open Connections", icon: PlugIcon, onClick: () => undefined }}
          />
        </State>
        <State component="brick-card" state="imported" label="An imported API, with its facts">
          <BrickCard
            name="Petstore"
            icon={PlugIcon}
            tag="Imported"
            facts={[
              { label: "Host", value: "api.petstore.example" },
              { label: "Operations", value: "12" },
            ]}
          />
        </State>
        <State component="brick-card" state="long" label="Long name and summary">
          <BrickCard
            name="Usage limits per workspace and per signed-in user"
            summary="Rate-limit and cap calls per user or workspace, with a daily and a monthly allowance, and a clear message when a call is refused."
            icon={CoinsIcon}
            version="1.1.0"
            state="off"
            onOpen={() => undefined}
          />
        </State>
        <State component="filter-chip" state="group" label="Category chips and a toggle chip">
          <ChipsDemo />
        </State>
        <State component="chip-list" state="adds" label="What a brick adds: routes, steps and tables">
          <div className="flex min-w-0 flex-col gap-3">
            <ChipList label="Routes" items={["/api/wallet", "/api/payments"]} mono />
            <ChipList label="Workflow steps" items={["Debit credits", "Credit wallet"]} />
            <ChipList label="Tables" items={["credit_wallets", "credit_ledger"]} mono />
          </div>
        </State>
      </div>
    </section>
  );
}
