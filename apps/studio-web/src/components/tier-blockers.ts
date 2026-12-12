/**
 * Story 7.10 (AD-10): a maturity reason as copy. Some catalog reasons start with their blocker code
 * ("CONFORMANCE_KIT_MISSING: Missing shared …"); the sentence after it says the same, so the code is dropped.
 */
export function plainMaturityReason(reason: string): string;
export function plainMaturityReason(reason: string | undefined): string | undefined;
export function plainMaturityReason(reason: string | undefined): string | undefined {
  if (!reason) return reason;
  const prefixed = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+:\s*(\S[\s\S]*)$/.exec(reason);
  return prefixed ? prefixed[1]! : reason;
}
