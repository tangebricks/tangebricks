import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";
import { withProjectIntegrations } from "@tangebricks/assembler";
import type { IntegrationManifestFile } from "@tangebricks/assembler";
import { buildExecutorsFromCatalog, buildRegistryFromCatalog } from "@tangebricks/runtime";
import { createRegistry } from "@tangebricks/sdk";
import type { BrickManifest, Executor, Executors, Registry } from "@tangebricks/sdk";
import * as creditWallet from "@tangebricks/credit-wallet";
import * as dynamicEntities from "@tangebricks/dynamic-entities";
import * as inAppNotifications from "@tangebricks/in-app-notifications";

// The bricks a deployed Workflow runs: the real catalog registry and the real executors (story 1.1, R52), not the proof
// stubs. Runs in workerd; imports nothing from Node.
//
// Package exports wired here are the catalog bricks whose package executors do the real work. A brick action whose package
// is not listed keeps the runtime's NOT_CONFIGURED executor, so it fails visibly instead of reporting work it did not do:
//   - @tangebricks/credit-wallet: debit is the D1-backed deduction against the run's verified workspace; credit fails NOT_CONFIGURED.
//   - @tangebricks/core-nodes: always included by buildExecutorsFromCatalog.
//   - @tangebricks/dynamic-entities: create_record writes a record of the app's declared entities (story 14.50); it needs
//     the project's src/entities.json, so it is wired in createDeployBricks.
//   - @tangebricks/in-app-notifications: send stores the notification for a member of the run's workspace (story 14.50).
// Both are taken by the name of the function that makes them. A bundle built with an older release's brick sources
// (brickSourceRoot) lacks it, and then the step fails NOT_CONFIGURED: that release's own executor only pretended.
// Left out: @tangebricks/scripting-sandbox (run_script fails NOT_CONFIGURED either way) and
// @tangebricks/omnichannel-outbound, whose send could store to the workspace's outbox but is not wired in a deployed
// Workflow. Trigger nodes have the runtime's own defaults.

export const DEPLOY_PACKAGE_EXPORTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "@tangebricks/credit-wallet": creditWallet as unknown as Readonly<Record<string, unknown>>,
  "@tangebricks/in-app-notifications":
    typeof inAppNotifications.createSendInAppNotificationExecutor === "function"
      ? { executeSendInAppNotification: inAppNotifications.createSendInAppNotificationExecutor() }
      : {},
};

/** The `create_record` executor for the project's declared entities; none for a project without any. */
function entityExports(entities: unknown): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (!Array.isArray(entities) || entities.length === 0 || typeof dynamicEntities.createEntityRecordExecutor !== "function") return {};
  return { "@tangebricks/dynamic-entities": { executeEntityCreateRecord: dynamicEntities.createEntityRecordExecutor({ entities }) } };
}

export interface DeployBricks {
  registry: Registry;
  executors: Executors;
}

export interface DeployBricksOptions {
  /** The deploy environment switch (PX_ENVIRONMENT). "production" refuses placeholder executors at load. */
  environment?: string;
  /**
   * Test fixtures only (for example the H10/H11 proof bricks): extra manifests and executors added on top of the catalog's.
   * The shipped bundle never passes this.
   */
  fixtures?: { manifests: readonly BrickManifest[]; executors: ReadonlyMap<string, Executor> };
  /**
   * Story 6.13: the project's imported integrations (the assembler's project-integrations.json), merged over the shipped
   * catalog for this app's Workflow registry and executors only.
   */
  projectIntegrations?: readonly IntegrationManifestFile[];
  /** Story 14.50: the project's declared entities (its src/entities.json), which the create_record step writes to. */
  entities?: unknown;
}

export function createDeployBricks(options: DeployBricksOptions = {}): DeployBricks {
  const catalog = withProjectIntegrations(shippedCatalog, options.projectIntegrations);
  const base = buildRegistryFromCatalog(catalog);
  const real = buildExecutorsFromCatalog(
    catalog,
    { ...DEPLOY_PACKAGE_EXPORTS, ...entityExports(options.entities) },
    options.environment !== undefined ? { environment: options.environment } : {},
  );
  if (!options.fixtures) return { registry: base, executors: real };
  return {
    registry: createRegistry([...base.values(), ...options.fixtures.manifests.filter((m) => !base.has(m.type))]),
    executors: new Map<string, Executor>([...real, ...[...options.fixtures.executors].filter(([type]) => !real.has(type))]),
  };
}
