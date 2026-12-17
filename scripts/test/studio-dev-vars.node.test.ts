// scripts/studio-dev-vars.ts, run by `pnpm --filter @tangebricks/studio-api dev`: a fresh clone gets .dev.vars made from
// .dev.vars.example with generated values for Studio's own secrets; an existing .dev.vars is left byte for byte; a
// missing example fails with a clear message.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { ensureStudioDevVars, studioDevVarsFrom } from "../studio-dev-vars.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const script = join(repoRoot, "scripts", "studio-dev-vars.ts");
const realExample = join(repoRoot, "apps", "studio-api", ".dev.vars.example");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(withExample: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "px-studio-dev-vars-"));
  dirs.push(dir);
  if (withExample) copyFileSync(realExample, join(dir, ".dev.vars.example"));
  return dir;
}

const SELF_MADE = ["BETTER_AUTH_SECRET", "PX_VAULT_KEY", "PX_CONN_KEY", "PX_TOKEN_KEK", "PX_TELEMETRY_SECRET"];

describe("studio .dev.vars from the example", () => {
  test("fresh clone: each placeholder gets a fresh 64-hex value, every other line is copied verbatim", () => {
    const dir = tempDir(true);
    const result = ensureStudioDevVars(dir);
    expect(result).toEqual({ created: true, generated: SELF_MADE });

    const example = readFileSync(realExample, "utf8").split("\n");
    const written = readFileSync(join(dir, ".dev.vars"), "utf8").split("\n");
    expect(written).toHaveLength(example.length);
    const values = new Set<string>();
    written.forEach((line, i) => {
      const name = /^([A-Z_]+)=replace-with-/.exec(example[i]!)?.[1];
      if (!name) {
        expect(line).toBe(example[i]);
        return;
      }
      const value = line.replace(/\r$/, "").slice(name.length + 1);
      expect(line.startsWith(`${name}=`)).toBe(true);
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      values.add(value);
    });
    expect(values.size).toBe(SELF_MADE.length);
    // Provider settings stay commented, as in the example.
    expect(written).toContain("# GITHUB_CLIENT_SECRET=");
    expect(written.some((line) => /^(GITHUB_|VAPID_|PX_PLATFORM_OPERATORS)/.test(line))).toBe(false);
  });

  test("second run: an existing .dev.vars is byte-identical and nothing is generated", () => {
    const dir = tempDir(true);
    writeFileSync(join(dir, ".dev.vars"), "BETTER_AUTH_SECRET=mine\r\n# kept as is\n");
    const before = readFileSync(join(dir, ".dev.vars"));
    let calls = 0;
    const result = ensureStudioDevVars(dir, { randomHex: () => String(++calls) });
    expect(result).toEqual({ created: false, generated: [] });
    expect(calls).toBe(0);
    expect(readFileSync(join(dir, ".dev.vars")).equals(before)).toBe(true);

    ensureStudioDevVars(dir);
    expect(readFileSync(join(dir, ".dev.vars")).equals(before)).toBe(true);
  });

  test("existing .dev.vars with no example: left alone, no error", () => {
    const dir = tempDir(false);
    writeFileSync(join(dir, ".dev.vars"), "BETTER_AUTH_SECRET=mine\n");
    const before = readFileSync(join(dir, ".dev.vars"));
    expect(ensureStudioDevVars(dir)).toEqual({ created: false, generated: [] });
    expect(readFileSync(join(dir, ".dev.vars")).equals(before)).toBe(true);
  });

  test("missing example: fails with a message naming the file, writes nothing", () => {
    const dir = tempDir(false);
    expect(() => ensureStudioDevVars(dir)).toThrow(/\.dev\.vars\.example is missing/);
    expect(existsSync(join(dir, ".dev.vars"))).toBe(false);
  });

  test("CRLF lines keep their line ending", () => {
    const { text, generated } = studioDevVarsFrom("# c\r\nA_KEY=replace-with-x\r\nB=keep\r\n", () => "ab");
    expect(text).toBe("# c\r\nA_KEY=ab\r\nB=keep\r\n");
    expect(generated).toEqual(["A_KEY"]);
  });

  test("CLI: prints the names it generated, never a value; a second run prints nothing and exits 0", () => {
    const dir = tempDir(true);
    const runCli = (target: string) =>
      spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `import { main } from ${JSON.stringify(pathToFileURL(script).href)}; process.exit(main(${JSON.stringify(target)}));`],
        {
          encoding: "utf8",
        },
      );
    const first = runCli(dir);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(SELF_MADE.join(", "));
    const written = readFileSync(join(dir, ".dev.vars"), "utf8");
    for (const value of written.match(/[0-9a-f]{64}/g) ?? []) expect(first.stdout + first.stderr).not.toContain(value);

    const second = runCli(dir);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe("");
    expect(readFileSync(join(dir, ".dev.vars"), "utf8")).toBe(written);

    const missing = tempDir(false);
    const failed = runCli(missing);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/\.dev\.vars\.example is missing/);
  });
});
