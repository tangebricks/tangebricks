import { expect } from "./studio-test.ts";
import type { Page } from "@playwright/test";

/** Saves or deletes the OAuth client of the project's organization for an app, as the person signed in on the page (story 14.41). */
export async function ownOAuthClient(page: Page, project: string, app: string, method: "PUT" | "DELETE"): Promise<void> {
  const status = await page.evaluate(
    async ([slug, name, verb]) => {
      const environments = (await (await fetch(`/api/projects/${slug}/environments`)).json()) as { orgId: string };
      const res = await fetch(`/api/orgs/${environments.orgId}/oauth-clients/${name}`, {
        method: verb,
        headers: { "content-type": "application/json" },
        ...(verb === "PUT" ? { body: JSON.stringify({ clientId: "e2e-client", clientSecret: "e2e-client-secret" }) } : {}),
      });
      return res.status;
    },
    [project, app, method] as const,
  );
  expect(method === "PUT" ? [200] : [200, 404]).toContain(status);
}
