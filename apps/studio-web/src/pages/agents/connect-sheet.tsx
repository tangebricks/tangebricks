import { CopyIcon, KeyIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { issueAgentToken } from "../../api.ts";
import type { AgentScope, AgentTokenSummary, IssuedAgentToken } from "../../api.ts";
import { AGENTS_COPY, CONNECT_AGENT_COPY } from "../../copy/agents.ts";
import { describeError } from "../../copy/errors.ts";
import type { DescribedError } from "../../copy/errors.ts";
import { useAgentConnection } from "../../data/agents.ts";
import { ConnectionNotificationAsk } from "../../notifications/connection-ask.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { CodeBlock } from "../../ui/code-block.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { claudeCodeCommand, mcpClientConfig, studioMcpUrl } from "./connect-commands.ts";

// Story 11.14 (EXPERIENCE.md Agents: "Connect an agent"; AD-7, AD-10, AD-13; epic R12, R17): the Connect an agent
// sheet. The person names the agent and chooses its scopes, sees what it may do without asking and what waits for them,
// and creates a token bound to this project that acts for them (POST mcp-tokens). The token shows once: the sheet keeps
// it in its own state only (no query cache, no storage, never logged), with the Claude Code command and an MCP client
// configuration that carry it, each with Copy. Then it waits for the agent: story 11.24's agent-connected frame for this
// token (or the Agents list showing it used) turns the check to connected with the agent's name; nothing polls. At that
// first connection the notification centre's ask shows. Closing the sheet drops the token; closing before it was copied
// (and before the agent connected) asks first, inline.

const DEFAULT_SCOPES: AgentScope[] = ["read", "edit"];
const SCOPE_ORDER: AgentScope[] = ["read", "edit", "deploy", "connect"];

type CopyWhat = keyof typeof CONNECT_AGENT_COPY.copiedWhat;

export interface ConnectAgentSheetProps {
  orgId: string;
  projectId: string;
  /** The scopes the signed-in person may give (connect-commands.ts `grantableScopes`); the server decides again. */
  grantable: readonly AgentScope[];
  /** The Agents list, which the agent's first connection loads again. */
  agents: readonly AgentTokenSummary[] | undefined;
  /** The page asks `can('manage_agents')` again at the moment of creating. */
  allowed: () => boolean;
  /** After a token is created: the Agents list loads again. */
  onIssued: () => void;
  onClose: () => void;
}

export function ConnectAgentSheet({ orgId, projectId, grantable, agents, allowed, onIssued, onClose }: ConnectAgentSheetProps) {
  const copy = CONNECT_AGENT_COPY;
  const [name, setName] = useState<string>(copy.defaultName);
  const [scopes, setScopes] = useState<AgentScope[]>(() => DEFAULT_SCOPES.filter((s) => grantable.includes(s)));
  const [submitted, setSubmitted] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [failure, setFailure] = useState<DescribedError | null>(null);
  // The token, once. Held here only; it goes when the sheet closes (this component unmounts).
  const [issued, setIssued] = useState<IssuedAgentToken | null>(null);
  const [copied, setCopied] = useState<{ what: CopyWhat; ok: boolean } | null>(null);
  // Any copy that worked (each one carries the token), and whether closing is waiting on the inline confirm.
  const [everCopied, setEverCopied] = useState(false);
  const [closeAsked, setCloseAsked] = useState(false);
  // StrictMode runs effects twice: the ref is set on each mount, not only at creation.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const connection = useAgentConnection(issued?.id ?? null, agents);

  const trimmed = name.trim();
  const nameError = trimmed ? null : copy.nameRequired;
  const scopesError = scopes.length > 0 ? null : copy.scopesRequired;

  const create = async () => {
    setSubmitted(true);
    if (issuing || nameError || scopesError || !allowed()) return;
    setIssuing(true);
    setFailure(null);
    try {
      const token = await issueAgentToken(orgId, { projectId, scopes: SCOPE_ORDER.filter((s) => scopes.includes(s)), clientName: trimmed });
      if (!mounted.current) return;
      setIssued(token);
      onIssued();
    } catch (error) {
      if (mounted.current) setFailure(describeError(error));
    } finally {
      if (mounted.current) setIssuing(false);
    }
  };

  const mcpUrl = studioMcpUrl(document.baseURI);
  const texts = issued ? { token: issued.token, claudeCode: claudeCodeCommand(mcpUrl, issued.token), other: mcpClientConfig(mcpUrl, issued.token) } : null;
  const copyText = async (what: CopyWhat) => {
    if (!texts) return;
    let ok = true;
    try {
      await navigator.clipboard.writeText(texts[what]);
    } catch {
      ok = false;
    }
    if (!mounted.current) return;
    setCopied({ what, ok });
    if (ok) setEverCopied(true);
  };

  const agentName = issued?.clientName ?? trimmed;
  const step = !issued ? "choose" : connection ? "connected" : "waiting";

  // Security review (PR #212): a token issued but never copied, for an agent not connected yet, stays valid on the
  // server; closing (Done, Esc, the scrim, the close button) asks first in the sheet's inline confirm step.
  const requestClose = () => {
    if (issued && !connection && !everCopied) setCloseAsked(true);
    else onClose();
  };
  return (
    <Sheet
      open
      width="wide"
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
      confirm={
        closeAsked && issued && !connection && !everCopied
          ? {
              title: copy.closeUncopied.title,
              consequence: copy.closeUncopied.consequence,
              confirmLabel: copy.closeUncopied.confirm,
              cancelLabel: copy.closeUncopied.cancel,
              onConfirm: onClose,
              onCancel: () => setCloseAsked(false),
            }
          : null
      }
      title={copy.title}
      description={copy.description}
      footer={
        issued ? (
          <Button variant="primary" data-testid="connect-agent-done" onClick={requestClose}>
            {copy.done}
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              {copy.cancel}
            </Button>
            <Button variant="primary" icon={KeyIcon} loading={issuing} data-testid="connect-agent-issue" onClick={() => void create()}>
              {issuing ? copy.issuing : copy.issue}
            </Button>
          </>
        )
      }
    >
      <div data-testid="connect-agent-sheet" data-step={step} className="contents">
        {failure ? (
          <div role="alert" data-testid="connect-agent-error">
            <Callout variant="danger" title={failure.text} {...(failure.details ? { details: failure.details } : {})} />
          </div>
        ) : null}
        {!issued ? (
          <>
            <SheetSection title={copy.title}>
              <Field label={copy.nameLabel} helper={copy.nameHelper} error={nameError} showError={submitted}>
                <Input value={name} maxLength={80} data-testid="connect-agent-name" onChange={(event) => setName(event.target.value)} />
              </Field>
              <fieldset className="flex min-w-0 flex-col gap-2">
                <legend className="type-label text-text-primary">{copy.scopesLegend}</legend>
                <p className="type-caption text-text-secondary">{copy.scopesHelper}</p>
                {SCOPE_ORDER.filter((scope) => grantable.includes(scope)).map((scope) => (
                  <div key={scope} data-testid={`connect-agent-scope-${scope}`}>
                    <Checkbox
                      label={AGENTS_COPY.scopes[scope].label}
                      description={AGENTS_COPY.scopes[scope].description}
                      checked={scopes.includes(scope)}
                      onCheckedChange={(on) => setScopes((list) => (on ? [...new Set([...list, scope])] : list.filter((s) => s !== scope)))}
                    />
                  </div>
                ))}
                {submitted && scopesError ? (
                  <p role="alert" className="type-caption text-status-danger">
                    {scopesError}
                  </p>
                ) : null}
              </fieldset>
            </SheetSection>
            <SheetSection title={copy.canTitle}>
              <ul data-testid="connect-agent-can" className="flex min-w-0 list-disc flex-col gap-1 pl-5 type-body text-text-secondary">
                {copy.can.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </SheetSection>
            <SheetSection title={copy.cannotTitle}>
              <ul data-testid="connect-agent-cannot" className="flex min-w-0 list-disc flex-col gap-1 pl-5 type-body text-text-secondary">
                {copy.cannot.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </SheetSection>
          </>
        ) : (
          <>
            <SheetSection title={copy.tokenLabel}>
              <Callout variant="warn" title={copy.tokenTitle}>
                {copy.tokenBody}
              </Callout>
              <CodeBlock label={copy.tokenLabel} code={texts!.token} />
              <CopyButton label={copy.copyToken} testId="connect-agent-copy-token" onCopy={() => void copyText("token")} />
            </SheetSection>
            <SheetSection title={copy.claudeCodeTitle}>
              <p className="type-body text-text-secondary">{copy.claudeCodeBody}</p>
              <CodeBlock label={copy.claudeCodeLabel} code={texts!.claudeCode} />
              <CopyButton label={copy.copyClaudeCode} testId="connect-agent-copy-claude-code" onCopy={() => void copyText("claudeCode")} />
            </SheetSection>
            <SheetSection title={copy.otherTitle}>
              <p className="type-body text-text-secondary">{copy.otherBody}</p>
              <CodeBlock label={copy.otherLabel} code={texts!.other} />
              <CopyButton label={copy.copyOther} testId="connect-agent-copy-other" onCopy={() => void copyText("other")} />
            </SheetSection>
            <p role="status" data-testid="connect-agent-copied" className="type-caption text-text-secondary">
              {copied ? (copied.ok ? copy.copied(copy.copiedWhat[copied.what]) : copy.copyFailed) : ""}
            </p>
            <SheetSection title={copy.checkTitle}>
              <div role="status" aria-live="polite" data-testid="connect-agent-check" data-connected={connection ? "true" : "false"}>
                {connection ? (
                  <Callout variant="success" title={copy.connected(connection.name)}>
                    {copy.connectedBody}
                  </Callout>
                ) : (
                  <Callout variant="info" title={copy.waiting(agentName)}>
                    {copy.waitingBody}
                  </Callout>
                )}
              </div>
              {connection ? <ConnectionNotificationAsk orgId={orgId} /> : null}
            </SheetSection>
          </>
        )}
      </div>
    </Sheet>
  );
}

function CopyButton({ label, testId, onCopy }: { label: string; testId: string; onCopy: () => void }) {
  return (
    <Button size="dense" icon={CopyIcon} data-testid={testId} className="self-start" onClick={onCopy}>
      {label}
    </Button>
  );
}
