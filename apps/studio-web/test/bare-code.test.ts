// Story 7.10 (AD-10): the bare-code check plain-copy.spec.ts walks every page with, on fixtures.
import { describe, expect, it } from "vitest";
import { bareCodesIn, visibleTextSegments } from "../e2e/bare-code.ts";
import { plainMaturityReason } from "../src/components/tier-blockers.ts";

const KNOWN = new Set(["FORBIDDEN_ROLE", "IMPORT_URL_FORBIDDEN", "UNBOUND_NODE_SECRET"]);

function codesIn(html: string): string[] {
  document.body.innerHTML = html;
  return bareCodesIn(visibleTextSegments(document.body, false), KNOWN).map((finding) => finding.split(" in ")[0]!);
}

describe("bare-code check", () => {
  it("flags the old `CODE: text` shape, a known code alone, and a code inside a sentence", () => {
    expect(codesIn("<p>FORBIDDEN_ROLE: Caller lacks the role for this.</p>")).toEqual(["FORBIDDEN_ROLE"]);
    expect(codesIn("<span>IMPORT_URL_FORBIDDEN</span>")).toEqual(["IMPORT_URL_FORBIDDEN"]);
    expect(codesIn("<p>The request failed with SOMETHING_BRAND_NEW today.</p>")).toEqual(["SOMETHING_BRAND_NEW"]);
    expect(codesIn("<p>Refused (<b>UNBOUND_NODE_SECRET</b>) for this step.</p>")).toEqual(["UNBOUND_NODE_SECRET"]);
  });

  it("flags a known code even in a code-styled element outside Details", () => {
    expect(codesIn("<p>Studio couldn't finish that. <code>FORBIDDEN_ROLE</code></p>")).toEqual(["FORBIDDEN_ROLE"]);
  });

  it("allows a code under a collapsed Details, or in a code element of an open one", () => {
    expect(codesIn("<p>Studio couldn't finish that.</p><details><summary>Details</summary><code>FORBIDDEN_ROLE: refused</code></details>")).toEqual([]);
    expect(codesIn("<details open><summary>Details</summary><code>SOMETHING_BRAND_NEW: refused</code></details>")).toEqual([]);
    // Open Details text that is not code-styled is copy, so a code there is still flagged.
    expect(codesIn("<details open><summary>Details</summary><p>FORBIDDEN_ROLE: refused</p></details>")).toEqual(["FORBIDDEN_ROLE"]);
  });

  it("allows an identifier a person types (a secret's name) in a code-styled element", () => {
    expect(codesIn('<p>Add the secret <code>PX_PAYMENT_SECRET_KEY</code>.</p><span class="font-mono">STRIPE_API_KEY</span>')).toEqual([]);
  });

  it("skips hidden text and ignores words that are not code-shaped", () => {
    expect(codesIn('<p hidden>FORBIDDEN_ROLE</p><p aria-hidden="true">FORBIDDEN_ROLE</p><p style="display:none">FORBIDDEN_ROLE</p>')).toEqual([]);
    expect(codesIn("<p>Deploy to PRODUCTION now. Use an API key, a URL or snake_case_name.</p>")).toEqual([]);
  });
});

describe("catalog maturity reasons", () => {
  it("drop a leading blocker code and keep the sentence", () => {
    expect(plainMaturityReason("CONFORMANCE_KIT_MISSING: Missing shared brick conformance kit suite.")).toBe("Missing shared brick conformance kit suite.");
    expect(plainMaturityReason("Imported by a builder")).toBe("Imported by a builder");
    expect(plainMaturityReason(undefined)).toBeUndefined();
  });
});
