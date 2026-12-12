import { Link } from "../../ui/link.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

// Story 7.8 (AD-1): what an unknown URL shows. Unknown paths never fall through to another page; they land here with
// a way back. The same page says "Project not found" for a project the signed-in user does not have, and
// "Organization not found" for an org.

export interface NotFoundPageProps {
  /** What was not found: a page (default), a project or an org. */
  kind?: "page" | "project" | "org";
  /** The project slug or org id the URL named. */
  name?: string;
}

const COPY: Record<NonNullable<NotFoundPageProps["kind"]>, { title: string; description: string }> = {
  page: { title: "Page not found", description: "There is no Studio page at this address." },
  project: { title: "Project not found", description: "This project does not exist, or your account has no access to it." },
  org: { title: "Organization not found", description: "This organization does not exist, or your account is not a member of it." },
};

export function NotFoundPage({ kind = "page", name }: NotFoundPageProps = {}) {
  const copy = COPY[kind];
  return (
    <main data-testid="not-found-page" data-not-found={kind} className="flex min-h-screen flex-col items-center justify-center gap-4 bg-surface-0 p-6">
      <PageHeader title={copy.title} description={name ? `${copy.description} (${name})` : copy.description} />
      <Link data-testid="not-found-home-link" to="/">
        Go to your projects
      </Link>
    </main>
  );
}
