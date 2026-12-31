import { isSharedStepId } from "@tangebricks/blueprint";
import type { BlueprintState, CatalogBrickManifest, CatalogIntegrationManifest, CatalogNodeDefinition } from "../../types.ts";
import { brickSecretNames } from "../../types.ts";

// Story 11.10: where a new secret can be bound as it is saved (the legacy Connections form's `availableBindOptions`, as a
// pure function): each secret an enabled brick declares, and each HTTP or webhook step's credential.

export type StudioIntegrationsCatalog = Record<string, { manifest: CatalogIntegrationManifest; nodes?: CatalogNodeDefinition[] }>;

export interface BindOption {
  /** `brick:<id>:<secret>` or `node:<id>:<secret>`. */
  value: string;
  label: string;
  targetKind: "brick" | "node";
  targetId: string;
  secretName: string;
  /** The step's workflow, when another workflow has a step of this id. */
  workflowId?: string;
  /** The app or brick a secret bound here belongs to. */
  appOrBrick: string;
}

function takesCredential(type: string): boolean {
  return type === "core.http_request" || type === "core.webhook" || type.includes("http") || type.includes("webhook");
}

export function bindOptions(
  state: Pick<BlueprintState, "bricks" | "workflows"> | null | undefined,
  catalog: Record<string, CatalogBrickManifest>,
): BindOption[] {
  if (!state) return [];
  const options: BindOption[] = [];
  for (const brick of state.bricks) {
    for (const secretName of brickSecretNames(catalog[brick.id])) {
      options.push({
        value: `brick:${brick.id}:${secretName}`,
        label: `Brick ${brick.id}: ${secretName}`,
        targetKind: "brick",
        targetId: brick.id,
        secretName,
        appOrBrick: brick.id,
      });
    }
  }
  for (const workflow of state.workflows) {
    for (const node of workflow.nodes) {
      if (!takesCredential(node.type)) continue;
      const secretName = node.type === "core.webhook" ? "WEBHOOK_SIGNING_SECRET" : "AUTHORIZATION_BEARER";
      const isShared = isSharedStepId(state.workflows, node.id);
      options.push({
        value: `node:${isShared ? `${workflow.id}:` : ""}${node.id}:${secretName}`,
        label: `Step ${node.label ?? node.id} in ${workflow.name}: ${secretName}`,
        targetKind: "node",
        targetId: node.id,
        secretName,
        ...(isShared ? { workflowId: workflow.id } : {}),
        appOrBrick: node.type,
      });
    }
  }
  return options;
}

function isHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The catalog's apps that sign in with OAuth, by id, in name order: only those with an https authorize and token URL,
 * the same test studio-api's sign-in start applies, so no app is offered that the server would refuse.
 */
export function oauthApps(integrations: StudioIntegrationsCatalog): string[] {
  return Object.keys(integrations)
    .filter((app) => {
      const auth = integrations[app]?.manifest.auth;
      if (auth?.type !== "oauth2") return false;
      return isHttpsUrl(auth.authorizeUrl ?? auth.oauth2?.authorizeUrl) && isHttpsUrl(auth.tokenUrl ?? auth.oauth2?.tokenUrl);
    })
    .sort((a, b) => a.localeCompare(b));
}
