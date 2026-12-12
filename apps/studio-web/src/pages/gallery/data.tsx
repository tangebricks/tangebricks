import { CoinsIcon, TableIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { TableList } from "../../ui/table-list.tsx";
import type { TableListGroup } from "../../ui/table-list.tsx";

// Story 10.7: the table list (EXPERIENCE.md Data; component-specs 9), in each state. Every cell carries
// `data-testid="gallery-data-<component>-<state>"`. No author mark here: it reads as a live highlight to the tells check.

function State({ component, state, label, children }: { component: string; state: string; label: string; children: ReactNode }) {
  return (
    <div data-testid={`gallery-data-${component}-${state}`} className="flex w-sidebar-width min-w-0 flex-col items-stretch gap-2">
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

const GROUPS: TableListGroup[] = [
  {
    id: "tables",
    items: [
      { id: "users", name: "users", icon: TableIcon },
      { id: "invoices", name: "invoices", icon: TableIcon, tags: [{ status: "ok", word: "Added" }] },
      { id: "orders", name: "orders", icon: TableIcon, tags: [{ status: "warn", word: "Needs attention" }] },
      { id: "projects", name: "projects", icon: TableIcon },
    ],
  },
  {
    id: "ledgers",
    label: "System ledgers",
    items: [
      { id: "wallet-ledger", name: "Wallet and usage", plain: true, icon: CoinsIcon, locked: true },
      { id: "credit_ledger", name: "credit_ledger", icon: TableIcon, locked: true },
      { id: "a_very_long_table_name_that_does_not_fit", name: "a_very_long_table_name_that_does_not_fit", icon: TableIcon, locked: true },
    ],
  },
];

function ListDemo() {
  const [selected, setSelected] = useState<string | null>("users");
  return <TableList label="Data tables" groups={GROUPS} selectedId={selected} onSelect={(id) => setSelected(id)} />;
}

export function DataGallery() {
  return (
    <section aria-labelledby="gallery-data-heading" className="mt-10">
      <h2 id="gallery-data-heading" className="type-h2">
        Data
      </h2>
      <div className="mt-4 flex min-w-0 flex-wrap items-start gap-8">
        <State component="table-list" state="groups" label="Tables, then System ledgers; tags and locks">
          <ListDemo />
        </State>
        <State component="table-list" state="no-selection" label="No selection yet">
          <TableList label="Data tables, nothing selected" groups={[GROUPS[0]!]} onSelect={() => undefined} />
        </State>
      </div>
    </section>
  );
}
