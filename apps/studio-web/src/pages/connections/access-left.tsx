import type { ReactNode } from "react";
import { CLOUDFLARE_AUTHORIZATIONS_URL, CLOUDFLARE_SIGN_IN_COPY } from "../../copy/cloudflare-sign-in.ts";
import { Callout } from "../../ui/callout.tsx";
import { ExternalLink } from "../../ui/link.tsx";

/** Story 16.6: Cloudflare did not confirm that an access ended; says so and links to the page where the person ends it. */
export function CloudflareAccessLeft({ children }: { children: ReactNode }) {
  return (
    <div role="status" data-testid="cf-access-left">
      <Callout variant="warn" title={CLOUDFLARE_SIGN_IN_COPY.leftTitle}>
        <div className="flex min-w-0 flex-col items-start gap-2">
          <p>{children}</p>
          <CloudflareAuthorizationsLink />
        </div>
      </Callout>
    </div>
  );
}

/** `short`: beside a toast's text, which a long label leaves no room. */
export function CloudflareAuthorizationsLink({ short = false }: { short?: boolean }) {
  return (
    <ExternalLink href={CLOUDFLARE_AUTHORIZATIONS_URL} data-testid="cf-authorizations-link">
      {short ? CLOUDFLARE_SIGN_IN_COPY.leftLinkShort : CLOUDFLARE_SIGN_IN_COPY.leftLink}
    </ExternalLink>
  );
}
