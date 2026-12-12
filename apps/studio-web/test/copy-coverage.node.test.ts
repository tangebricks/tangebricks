// Story 7.10 (AD-10): every code studio-web can be shown has plain copy. The code lists are read from the producers
// (studio-api, the deploy package, the readiness producer, the graph validator and studio-web's own validation), so a
// new code without a sentence fails here.
import { describe, expect, test } from "vitest";
import { ERROR_COPY, errorCopy } from "../src/copy/errors.ts";
import { knownReadinessCodes, readinessCopy } from "../src/copy/readiness.ts";
import { apiErrorCodes, readinessNeedCodes, studioApiImportCodes } from "./copy-code-lists.ts";

const BARE_CODE = /^[A-Z][A-Z0-9_]{3,}$/;
const APOLOGY = /\b(sorry|apologi[sz]e|apologies|oops|unfortunately)\b/i;

describe("Story 7.10: every API error code has a sentence", () => {
  const codes = apiErrorCodes();

  test("the producers' code lists were read", () => {
    // A broken reader would find nothing and pass vacuously.
    expect(codes.length).toBeGreaterThan(150);
    expect(codes).toContain("FORBIDDEN_ROLE");
    expect(codes).toContain("IMPORT_URL_FORBIDDEN");
    expect(codes).toContain("GLOBAL_API_KEY_REJECTED");
  });

  test("each code has its own entry, a sentence and no raw code or apology", () => {
    const missing = codes.filter((code) => !Object.hasOwn(ERROR_COPY, code));
    expect(missing, `codes with no copy in src/copy/errors.ts: ${missing.join(", ")}`).toEqual([]);
    for (const code of codes) {
      const copy = errorCopy(code);
      expect(copy.known).toBe(true);
      expect(copy.sentence).toMatch(/^[A-Z].*[.]$/);
      expect(copy.sentence).not.toMatch(BARE_CODE);
      expect(`${copy.sentence} ${copy.fix ?? ""}`).not.toContain(code);
      expect(`${copy.sentence} ${copy.fix ?? ""}`).not.toMatch(APOLOGY);
    }
  });
});

describe("Story 10.6: every IMPORT_ code studio-api returns has a sentence and a fix", () => {
  const codes = studioApiImportCodes();

  test("the import codes were read, including the request cap the routes answer themselves", () => {
    expect(codes.length).toBeGreaterThan(15);
    expect(codes).toEqual(expect.arrayContaining(["IMPORT_URL_NOT_HTTPS", "IMPORT_URL_CREDENTIALS", "IMPORT_SPEC_TOO_LARGE", "IMPORT_TOO_MANY_OPERATIONS"]));
    expect(codes).toContain("IMPORT_REQUEST_TOO_LARGE");
    // The general reader finds them too, so the coverage test above holds them to the same rules.
    expect(apiErrorCodes()).toEqual(expect.arrayContaining(codes));
  });

  test("each has its own entry with a sentence and a fix, neither naming the code", () => {
    const missing = codes.filter((code) => !Object.hasOwn(ERROR_COPY, code));
    expect(missing, `IMPORT_ codes with no copy in src/copy/errors.ts: ${missing.join(", ")}`).toEqual([]);
    for (const code of codes) {
      const copy = errorCopy(code);
      expect(copy.sentence, code).toMatch(/^[A-Z].*[.]$/);
      expect(copy.fix, code).toMatch(/^[A-Z].*[.]$/);
      expect(`${copy.sentence} ${copy.fix}`).not.toContain(code);
    }
  });
});

describe("Story 7.10: every readiness need code has a sentence", () => {
  const codes = readinessNeedCodes();

  test("the producers' code lists were read", () => {
    expect(codes.length).toBeGreaterThan(25);
    expect(codes).toContain("UNBOUND_BRICK_SECRET");
    expect(codes).toContain("no_trigger");
    expect(codes).toContain("BROKEN_DATA_PILL");
    expect(codes).toContain("SECRET_REVOKED");
  });

  test("each code has its own entry, a sentence, a fix action where the need is fixable, and no raw code", () => {
    const known = new Set(knownReadinessCodes());
    const missing = codes.filter((code) => !known.has(code));
    expect(missing, `codes with no copy in src/copy/readiness.ts: ${missing.join(", ")}`).toEqual([]);
    for (const code of codes) {
      const copy = readinessCopy(code, { brick: "billing", secret: "STRIPE_KEY", workflow: "wf_1", step: "n_1" });
      expect(copy.known).toBe(true);
      expect(copy.sentence).toMatch(/^[A-Z].*[.]$/);
      expect(`${copy.sentence} ${copy.fix ?? ""}`).not.toContain(code);
      expect(`${copy.sentence} ${copy.fix ?? ""}`).not.toMatch(APOLOGY);
      // Every need that is a problem names its fix and the button that jumps to it (a valid secret is not a problem).
      if (code !== "SECRET_VALID" && code !== "SECRET_CONNECTED") {
        expect(copy.fix, code).toBeTruthy();
        expect(copy.action, code).toBeTruthy();
      }
    }
  });
});
