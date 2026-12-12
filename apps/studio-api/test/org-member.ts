// Story 11.16: tests that need someone in an org, but do not test joining it, put them there directly. Joining through
// the API is an invite the person accepts (members-api.test.ts covers it), which these tests are not about.
import type { D1Like } from "@tangebricks/sdk";

/** Makes `userId` a member of `orgId` with `role` ("editor" is the old name of builder). */
export async function joinOrgDirectly(db: D1Like, orgId: string, userId: string, role: string): Promise<void> {
  const stored = role === "editor" ? "builder" : role;
  await db
    .prepare(
      `INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET role = excluded.role`,
    )
    .bind(orgId, userId, stored, new Date().toISOString())
    .run();
}
