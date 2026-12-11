// Story 12.15: a count and its noun, singular for 1 ("1 change", "3 changes", "0 changes"). Every count sentence in the
// copy goes through this (or a choice on `n === 1`), so a count never reads "1 changes" or "Deploy them" for one.

export function countOf(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "it" for one thing, "them" for any other number. */
export function itOrThem(n: number): string {
  return n === 1 ? "it" : "them";
}
