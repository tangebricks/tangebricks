import { projectIntegrationToNodes } from "@tangebricks/assembler";
import type { ProjectIntegration } from "@tangebricks/blueprint";
import { createIntegrationOperationExecutor } from "@tangebricks/runtime";
import { catalogNodeToBrickManifest } from "@tangebricks/sdk";
import type { BrickManifest, Executor, Executors, Registry } from "@tangebricks/sdk";

// Story 6.13: Studio's runtime (test-step, runs, reruns) for one project. The registry and executors Studio builds once
// from the shipped catalog are shared by every project in the isolate and never changed; a project with imported
// integrations gets copies with its own `int:<app>.*` operations added, built for that request only, so no other project
// can reach them. Each operation runs through the hardened call-operation egress with its manifest's allowedHosts.

export interface ProjectRuntime {
  registry: Registry;
  executors: Executors;
}

export function projectRuntime(
  state: { integrations?: Readonly<Record<string, ProjectIntegration>> } | null | undefined,
  base: ProjectRuntime,
): ProjectRuntime {
  const records = Object.values(state?.integrations ?? {});
  if (records.length === 0) return base;
  const registry = new Map<string, BrickManifest>(base.registry);
  const executors = new Map<string, Executor>(base.executors);
  for (const { manifest } of records) {
    for (const node of projectIntegrationToNodes(manifest)) if (!registry.has(node.type)) registry.set(node.type, catalogNodeToBrickManifest(node));
    for (const operation of manifest.operations) {
      const type = `int:${manifest.app}.${operation.operationId}`;
      if (!executors.has(type)) executors.set(type, createIntegrationOperationExecutor(manifest, operation, { imported: true }));
    }
  }
  return { registry, executors };
}
