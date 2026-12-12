import { CubeIcon, DatabaseIcon, FlowArrowIcon, PlugsIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Link } from "../../ui/link.tsx";
import { Tag } from "../../ui/tag.tsx";
import { CONTENT_NAMES } from "./state.ts";

// Story 8.8 (EXPERIENCE.md Overview, What's in your app): the bricks, data tables, workflows and connections the app is
// made of, as plain counts and up to five names each, every name a link to its own page (AD-2) and its state inline
// when it needs attention. Each group ends with a link to the page that lists them all.

type Search = { env?: "production" | "sandbox" };

export interface ContentItem {
  id: string;
  name: string;
  /** Shown as a warn tag beside the name ("Needs setup"). */
  attention?: string;
}

export interface WhatsInYourAppProps {
  project: string;
  search: Search;
  bricks: ContentItem[];
  tables: ContentItem[];
  workflows: ContentItem[];
  connections: ContentItem[];
}

function Group({
  id,
  title,
  icon: GroupIcon,
  count,
  empty,
  all,
  children,
}: {
  id: string;
  title: string;
  icon: Icon;
  count: number;
  empty: string;
  all: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={`overview-contents-${id}`}
      data-testid={`overview-contents-${id}`}
      data-count={count}
      className="flex min-w-0 flex-col gap-3 rounded-md elev-1 p-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <GroupIcon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
        <h3 id={`overview-contents-${id}`} className="min-w-0 truncate type-label text-text-primary">
          {title}
        </h3>
        <span className="type-caption text-text-secondary tabular-nums">{count}</span>
      </div>
      {count === 0 ? <p className="type-body text-text-secondary">{empty}</p> : <ul className="flex min-w-0 flex-col gap-2">{children}</ul>}
      <div className="mt-auto type-body">{all}</div>
    </section>
  );
}

function Name({ group, item, children }: { group: string; item: ContentItem; children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-2" data-testid={`overview-${group}-${item.id}`}>
      <span className="min-w-0 truncate type-body">{children}</span>
      {item.attention ? <Tag status="warn">{item.attention}</Tag> : null}
    </li>
  );
}

export function WhatsInYourApp({ project, search, bricks, tables, workflows, connections }: WhatsInYourAppProps) {
  const first = <T,>(list: T[]) => list.slice(0, CONTENT_NAMES);
  return (
    <section aria-labelledby="overview-contents-title" data-testid="overview-contents" className="flex min-w-0 flex-col gap-3">
      <h2 id="overview-contents-title" className="type-h2 text-text-primary">
        What's in your app
      </h2>
      <div className="grid min-w-0 grid-cols-2 gap-3 xl:grid-cols-4">
        <Group
          id="bricks"
          title="Bricks"
          icon={CubeIcon}
          count={bricks.length}
          empty="No brick is turned on."
          all={
            <Link to="/p/$project/bricks" params={{ project }} search={search}>
              {bricks.length > CONTENT_NAMES ? `View all ${bricks.length} bricks` : "Open Bricks"}
            </Link>
          }
        >
          {first(bricks).map((b) => (
            <Name key={b.id} group="bricks" item={b}>
              <Link to="/p/$project/bricks/$brickId" params={{ project, brickId: b.id }} search={search}>
                {b.name}
              </Link>
            </Name>
          ))}
        </Group>
        <Group
          id="tables"
          title="Data tables"
          icon={DatabaseIcon}
          count={tables.length}
          empty="No data table yet."
          all={
            <Link to="/p/$project/data" params={{ project }} search={search}>
              {tables.length > CONTENT_NAMES ? `View all ${tables.length} data tables` : "Open Data"}
            </Link>
          }
        >
          {first(tables).map((t) => (
            <Name key={t.id} group="tables" item={t}>
              <Link to="/p/$project/data/$table" params={{ project, table: t.id }} search={search}>
                {t.name}
              </Link>
            </Name>
          ))}
        </Group>
        <Group
          id="workflows"
          title="Workflows"
          icon={FlowArrowIcon}
          count={workflows.length}
          empty="No workflow yet."
          all={
            <Link to="/p/$project/workflows" params={{ project }} search={search}>
              {workflows.length > CONTENT_NAMES ? `View all ${workflows.length} workflows` : "Open Workflows"}
            </Link>
          }
        >
          {first(workflows).map((w) => (
            <Name key={w.id} group="workflows" item={w}>
              <Link to="/p/$project/workflows/$workflowId" params={{ project, workflowId: w.id }} search={search}>
                {w.name}
              </Link>
            </Name>
          ))}
        </Group>
        <Group
          id="connections"
          title="Connections"
          icon={PlugsIcon}
          count={connections.length}
          empty="No app connected yet."
          all={
            <Link to="/p/$project/connections" params={{ project }} search={search}>
              Open Connections
            </Link>
          }
        >
          {first(connections).map((c) => (
            <Name key={c.id} group="connections" item={c}>
              <Link to="/p/$project/connections" params={{ project }} search={search}>
                {c.name}
              </Link>
            </Name>
          ))}
        </Group>
      </div>
    </section>
  );
}
