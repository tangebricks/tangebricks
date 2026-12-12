import { ProhibitIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { AgentCard } from "../../ui/agent-card.tsx";

// Story 11.13: the agent card (EXPERIENCE.md Agents) in each state. Every cell carries
// `data-testid="gallery-agents-<component>-<state>"` and `data-agents-gallery-cell`, which e2e/gallery.spec.ts checks
// against its list.

function State({ component, state, label, children }: { component: string; state: string; label: string; children: ReactNode }) {
  return (
    <div data-testid={`gallery-agents-${component}-${state}`} data-agents-gallery-cell className="flex min-w-0 flex-col items-stretch gap-2">
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

const SCOPES = [
  { id: "read", label: "Read", description: "See this project: its bricks, data tables, workflows and history." },
  { id: "edit", label: "Edit", description: "Make changes. Risky ones wait for your review in Inbox." },
  { id: "deploy", label: "Deploy", description: "Ask to deploy. Every deploy waits for your approval." },
  { id: "connect", label: "Connections", description: "Manage the Cloudflare account Studio deploys with." },
];

export function AgentsGallery() {
  const [on, setOn] = useState<string[]>(["read", "edit", "deploy"]);
  return (
    <section aria-labelledby="gallery-agents-heading" data-testid="gallery-agents" className="mt-10">
      <h2 id="gallery-agents-heading" className="type-h2">
        Agents
      </h2>
      <p className="mt-1 type-body text-text-secondary">
        An agent card: the agent&apos;s tile, its name and state, the facts that place it, and its scopes as plain switches.
      </p>
      <div className="mt-4 grid min-w-0 grid-cols-2 gap-4">
        <State component="agent-card" state="active" label="Active, its scopes as switches">
          <AgentCard
            name="Claude Code"
            status={{ status: "info", word: "Active" }}
            facts={["Project acme-saas", "Acts for Asha", "Last seen 5 min ago"]}
            scopesLabel="What Claude Code may do"
            scopes={SCOPES.map((scope) => ({
              ...scope,
              checked: on.includes(scope.id),
              disabledReason: on.length === 1 && on.includes(scope.id) ? "An agent keeps at least one scope. Revoke it to stop it." : null,
              onCheckedChange: (next: boolean) => setOn((current) => (next ? [...current, scope.id] : current.filter((id) => id !== scope.id))),
            }))}
            action={{ label: "Revoke", icon: ProhibitIcon, onClick: () => undefined }}
          />
        </State>
        <State component="agent-card" state="revoked" label="Revoked, read only">
          <AgentCard
            name="Cursor"
            status={{ status: "neutral", word: "Revoked" }}
            facts={["Project acme-saas", "Acts for Asha", "Revoked 2 d ago"]}
            scopesLabel="What Cursor could do"
            scopes={null}
            heldScopes={["Read", "Edit"]}
          />
        </State>
      </div>
    </section>
  );
}
