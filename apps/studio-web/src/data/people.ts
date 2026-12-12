import { QueryClient, QueryClientContext, useQueries } from "@tanstack/react-query";
import type { UseQueryOptions } from "@tanstack/react-query";
import { useContext, useMemo } from "react";
import type { OrgMembersPayload } from "../api.ts";
import { useStudioStore } from "../store.ts";
import { loadMembers, membersKey } from "./members.ts";

// Story 12.15 (EXPERIENCE.md Voice and Tone): who someone is, said the same way everywhere a person or an agent is named:
// History's rows, details and author filter, Overview's Recent activity, the audit log, Deploys' "By", the author badges
// on step cards, brick cards and the Data list, the inspectors' conflict line and the command palette. The server
// records people by user id; Studio shows "You" for the signed-in person, else the person's name, else the part of their
// email before the @, and never the id. An id Studio can't name (someone who left the org, a list not loaded yet) is
// "Someone"; an agent is its client's name, or "A coding agent" when only its token id is known. This is the one author
// name helper: every place that names an author calls `authorDisplayName` (or `personName` for a bare user id).

interface PersonFacts {
  name?: string | null;
  email?: string | null;
}

/** user id -> what Studio knows about that person. */
export type People = ReadonlyMap<string, PersonFacts>;

/** An author as the server records it, or as a string (`agent:<name>`, `human:<id>`, `user:<id>`, a bare id). */
export type AuthorRef = { type: "human" | "agent"; id: string; client?: string | null } | string;

export const UNKNOWN_PERSON = "Someone";
export const UNKNOWN_AGENT = "A coding agent";

const NO_PEOPLE: People = new Map();

/** The part of an email before the @ ("asha" for asha@example.com); null when it isn't an email. */
export function emailLocalPart(email: string | null | undefined): string | null {
  const at = email?.indexOf("@") ?? -1;
  if (!email || at <= 0) return null;
  return email.slice(0, at);
}

function isTokenId(id: string): boolean {
  return id.startsWith("mcp_");
}

/**
 * The name to show for the person with `id` (with or without a `user:` or `human:` prefix): "You" when it is `userId`,
 * their name, their email's local part, an email-like id's local part, or "Someone". A token id is an agent.
 */
export function personName(id: string | null | undefined, people: People | undefined, userId: string | null): string {
  const bare = (id ?? "").replace(/^(user|human):/, "").trim();
  if (!bare) return UNKNOWN_PERSON;
  if (userId !== null && bare === userId) return "You";
  if (isTokenId(bare) || bare.startsWith("agent:")) return UNKNOWN_AGENT;
  const facts = (people ?? NO_PEOPLE).get(bare);
  const name = facts?.name?.trim();
  if (name) return name;
  return emailLocalPart(facts?.email) ?? emailLocalPart(bare) ?? UNKNOWN_PERSON;
}

/** An agent's name: its client ("Claude Desktop"), else its id without `agent:`; never a token id. */
function agentName(client: string | null | undefined, id: string): string {
  const name = (client?.trim() || id).replace(/^agent:/, "").trim();
  return name && !isTokenId(name) ? name : UNKNOWN_AGENT;
}

/** True when the author is an agent (an `agent:` string counts). */
export function isAgentAuthor(author: AuthorRef | null | undefined): boolean {
  if (!author) return false;
  return typeof author === "string" ? author.startsWith("agent:") : author.type === "agent";
}

/** The one author name: an agent by its name, a person by `personName`. */
export function authorDisplayName(author: AuthorRef | null | undefined, userId: string | null, people?: People): string {
  if (!author) return UNKNOWN_PERSON;
  if (typeof author === "string") return author.startsWith("agent:") ? agentName(null, author) : personName(author, people, userId);
  return author.type === "agent" ? agentName(author.client, author.id) : personName(author.id, people, userId);
}

/** The directory from an org's members list, with the signed-in person added (their own name and email). */
export function peopleFrom(
  members: ReadonlyArray<{ userId: string; name: string | null; email?: string | null }> | undefined,
  me: { id: string; name?: string | null; email?: string | null } | null,
): People {
  const people = new Map<string, PersonFacts>();
  for (const m of members ?? []) people.set(m.userId, { name: m.name, email: m.email ?? null });
  if (me && !people.get(me.id)?.name) people.set(me.id, { name: me.name ?? null, email: me.email ?? null });
  return people;
}

/** Rendered without a query client (some shell unit tests): no request, only the signed-in person. */
const IDLE_CLIENT = new QueryClient();

/**
 * The people of the org a project belongs to (its members, under the members page's own query key, and the signed-in
 * person). A failed or missing list names only the signed-in person; everyone else is "Someone", never an id.
 */
export function useProjectPeople(project: string | null): People {
  const client = useContext(QueryClientContext);
  const orgId = useStudioStore((s) => (project ? (s.projects.find((p) => p.project === project)?.orgId ?? s.activeOrgId) : s.activeOrgId));
  const me = useStudioStore((s) => s.user);
  const active = Boolean(client) && Boolean(orgId) && Boolean(me);
  // No query at all while inactive (signed out, no client): not even an idle cache entry, so a sign-out that clears
  // the cache stays cleared while the shell unmounts (as data/approvals.ts does).
  const queries: UseQueryOptions<OrgMembersPayload, Error, OrgMembersPayload, ReturnType<typeof membersKey>>[] = active
    ? [{ queryKey: membersKey(orgId ?? ""), queryFn: () => loadMembers(orgId ?? ""), retry: false, refetchOnWindowFocus: false }]
    : [];
  const results = useQueries({ queries }, client ?? IDLE_CLIENT);
  const data = results[0]?.data;
  return useMemo(() => peopleFrom(data?.members, me), [data, me]);
}
