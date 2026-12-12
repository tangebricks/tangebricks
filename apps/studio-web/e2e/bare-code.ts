// Story 7.10 (AD-10): finds an error or readiness code shown to a person as text. A code may appear only under a
// collapsed "Details" (or in a code-styled element that is part of that Details), never in the visible copy, whether it
// is the element's whole text, a prefix like "FORBIDDEN_ROLE: Caller lacks…", or a word inside a sentence.
//
// Two halves, so the matcher is unit-tested without a browser (test/bare-code.test.ts): `visibleTextSegments` reads the
// page's visible text nodes (it runs in the page, so it is self-contained), and `bareCodesIn` judges them.

/** A visible text node: its text, and whether it sits in a code-styled element (an identifier, not copy). */
export interface TextSegment {
  text: string;
  mono: boolean;
  /** Inside an open "Details", where a code is the point. */
  inDetails: boolean;
  where: string;
}

/** An all-caps word with an underscore: the shape of every Studio error and readiness code. */
const CODE_TOKEN = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/g;

/**
 * The visible text nodes under `root`, skipping anything inside a closed `<details>`, hidden, or not laid out.
 * `checkLayout` is off in jsdom, which lays nothing out. Self-contained: Playwright sends its source to the page.
 */
export function visibleTextSegments(root: Element, checkLayout = true): TextSegment[] {
  const segments: TextSegment[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (!text) continue;
    const element = node.parentElement;
    if (!element || element.closest("script,style,noscript,template")) continue;
    // Inside a closed <details>, only its <summary> shows.
    const closed = element.closest("details:not([open])");
    if (closed && !element.closest("summary")) continue;
    if (element.closest("[hidden],[aria-hidden=true]")) continue;
    const view = root.ownerDocument.defaultView;
    const style = view ? view.getComputedStyle(element) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) continue;
    if (checkLayout && element.getClientRects().length === 0) continue;
    const mono = element.closest("code,kbd,pre,samp,.font-mono,.type-mono") !== null;
    const inDetails = element.closest("details[open]") !== null && !element.closest("summary");
    segments.push({ text, mono, inDetails, where: element.outerHTML.slice(0, 160) });
  }
  return segments;
}

/**
 * The codes shown as copy. A code-styled element inside an open Details may show any code. A known code is flagged anywhere in visible text. Any other code-shaped word is flagged unless
 * it sits in a code-styled element, where Studio shows identifiers a person typed or must type (a secret's or variable's
 * name).
 */
export function bareCodesIn(segments: readonly TextSegment[], knownCodes: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const segment of segments) {
    if (segment.inDetails && segment.mono) continue;
    for (const match of segment.text.matchAll(CODE_TOKEN)) {
      const token = match[0];
      if (!knownCodes.has(token) && segment.mono) continue;
      found.push(`${token} in ${segment.where}`);
    }
  }
  return found;
}
