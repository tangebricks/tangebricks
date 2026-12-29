import type { DeployEnvName, DeployTarget } from "./deploy-target.ts";

export function deriveEnvironmentResourceNames(
  project: string,
  envNameOrTarget: DeployEnvName | DeployTarget,
): {
  scriptName: string;
  databaseName: string;
} {
  if (typeof envNameOrTarget === "object" && envNameOrTarget !== null && envNameOrTarget.type === "platform-sandbox") {
    return {
      scriptName: envNameOrTarget.sandboxId,
      databaseName: `px_sbx_${envNameOrTarget.sandboxId}`,
    };
  }
  const envName = typeof envNameOrTarget === "string" ? envNameOrTarget : envNameOrTarget.envName;
  const normalized = project
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return {
    scriptName: `px-${normalized}-${envName}`,
    databaseName: `px-${normalized}-${envName}-db`,
  };
}
