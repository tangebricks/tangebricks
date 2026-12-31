import { ACCOUNT_COPY } from "../../copy/account.ts";
import { useStudioStore } from "../../store.ts";
import { Link } from "../../ui/link.tsx";
import { AskAnOwner } from "../account/organization.tsx";

/**
 * Story 16.8: Settings' way to the organization's own page, where an owner downloads or deletes it. That page stands outside
 * the project, because the project goes with the organization while its result must still be read.
 */
export function OrganizationSection() {
  const orgId = useStudioStore((s) => s.activeOrgId);
  const org = useStudioStore((s) => s.orgs.find((o) => o.id === s.activeOrgId));
  if (!orgId || !org) return null;
  return (
    <section data-testid="settings-organization" className="flex min-w-0 flex-col gap-4 rounded-md elev-1 p-5">
      <h2 className="type-h2 text-text-primary">{org.name}</h2>
      <p className="type-body text-text-secondary">{ACCOUNT_COPY.organization.sectionLead}</p>
      {org.role === "owner" ? (
        <p>
          <Link to="/o/$org/settings" params={{ org: orgId }}>
            {ACCOUNT_COPY.organization.open}
          </Link>
        </p>
      ) : (
        <AskAnOwner orgId={orgId} />
      )}
    </section>
  );
}
