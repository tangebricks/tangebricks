// Story 16.7, part C: the conditions about studio_suspensions that other queries take in. They hold no import, so every
// module can use them. `id` is a column or expression of the query around them, never a value from a request.

const row = (kind: "person" | "organization" | "token", id: string) => `EXISTS (SELECT 1 FROM studio_suspensions WHERE kind = '${kind}' AND id = ${id})`;

export const personSuspendedSql = (id: string): string => row("person", id);
export const orgSuspendedSql = (id: string): string => row("organization", id);
/** A token that a suspended person made for somebody else: they may know its secret. */
export const tokenSuspendedSql = (id: string): string => row("token", id);

/** The organization is suspended, or everybody in it is: nobody can look after what it runs. */
export const orgStoppedSql = (id: string): string =>
  `(${orgSuspendedSql(id)} OR (
     EXISTS (SELECT 1 FROM studio_org_members sm JOIN studio_suspensions sp ON sp.kind = 'person' AND sp.id = sm.user_id WHERE sm.org_id = ${id})
     AND NOT EXISTS (SELECT 1 FROM studio_org_members sm WHERE sm.org_id = ${id} AND NOT ${personSuspendedSql("sm.user_id")})))`;

/** For a session read `s`: the suspended organizations of its person, as JSON. */
export const SUSPENDED_ORGS_OF_SESSION = `(SELECT json_group_array(sm.org_id) FROM studio_suspensions so JOIN studio_org_members sm ON sm.org_id = so.id
   WHERE so.kind = 'organization' AND sm.user_id = s."userId")`;
