// Story 0.9 marks the executor wired for a brick action with no real executor, so other parts of the runtime (the dry
// test mode of story 9.2) can tell it apart by identity. Its own module so dry-run.ts and index.ts share it without a cycle.

const notConfiguredExecutorFns = new WeakSet<object>();

/** Records `fn` as the explicit NOT_CONFIGURED executor of a brick action. */
export function markNotConfiguredExecutor(fn: object): void {
  notConfiguredExecutorFns.add(fn);
}

/** True when `fn` is the explicit NOT_CONFIGURED executor wired for a brick node with no real executor. */
export function isNotConfiguredExecutor(fn: unknown): boolean {
  return typeof fn === "function" && notConfiguredExecutorFns.has(fn);
}
