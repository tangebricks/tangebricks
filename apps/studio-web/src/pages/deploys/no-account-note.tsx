import { PlugsConnectedIcon } from "@phosphor-icons/react";
import { NO_ACCOUNT_COPY } from "../../copy/deploys.ts";
import { useCan } from "../../data/permissions.ts";
import { Button } from "../../ui/button.tsx";
import { SheetSection } from "../../ui/sheet.tsx";

// Story 13.2 (audit P0-1): the sandbox deploy sheet says why it is the sandbox (no Cloudflare account is connected) and
// offers Connect Cloudflare, behind the same role as the Connections page (AD-13).
export function NoAccountNote({ onConnect }: { onConnect: () => void }) {
  const gate = useCan("manage_connections");
  return (
    <SheetSection title={NO_ACCOUNT_COPY.title}>
      <div data-testid="deploy-plan-no-account" className="flex min-w-0 flex-col items-start gap-3">
        <p className="type-body text-text-secondary">{NO_ACCOUNT_COPY.body}</p>
        <Button
          icon={PlugsConnectedIcon}
          onClick={onConnect}
          disabled={Boolean(gate.reason)}
          disabledReason={gate.reason ?? ""}
          data-testid="deploy-plan-connect-cloudflare"
        >
          {NO_ACCOUNT_COPY.action}
        </Button>
      </div>
    </SheetSection>
  );
}
