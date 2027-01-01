import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { NOTICE_DATE, TERMS, TERMS_VERSION, legalHtml, privacySections } from "../src/legal.ts";

const OPERATOR = { name: 'Example & "Sons"', contact: "help@example.com", country: "Exampleland" };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

it("the words of a version never change: new ones need a new version, for the terms in the backend too", () => {
  const terms: Record<string, string> = { "2027-01-01": "cc5da41c507b6e47" };
  const notice: Record<string, string> = { "2027-01-01": "74810a5b4ca5aecc" };
  expect(hash(TERMS)).toBe(terms[TERMS_VERSION]);
  expect(hash(privacySections("x"))).toBe(notice[NOTICE_DATE]);
});

it("a deploy always builds for the internet", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  expect(scripts.deploy).toMatch(/^vite build --mode live && /);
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
