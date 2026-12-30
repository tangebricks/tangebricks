// Story 14.15: the shared secret patterns read a long text once, and hide a private key that was cut off.
import { describe, expect, it } from "vitest";
import { scrubValuePatterns } from "../src/index.ts";

const BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const END = ["-----END ", "PRIVATE KEY-----"].join("");
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");

describe("secret patterns on long texts", () => {
  it.each([
    ["key headers", BEGIN.repeat(12_000)],
    ["half key headers", "-----BEGIN ".repeat(30_000)],
    ["token beginnings", "eyJ-".repeat(75_000)],
    ["token beginnings and dots", "eyJ-".repeat(75_000) + "." + "a.".repeat(20_000)],
    ["key headers and dots", `${BEGIN}.`.repeat(12_000)],
    ["tokens with a broken end", "eyJ-".repeat(75_000) + ".b.-"],
    ["dots", "a.".repeat(150_000)],
  ])("many %s take no time", (_what, text) => {
    const start = performance.now();
    scrubValuePatterns(text);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("a key without its last line loses what is left of it, and a whole one only itself", () => {
    expect(scrubValuePatterns(`a ${BEGIN}\nMIIEabc\n${END} b`)).toBe("a [REDACTED:pem] b");
    expect(scrubValuePatterns(`a ${BEGIN}\nMIIEabc\nMIIEdef`)).toBe("a [REDACTED:pem]");
    expect(scrubValuePatterns(`${BEGIN}\nA\n${END} b ${BEGIN}\nC\n${END} d`)).toBe("[REDACTED:pem] b [REDACTED:pem] d");
  });

  it("a cut key inside a JSON document leaves the document whole", () => {
    const events = [{ message: `bad key: ${BEGIN}\nMIIEabc` }, { message: "the next one" }];
    expect(JSON.parse(scrubValuePatterns(JSON.stringify(events)))).toEqual([{ message: "bad key: [REDACTED:pem]" }, { message: "the next one" }]);
  });

  it("a token is hidden wherever it stands, and what is before it stays", () => {
    for (const before of ["", "id-", "a.", "x_y-", "token=", "a b."]) {
      expect(scrubValuePatterns(`${before}${JWT} end`), before).toBe(`${before}[REDACTED:jwt] end`);
    }
    expect(scrubValuePatterns(`${JWT} ${JWT}`)).toBe("[REDACTED:jwt] [REDACTED:jwt]");
  });
});
