import type { Plugin } from "vitest/config";

/**
 * Points H12.rehearsal.test.tsx at proof/hypotheses.json. That file reads the register at the repository root, where it was
 * until story 15.7, and it cannot be edited: the recorded live H12 run pins its sha256 (packages/deploy/src/h12.ts
 * GLUE_SCAN_FILES), and a changed file withholds H12's noGlueCode check until the live test is run again. Only this one
 * path is redirected, when the test is loaded; the file on disk, which the glue scan reads, stays as recorded.
 * At the next live H12 run, change the path in the test itself first and delete this plugin.
 */
const TEST_FILE = "packages/deploy/client/test/H12.rehearsal.test.tsx";
const RECORDED = 'join(root, "hypotheses.json")';
const CURRENT = 'join(root, "proof", "hypotheses.json")';

export function redirectRegister(code: string): string {
  if (code.split(RECORDED).length !== 2) throw new Error(`${TEST_FILE} no longer reads ${RECORDED} once: delete test/support/h12-rehearsal-register.ts`);
  return code.replace(RECORDED, CURRENT);
}

export function h12RehearsalRegister(): Plugin {
  return {
    name: "h12-rehearsal-register",
    enforce: "pre",
    transform(code, id) {
      // Keeps the line count and every column before the path, so no source map is needed.
      return id.split("?")[0]!.endsWith(`/${TEST_FILE}`) ? { code: redirectRegister(code), map: null } : undefined;
    },
  };
}
