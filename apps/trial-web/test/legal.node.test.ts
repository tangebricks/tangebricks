import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { TERMS, TERMS_VERSION, legalHtml } from "../src/legal.ts";

const OPERATOR = { name: 'Example & "Sons"', contact: "help@example.com", country: "Exampleland" };

it("the terms of a version never change: new words need a new version here and in the backend", () => {
  const published: Record<string, string> = { "2027-01-01": "65a799b1951c4e36" };
  expect(createHash("sha256").update(JSON.stringify(TERMS)).digest("hex").slice(0, 16)).toBe(published[TERMS_VERSION]);
});

it.each(["terms", "privacy"] as const)("the %s page names who is responsible, and links safely", (page) => {
  const html = legalHtml(page, OPERATOR);
  expect(html).toContain("Example &#38; &#34;Sons&#34;, Exampleland");
  expect(html).toContain('<a href="mailto:help@example.com" rel="noreferrer">help@example.com</a>');
  // No link left unread, and nothing undecided or unproven slips in.
  expect(html).not.toMatch(/\]\(|\[|lawyer|legal advice/i);
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) expect(href).toMatch(/^(https:\/\/|mailto:|\/(terms|privacy)$)/);
  expect(legalHtml(page, { ...OPERATOR, contact: "https://example.com/contact" })).toContain('href="https://example.com/contact"');
});

it("the terms page shows its version", () => expect(legalHtml("terms", OPERATOR)).toContain(`Version ${TERMS_VERSION}.`));
