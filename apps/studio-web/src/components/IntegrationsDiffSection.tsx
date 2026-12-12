import type { IntegrationDiffSummary, IntegrationsDiff } from "@tangebricks/blueprint";
import { codeAsWords } from "../copy/errors.ts";
import { Callout } from "../ui/callout.tsx";

// Story 6.13: the APIs a change imports into (or removes from) this project. An import lets the app call a new host, so a
// reviewer sees where it calls, how it authenticates (the scheme type only; no credential is stored), every operation it
// adds as a workflow node, where the spec came from, and the losses the approver acknowledges. Story 8.5 (review fix 1):
// shown in the Inbox's suggested-change detail before Accept, and in History; drawn from src/ui tokens.

const shortHash = (hash: string) => hash.replace(/^sha256:/, "").slice(0, 12);

function sourceLabel(source: IntegrationDiffSummary["source"]): string {
  return source.kind === "url" ? source.url : `uploaded file${source.filename ? ` ${source.filename}` : ""}`;
}

function IntegrationCard({ entry, kind }: { entry: IntegrationDiffSummary; kind: "added" | "removed" }) {
  const added = kind === "added";
  return (
    <div data-testid={`integration-${kind}-${entry.app}`} className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-4 py-3 type-body">
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span aria-hidden="true" className="w-4 shrink-0 type-mono text-text-secondary">
          {added ? "+" : "−"}
        </span>
        <span className="sr-only">{added ? "Added" : "Removed"}: </span>
        <span className="type-label text-text-primary">{entry.displayName}</span>
        <span className="type-mono text-text-secondary">{entry.app}</span>
      </p>
      <dl className="flex min-w-0 flex-col gap-1">
        {[
          ["Base URL", entry.baseUrl, true],
          ["Allowed hosts", entry.allowedHosts.join(", "), true],
          ["Auth", entry.authType, false],
          ["Source", sourceLabel(entry.source), true],
          ["Spec", `sha256 ${shortHash(entry.specHash)}`, true],
          ["Fidelity", entry.fidelityLevel, false],
        ].map(([label, value, mono]) => (
          <div key={String(label)} className="flex min-w-0 flex-wrap gap-x-2">
            <dt className="text-text-secondary">{label}</dt>
            <dd className={mono ? "min-w-0 type-mono break-all text-text-primary" : "text-text-primary"}>{value}</dd>
          </div>
        ))}
      </dl>
      <ul aria-label={`Operations of ${entry.app}`} className="flex min-w-0 flex-col gap-1">
        {entry.operations.map((op) => (
          <li key={op.nodeType} data-testid={`integration-op-${op.nodeType}`} className="type-mono break-all text-text-secondary">
            {op.method} {op.path} to {op.nodeType}
          </li>
        ))}
      </ul>
      {added && entry.acknowledged.length > 0 && (
        <div data-testid={`integration-acknowledged-${entry.app}`} className="flex min-w-0 flex-col gap-1">
          <p className="type-label text-text-primary">Acknowledged losses ({entry.acknowledged.length})</p>
          <ul className="flex min-w-0 flex-col gap-1">
            {entry.acknowledged.map((a, i) => (
              <li key={`${a.code}-${a.pointer}-${i}`} className="type-mono break-all text-text-secondary">
                {a.status} {a.op ?? "<document>"}: {codeAsWords(a.code)} ({a.code}) {a.pointer}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function IntegrationsDiffSection({ integrations }: { integrations: IntegrationsDiff | undefined }) {
  if (!integrations || integrations.added.length + integrations.removed.length === 0) return null;
  return (
    <section aria-label="Imported APIs" data-testid="diff-section-integrations" className="flex min-w-0 flex-col gap-3">
      <p className="type-label text-text-primary">Imported APIs</p>
      {integrations.requiresHumanApproval && (
        <div data-testid="integrations-review-banner">
          <Callout variant="warn" title="Imported API changes require human approval.">
            The app may call the hosts listed below. Only a Studio session can accept this.
          </Callout>
        </div>
      )}
      {integrations.added.map((entry) => (
        <IntegrationCard key={`add-${entry.app}`} entry={entry} kind="added" />
      ))}
      {integrations.removed.map((entry) => (
        <IntegrationCard key={`rem-${entry.app}`} entry={entry} kind="removed" />
      ))}
    </section>
  );
}
