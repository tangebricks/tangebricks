// Issue #218: whether this Studio is a test or development one, moved from index.ts.

/** PX_ENVIRONMENT "test" or "development": where test hooks such as a caller-set clock are honoured. */
export function isTestOrDevelopmentEnvironment(environment: string | undefined): boolean {
  const value = (environment ?? "").trim().toLowerCase();
  return value === "test" || value === "development";
}
