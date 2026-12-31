import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, test, vi } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import {
  EJECT_MARKER,
  WORKERS_TYPES_VERSION,
  WRANGLER_MIGRATIONS_TABLE,
  WRANGLER_VERSION,
  checkEjectedFiles,
  checkEjectedFolder,
  ejectedHeader,
  forbiddenPaths,
  notOnRegistry,
  planEject,
  registryEnv,
  unsafePath,
  writeEject,
} from "../src/index.ts";
import { blueprintPath, main, parseEjectArgs, userCwd } from "../src/bin.ts";
import { firstPartyPeers, peerProblems } from "../src/eject.ts";
import { parseLockImporters } from "../src/lockfile.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const reference = JSON.parse(readFileSync(join(repoRoot, "presets", "reference-ai-saas.blueprint.json"), "utf8")) as Record<string, unknown>;
const DATE = "2026-11-30";

const made: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "px-eject-test-"));
  made.push(dir);
  return dir;
};
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const plan = (blueprint: unknown = reference, date = DATE, extra: { allowStubIdentity?: boolean } = {}) =>
  planEject({ blueprint, catalog, repoRoot, date, mode: "vendor", ...extra });

const okPlan = (blueprint: unknown = reference, date = DATE) => {
  const result = plan(blueprint, date);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result;
};

describe("ejecting the reference preset", () => {
  const result = okPlan();
  const files = result.files;
  const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };

  test("vendors exactly the first-party packages the app reaches, each from vendor/", () => {
    const vendorDirs = [
      ...new Set(
        Object.keys(files)
          .filter((p) => p.startsWith("vendor/"))
          .map((p) => p.split("/")[1]),
      ),
    ].sort();
    expect(vendorDirs).toEqual(result.vendored.map((name) => name.slice("@tangebricks/".length)));
    // Every brick of the blueprint is vendored, with the SDK it is built on.
    const bricks = (reference.bricks as Array<string | { id: string }>).map((b) => `@tangebricks/${typeof b === "string" ? b : b.id}`);
    for (const brick of bricks) expect(result.vendored).toContain(brick);
    expect(result.vendored).toContain("@tangebricks/sdk");
    // Platform code the app does not import is not copied (the assembler, the deploy tool, the graph runtime).
    for (const name of ["@tangebricks/assembler", "@tangebricks/deploy", "@tangebricks/runtime", "@tangebricks/cli"])
      expect(result.vendored).not.toContain(name);
    for (const name of result.vendored) expect(pkg.dependencies[name]).toBe(`file:./vendor/${name.slice("@tangebricks/".length)}`);
  });

  test("copies no tests or fixtures, and keeps each vendored package's licence", () => {
    const vendored = Object.keys(files).filter((p) => p.startsWith("vendor/"));
    expect(vendored.filter((p) => /\/(test|tests|fixtures|client)\//.test(p) || p.endsWith(".test.ts"))).toEqual([]);
    for (const name of result.vendored) {
      const dir = `vendor/${name.slice("@tangebricks/".length)}`;
      expect(files[`${dir}/LICENSE`], dir).toContain("Apache License");
      expect(JSON.parse(files[`${dir}/package.json`]!)).toMatchObject({ name, license: "Apache-2.0", private: true });
    }
    expect(files["LICENSE"]).toContain("Apache License");
  });

  test("no workspace: dependency is left, and third-party packages are pinned to the lockfile's exact versions", () => {
    for (const [path, text] of Object.entries(files)) if (path.endsWith("package.json")) expect(text, path).not.toContain("workspace:");
    const locked = parseLockImporters(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
    const lockedAnywhere = (dep: string) => [...locked.values()].some((deps) => deps.get(dep) === pkg.dependencies[dep]);
    for (const dep of Object.keys(pkg.dependencies).filter((d) => !d.startsWith("@tangebricks/"))) expect(lockedAnywhere(dep), dep).toBe(true);
    expect(pkg.devDependencies.wrangler).toBe(WRANGLER_VERSION);
  });

  test('generated headers say "yours to edit"; no "Do not edit" is left outside the migrations', () => {
    const header = ejectedHeader((catalog.catalogVersion ?? "").slice(0, 12), DATE);
    expect(files["src/index.ts"]!.split("\n")[0]).toBe(header);
    expect(files["wrangler.jsonc"]!.split("\n")[0]).toBe(header);
    for (const [path, text] of Object.entries(files)) {
      if (path.startsWith("vendor/") || path.startsWith("migrations/")) continue;
      expect(text, path).not.toContain("Do not edit");
      expect(text, path).not.toMatch(/^\/\/ (Assembled|Emitted) by @tangebricks\/assembler/);
    }
  });

  test("migrations are byte for byte what the assembler wrote (the app checks their sha256)", () => {
    const assembled = okPlan();
    for (const path of Object.keys(files).filter((p) => p.startsWith("migrations/"))) expect(files[path]).toBe(assembled.files[path]);
  });

  test("project.json is kept as a record, marked ejected; README, .gitignore and the secret placeholders are written", () => {
    const lock = JSON.parse(files["project.json"]!) as { ejected?: { from: string; date: string }; bricks: unknown[] };
    expect(lock.ejected).toMatchObject({ from: "Tangebricks", date: DATE });
    expect(lock.bricks.length).toBeGreaterThan(0);
    expect(files["README.md"]).toContain("npx wrangler dev");
    expect(files["README.md"]).toContain("npx wrangler deploy");
    expect(files[".gitignore"]).toContain(".dev.vars");
    expect(files[".dev.vars.example"]).toMatch(/^BETTER_AUTH_SECRET=$/m);
    // Placeholders only: every variable line is empty after the "=".
    for (const line of files[".dev.vars.example"]!.split("\n").filter((l) => l && !l.startsWith("#"))) expect(line).toMatch(/^[A-Z0-9_]+=$/);
    expect(JSON.parse(files[EJECT_MARKER]!)).toMatchObject({ ejectedFrom: "Tangebricks", project: "reference-ai-saas", date: DATE });
  });

  test("assembler-time options are already resolved in the emitted code", () => {
    for (const [path, text] of Object.entries(files)) {
      if (path.startsWith("vendor/") || !path.endsWith(".ts")) continue;
      expect(text, path).not.toMatch(/["']\$(import|setting|capability)["']/);
    }
  });

  test("no file names this repository's location", () => {
    for (const [path, text] of Object.entries(files)) {
      expect(text, path).not.toContain(repoRoot);
      expect(text, path).not.toContain(repoRoot.split("\\").join("/"));
    }
  });

  test("its own self-check passes", () => {
    expect(checkEjectedFiles(files)).toEqual([]);
  });

  test("is deterministic: the same blueprint gives the same files, and only the date lines move with the date", () => {
    expect(okPlan().files).toEqual(files);
    const later = okPlan(reference, "2027-01-02").files;
    expect(Object.keys(later)).toEqual(Object.keys(files));
    const differ = Object.keys(files).filter((p) => later[p] !== files[p]);
    for (const path of differ) expect(later[path]!.split(DATE).join("2027-01-02"), path).toBe(later[path]);
    for (const path of differ) expect(files[path]!.split(DATE).join("2027-01-02"), path).toBe(later[path]);
    expect(differ).toContain("src/index.ts");
  });
});

describe("refusals", () => {
  test("a blueprint with an unknown brick is a clear error", () => {
    const result = plan({ ...reference, bricks: [...(reference.bricks as unknown[]), "no-such-brick"] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain("no-such-brick");
  });

  test("a blueprint that still lists the retired admin-console is refused, naming platform-admin (story 14.5)", () => {
    const result = plan({ ...reference, bricks: [...(reference.bricks as unknown[]), "admin-console"] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain('"admin-console" was retired and is no longer in the catalog: use "platform-admin" instead');
  });

  test("the header-trusting stub identity is refused unless asked for", () => {
    const stub = { project: "stub-app", bricks: ["multi-workspace", "credit-wallet"] };
    const refused = plan(stub);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.errors.join("\n")).toContain("--allow-stub-identity");
    const allowed = plan(stub, DATE, { allowStubIdentity: true });
    expect(allowed.ok, allowed.ok ? "" : allowed.errors.join("\n")).toBe(true);
    if (allowed.ok) expect(checkEjectedFiles(allowed.files)).toEqual([]);
  });

  test("a date that is not YYYY-MM-DD is refused", () => {
    expect(plan(reference, "30/11/2026").ok).toBe(false);
  });
});

describe("the self-check catches a folder that is not self-contained", () => {
  const base = okPlan().files;
  const withChange = (path: string, edit: (text: string) => string) => checkEjectedFiles({ ...base, [path]: edit(base[path] ?? "") });

  test.each([
    ["a workspace: dependency", "package.json", (t: string) => t.replace('"file:./vendor/sdk"', '"workspace:*"'), "still"],
    [
      "a file: dependency outside the folder",
      "package.json",
      (t: string) => t.replace('"file:./vendor/sdk"', '"file:../../packages/sdk"'),
      "outside the folder",
    ],
    ["a relative import that climbs out", "src/index.ts", (t: string) => `import "../../packages/sdk/src/index.ts";\n${t}`, "climbs out"],
    ["a first-party import that is not vendored", "src/index.ts", (t: string) => `import "@tangebricks/runtime";\n${t}`, "does not declare"],
    ["an undeclared third-party import", "src/index.ts", (t: string) => `import "left-pad";\n${t}`, "does not declare"],
    ["a range instead of an exact version", "package.json", (t: string) => t.replace('"hono": "4.13.28"', '"hono": "^4.13.28"'), "not one exact version"],
    ["a generated header left behind", "src/index.ts", (t: string) => `// Assembled by @tangebricks/assembler. Do not edit.\n${t}`, "Do not edit"],
  ])("%s", (_label, path, edit, message) => {
    const problems = withChange(path, edit);
    expect(problems.join("\n")).toContain(message);
  });
});

describe("writing the folder", () => {
  const files = okPlan().files;
  const marker = (out: string) => JSON.parse(readFileSync(join(out, EJECT_MARKER), "utf8")) as { files: Record<string, string> };

  test("writes into an empty folder, records every file it wrote with its sha256, and checks what is on disk", () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files, { repoRoot })).toEqual([]);
    expect(readdirSync(join(out, "vendor")).length).toBeGreaterThan(1);
    expect(checkEjectedFolder(out)).toEqual([]);
    const recorded = marker(out).files;
    expect(Object.keys(recorded).sort()).toEqual(
      Object.keys(files)
        .filter((p) => p !== EJECT_MARKER)
        .sort(),
    );
    expect(recorded["src/index.ts"]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("refuses a non-empty folder without --force, and with --force one that eject did not write", () => {
    const out = scratch();
    writeFileSync(join(out, "notes.txt"), "mine");
    expect(writeEject(out, files).join("\n")).toContain("--force");
    expect(writeEject(out, files, { force: true }).join("\n")).toContain(EJECT_MARKER);
    expect(readFileSync(join(out, "notes.txt"), "utf8")).toBe("mine");
  });

  test("--force replaces an earlier eject whose files are unchanged; install and build output stay", () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files)).toEqual([]);
    mkdirSync(join(out, "node_modules", "x"), { recursive: true });
    writeFileSync(join(out, "node_modules", "x", "index.js"), "1");
    rmSync(join(out, "README.md"));
    expect(writeEject(out, files, { force: true })).toEqual([]);
    expect(existsSync(join(out, "README.md"))).toBe(true);
    expect(existsSync(join(out, "node_modules", "x", "index.js"))).toBe(true);
  });

  test("--force removes nothing when a file was added or changed, and lists them", () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files)).toEqual([]);
    mkdirSync(join(out, "extra"));
    writeFileSync(join(out, "extra", "mine.ts"), "export {};\n");
    writeFileSync(join(out, "src", "index.ts"), "// my edit\n");
    const problems = writeEject(out, files, { force: true }).join("\n");
    expect(problems).toContain("not written by eject: extra/mine.ts");
    expect(problems).toContain("changed since the eject: src/index.ts");
    expect(readFileSync(join(out, "src", "index.ts"), "utf8")).toBe("// my edit\n");
    expect(existsSync(join(out, "README.md"))).toBe(true);
  });

  test("--force never touches a git repository", () => {
    const out = join(scratch(), "app");
    expect(writeEject(out, files)).toEqual([]);
    mkdirSync(join(out, ".git"));
    expect(writeEject(out, files, { force: true }).join("\n")).toContain(".git");
    expect(existsSync(join(out, "README.md"))).toBe(true);
  });

  test("--force refuses a marker that is not valid, or that lists a path outside the folder", () => {
    for (const bad of [
      "{not json",
      JSON.stringify({ ejectedFrom: "Tangebricks" }),
      JSON.stringify({ ejectedFrom: "Tangebricks", files: { "../x": "0".repeat(64) } }),
    ]) {
      const out = join(scratch(), "app");
      expect(writeEject(out, files)).toEqual([]);
      writeFileSync(join(out, EJECT_MARKER), bad);
      expect(writeEject(out, files, { force: true }).join("\n"), bad).toMatch(/not valid JSON|lists no written files|\.\./);
      expect(existsSync(join(out, "README.md"))).toBe(true);
    }
  });

  test("paths to write or remove are plain relative paths", () => {
    for (const bad of ["../x", "/etc/x", "C:/x", "a\\b", "a/../b", "a//b", "./a", ""]) expect(unsafePath(bad), bad).toBeDefined();
    expect(unsafePath("vendor/sdk/src/index.ts")).toBeUndefined();
    expect(writeEject(join(scratch(), "app"), { ...files, "../escape.txt": "x" }).join("\n")).toContain("refusing to write");
  });

  test("never writes inside the repository, to its root, or above it", () => {
    expect(writeEject(join(repoRoot, "out", "ejected-app"), files, { repoRoot }).join("\n")).toContain("inside the repository");
    expect(writeEject(repoRoot, files, { repoRoot, force: true }).join("\n")).toContain("the repository");
    expect(writeEject(resolve(repoRoot, ".."), files, { repoRoot, force: true }).join("\n")).toContain("the repository");
  });
});

describe("the tangebricks command", () => {
  test("parses eject's arguments", () => {
    expect(parseEjectArgs(["reference-ai-saas", "--out", "x", "--force", "--no-lockfile", "--date", DATE])).toEqual({
      input: "reference-ai-saas",
      out: "x",
      force: true,
      lockfile: false,
      allowStubIdentity: false,
      vendor: false,
      date: DATE,
    });
    expect(parseEjectArgs(["reference-ai-saas", "--out", "x"])).toMatchObject({ lockfile: true });
    expect(parseEjectArgs(["reference-ai-saas"])).toContain("--out");
    expect(parseEjectArgs(["--out", "x"])).toContain("blueprint");
    expect(parseEjectArgs(["a", "--bogus", "--out", "x"])).toContain("--bogus");
  });

  test("finds a preset by name, or a blueprint by a path relative to the user's folder (INIT_CWD)", () => {
    expect(blueprintPath("reference-ai-saas", repoRoot)).toBe(join(repoRoot, "presets", "reference-ai-saas.blueprint.json"));
    expect(blueprintPath("marketplace.blueprint.json", repoRoot, join(repoRoot, "presets"))).toBe(join(repoRoot, "presets", "marketplace.blueprint.json"));
    expect(blueprintPath("no-such-preset", repoRoot)).toBeUndefined();
    expect(userCwd({ INIT_CWD: "/somewhere" })).toBe("/somewhere");
    expect(userCwd({})).toBe(process.cwd());
  });

  test("ejects end to end and exits 0", () => {
    const out = join(scratch(), "app");
    expect(main(["eject", "reference-ai-saas", "--out", out, "--date", DATE, "--no-lockfile", "--vendor"])).toBe(0);
    expect(JSON.parse(readFileSync(join(out, EJECT_MARKER), "utf8"))).toMatchObject({ date: DATE });
    expect(main(["eject", "reference-ai-saas", "--out", out, "--no-lockfile", "--vendor"])).toBe(1);
    expect(main(["nope"])).toBe(2);
  });

  test("story 4.2: --help (and -h, help) prints the usage and exits 0; no command still exits 2", () => {
    for (const flag of ["--help", "-h", "help"]) expect(main([flag]), flag).toBe(0);
    expect(main([])).toBe(2);
  });
});

describe("every preset", () => {
  const presets = readdirSync(join(repoRoot, "presets")).filter((f) => f.endsWith(".blueprint.json"));

  test.each(presets)("%s ejects, or is refused naming the brick that cannot be ejected yet", (file) => {
    const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", file), "utf8")) as { bricks: Array<string | { id: string }> };
    const ids = blueprint.bricks.map((b) => (typeof b === "string" ? b : b.id));
    const result = planEject({ blueprint, catalog, repoRoot, date: DATE, allowStubIdentity: true, mode: "vendor" });
    if (result.ok) {
      expect(checkEjectedFiles(result.files)).toEqual([]);
      return;
    }
    for (const error of result.errors) {
      const named = /^brick "([a-z0-9-]+)" cannot be ejected yet: /.exec(error);
      expect(named, error).not.toBeNull();
      expect(ids, error).toContain(named![1]);
    }
  });

  test("a brick that imports @tangebricks/assembler at run time is vendored with the assembler (story 4.2: it no longer reaches into deploy)", () => {
    const blueprint = {
      project: "hooks",
      identity: "core-auth",
      bricks: ["multi-workspace", { id: "core-auth", config: { authProfile: "paid" } }, "webhook-gateway"],
    };
    const result = planEject({ blueprint, catalog, repoRoot, date: DATE, mode: "vendor" });
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.vendored).toEqual(expect.arrayContaining(["@tangebricks/webhook-gateway", "@tangebricks/assembler"]));
    expect(Object.keys(result.files).some((f) => f.includes("/deploy/"))).toBe(false);
    expect(checkEjectedFiles(result.files)).toEqual([]);
  });
});

describe("the ejected app's readiness and settings", () => {
  const files = okPlan().files;

  test("/readyz accepts migrations recorded by wrangler (d1_migrations) as well as by a Tangebricks deploy", () => {
    const entry = files["src/index.ts"]!;
    expect(entry).toContain(`SELECT name, NULL AS sha256 FROM ${WRANGLER_MIGRATIONS_TABLE}`);
    expect(entry).toContain("SELECT name, sha256 FROM _projectx_migrations");
    expect(entry).not.toContain('db!.prepare("SELECT name, sha256 FROM _projectx_migrations").all');
    expect(files["wrangler.jsonc"]).toContain(`"migrations_table": "${WRANGLER_MIGRATIONS_TABLE}"`);
  });

  test("the settings the code reads are listed without values, and secrets are not repeated there", () => {
    const vars = files[".dev.vars.example"]!;
    for (const name of ["PX_ALLOWED_ORIGINS", "PX_APP_BASE_URL"]) {
      expect(vars).toContain(`# ${name}=`);
      expect(files["README.md"]).toContain(`\`${name}\``);
    }
    expect(vars).not.toContain("# BETTER_AUTH_SECRET=");
    expect(vars).not.toMatch(/^# DB=$/m);
  });

  test("story 14.2: .dev.vars.example lists the unsigned-webhook flag as local only, not among the settings to put in production", () => {
    const bricks = [...(reference.bricks as unknown[]), "webhook-gateway"];
    const vars = okPlan({ ...reference, bricks }).files[".dev.vars.example"]!;
    expect(vars).toMatch(/^# Local development only: .*\n# PX_WEBHOOK_ALLOW_UNSIGNED=$/m);
    expect(vars.split("PX_WEBHOOK_ALLOW_UNSIGNED")).toHaveLength(2);
    expect(files[".dev.vars.example"]).not.toContain("PX_WEBHOOK_ALLOW_UNSIGNED");
  });

  test("story 4.27: .dev.vars.example names the email providers (outbox, cloudflare with its binding, zeptomail)", () => {
    const vars = files[".dev.vars.example"]!;
    expect(vars).toMatch(/^PX_EMAIL_PROVIDER=$/m);
    expect(vars).toContain("# - unset or outbox:");
    expect(vars).toContain("# - cloudflare: Cloudflare Email Sending.");
    expect(vars).toContain('"send_email": [{ "name": "EMAIL" }]');
    expect(vars).toContain("# - zeptomail: ZeptoMail.");
    expect(vars).toContain("docs/email.md");
    // The binding is a documented addition, not in wrangler.jsonc by default (story 4.27's open question).
    expect(files["wrangler.jsonc"]).not.toContain("send_email");
  });

  test("type-checking is set up, the app is not stamped with a licence, and the README says the packages come from vendor/, not npm", () => {
    const pkg = JSON.parse(files["package.json"]!) as { license?: string; scripts: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.license).toBeUndefined();
    // Story 15.11: the types of the API client are checked against openapi.json first.
    expect(pkg.scripts.typecheck).toBe("node scripts/api-client.mjs --check && tsc --noEmit");
    expect(pkg.devDependencies["@cloudflare/workers-types"]).toBe(WORKERS_TYPES_VERSION);
    expect(pkg.devDependencies.typescript).toMatch(/^\d+\.\d+\.\d+$/);
    expect(JSON.parse(files["tsconfig.json"]!)).toMatchObject({ compilerOptions: { types: ["@cloudflare/workers-types", "node"] } });
    expect(files["README.md"]).toContain("packages are installed from `vendor/` (`file:./vendor/...`), not from npm.");
  });

  test("code that imports node:* gets Node's types at the repository's locked version; code that does not, none", () => {
    // The reference app's identity (core-auth) imports node:crypto.
    const nodeImporters = Object.entries(files).filter(([path, text]) => path.endsWith(".ts") && /from\s+["']node:/.test(text));
    expect(nodeImporters.length).toBeGreaterThan(0);
    const lockedAtRoot = parseLockImporters(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"))
      .get(".")!
      .get("@types/node")!;
    expect(lockedAtRoot).toMatch(/^\d+\.\d+\.\d+$/);
    const pkg = JSON.parse(files["package.json"]!) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies["@types/node"]).toBe(lockedAtRoot);
    expect((JSON.parse(files["tsconfig.json"]!) as { compilerOptions: { types: string[] } }).compilerOptions.types).toEqual([
      "@cloudflare/workers-types",
      "node",
    ]);

    // A project whose app code imports no node:* module gets only the Workers types in tsconfig. Story 4.26: @types/node is
    // still installed, at the same version, because the tests' config (vitest.config.ts, run by Node) and vitest's own
    // types need it.
    const plain = plan({ project: "plain-app", bricks: ["multi-workspace", "credit-wallet"] }, DATE, { allowStubIdentity: true });
    expect(plain.ok, plain.ok ? "" : plain.errors.join("\n")).toBe(true);
    if (!plain.ok) return;
    const appCode = Object.entries(plain.files).filter(([path]) => path.endsWith(".ts") && path !== "vitest.config.ts");
    expect(appCode.some(([, text]) => /from\s+["']node:/.test(text))).toBe(false);
    expect((JSON.parse(plain.files["package.json"]!) as { devDependencies: Record<string, string> }).devDependencies["@types/node"]).toBe(lockedAtRoot);
    expect((JSON.parse(plain.files["tsconfig.json"]!) as { compilerOptions: { types: string[] } }).compilerOptions.types).toEqual([
      "@cloudflare/workers-types",
    ]);
  });

  test("relative links in vendored READMEs that point outside the folder become plain text", () => {
    for (const [path, text] of Object.entries(files)) {
      if (!path.startsWith("vendor/") || !path.endsWith(".md")) continue;
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1]!;
        if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
        const resolved = join(path, "..", target.split("#")[0]!).split("\\").join("/");
        expect(
          Object.keys(files).some((f) => f === resolved || f.startsWith(`${resolved}/`)),
          `${path}: ${target}`,
        ).toBe(true);
      }
    }
  });

  test("the repository's location is caught in every spelling, and the home folder too", () => {
    const spellings = forbiddenPaths(repoRoot);
    const base = { ...files };
    for (const spelling of spellings) {
      const problems = checkEjectedFiles({ ...base, "src/note.ts": `// built at ${spelling.toUpperCase()}\n` }, { forbiddenPaths: spellings });
      expect(problems.join("\n"), spelling).toContain("names a path");
    }
    expect(spellings.some((s) => s.startsWith("file:"))).toBe(true);
    expect(spellings.some((s) => s.toLowerCase().includes(homedir().split("\\").join("/").toLowerCase()))).toBe(true);
  });
});

describe("the cli knows no brick", () => {
  const sourceDir = join(repoRoot, "packages", "cli", "src");
  const sources = readdirSync(sourceDir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ file: f, text: readFileSync(join(sourceDir, f), "utf8") }));
  const names = new Set<string>();
  for (const { manifest } of Object.values(catalog.bricks)) {
    names.add(manifest.id);
    names.add(manifest.worker.package);
    for (const route of manifest.worker.routes) names.add(route.factory);
  }

  test("no brick id, package or route factory appears in the cli's source", () => {
    expect(names.size).toBeGreaterThan(10);
    const found = sources.flatMap(({ file, text }) => [...names].filter((name) => text.includes(name)).map((name) => `${file}: ${name}`));
    expect(found).toEqual([]);
  });
});

describe("reading the lockfile", () => {
  test("takes each importer's resolved exact versions and drops peer suffixes and links", () => {
    const text = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  bricks/a:",
      "    dependencies:",
      "      '@tangebricks/sdk':",
      "        specifier: workspace:*",
      "        version: link:../../packages/sdk",
      "      better-auth:",
      "        specifier: 1.7.27",
      "        version: 1.7.27(react@19.3.1)",
      "    devDependencies:",
      "      vitest:",
      "        specifier: 5.1.1",
      "        version: 5.1.1",
      "",
      "packages:",
      "",
      "  hono@4.13.20:",
      "    resolution: {integrity: sha512-x}",
    ].join("\n");
    const lock = parseLockImporters(text);
    expect([...lock.keys()]).toEqual(["bricks/a"]);
    expect(Object.fromEntries(lock.get("bricks/a")!)).toEqual({ "better-auth": "1.7.27", vitest: "5.1.1" });
  });
});

// Story 4.3: the default eject depends on the published packages; --vendor keeps the copies.
describe("registry mode (the default)", () => {
  const result = (() => {
    const r = planEject({ blueprint: reference, catalog, repoRoot, date: DATE });
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return r;
  })();
  const files = result.files;
  const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const vendorPlan = okPlan();
  const vendorPkg = JSON.parse(vendorPlan.files["package.json"]!) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const versionOf = (name: string) => {
    const short = name.slice("@tangebricks/".length);
    const dir = ["packages", "bricks"].map((g) => join(repoRoot, g, short)).find((d) => existsSync(join(d, "package.json")))!;
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  };

  test("DEFAULT_REGISTRY: no vendor/; each @tangebricks package the app's code imports and every first-party peer, at its exact repository version, and no other", () => {
    expect(result.mode).toBe("registry");
    expect(result.vendored).toEqual([]);
    expect(Object.keys(files).filter((p) => p.startsWith("vendor/"))).toEqual([]);
    const imported = new Set<string>();
    for (const [path, text] of Object.entries(files))
      if (path.endsWith(".ts")) for (const m of text.matchAll(/from\s+["'](@tangebricks\/[a-z0-9-]+)/g)) imported.add(m[1]!);
    const firstParty = Object.keys(pkg.dependencies).filter((d) => d.startsWith("@tangebricks/"));
    // Story 4.5: bricks name their first-party packages as peers; the app pins each one (one copy, owned by the app).
    const peers = new Set<string>();
    const walk = (name: string, seen = new Set<string>()) => {
      if (seen.has(name)) return;
      seen.add(name);
      const short = name.slice("@tangebricks/".length);
      const dir = ["packages", "bricks"].map((g) => join(repoRoot, g, short)).find((d) => existsSync(join(d, "package.json")))!;
      const m = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      for (const d of Object.keys(m.peerDependencies ?? {}).filter((d) => d.startsWith("@tangebricks/"))) {
        peers.add(d);
        walk(d, seen);
      }
      for (const d of Object.keys(m.dependencies ?? {}).filter((d) => d.startsWith("@tangebricks/"))) walk(d, seen);
    };
    for (const name of imported) walk(name);
    expect(peers.has("@tangebricks/sdk")).toBe(true);
    expect(firstParty.sort()).toEqual([...new Set([...imported, ...peers])].sort());
    expect(result.registry).toEqual(Object.fromEntries(firstParty.map((name) => [name, pkg.dependencies[name]])));
    for (const name of firstParty) expect(pkg.dependencies[name], name).toBe(versionOf(name));
    // Reached only through other packages: npm installs it as their dependency; the app does not name it.
    expect(firstParty).not.toContain("@tangebricks/assembler");
  });

  test("story 4.5: firstPartyPeers follows declared peers transitively, through dependencies too, and only first-party ones", () => {
    const index = new Map<string, { json: { name: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> } }>([
      ["@tangebricks/admin", { json: { name: "@tangebricks/admin", peerDependencies: { "@tangebricks/workspaces": "^1.2.0", react: "^19" } } }],
      ["@tangebricks/workspaces", { json: { name: "@tangebricks/workspaces", peerDependencies: { "@tangebricks/sdk": "^0.6.0" } } }],
      // a release-version package: a normal dependency on another, a peer on a brick
      [
        "@tangebricks/adapters",
        { json: { name: "@tangebricks/adapters", dependencies: { "@tangebricks/runtime": "0.6.0" }, peerDependencies: { "@tangebricks/wallet": "^2.1.0" } } },
      ],
      ["@tangebricks/runtime", { json: { name: "@tangebricks/runtime", dependencies: { "@tangebricks/sdk": "0.6.0" } } }],
      ["@tangebricks/wallet", { json: { name: "@tangebricks/wallet", peerDependencies: { "@tangebricks/sdk": "^0.6.0", "@tangebricks/ledger": "^1.0.0" } } }],
      ["@tangebricks/sdk", { json: { name: "@tangebricks/sdk" } }],
    ]);
    expect(firstPartyPeers(["@tangebricks/admin"], index)).toEqual(["@tangebricks/sdk", "@tangebricks/workspaces"]);
    // runtime is a normal dependency (npm installs it); the brick's peers are pinned, ledger is unknown here (the caller reports it)
    expect(firstPartyPeers(["@tangebricks/adapters"], index)).toEqual(["@tangebricks/ledger", "@tangebricks/sdk", "@tangebricks/wallet"]);
    expect(firstPartyPeers([], index)).toEqual([]);
  });

  test("story 4.5: a first-party peer that is not on the publish list, or not in the repository, is refused, suggesting --vendor", () => {
    const index = new Map([
      ["@tangebricks/sdk", {}],
      ["@tangebricks/lab", {}],
    ]);
    expect(peerProblems(["@tangebricks/sdk"], index, new Set(["@tangebricks/sdk"]))).toEqual([]);
    const problems = peerProblems(["@tangebricks/ghost", "@tangebricks/lab", "@tangebricks/sdk"], index, new Set(["@tangebricks/sdk"]));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("@tangebricks/ghost is declared as a peer but is not a first-party package");
    expect(problems[1]).toMatch(/@tangebricks\/lab is not published to npm .*declares it as a peer.*--vendor/);
  });

  test("third-party pins, dev dependencies and the app's own files are as --vendor writes them", () => {
    const thirdParty = (deps: Record<string, string>) => Object.fromEntries(Object.entries(deps).filter(([d]) => !d.startsWith("@tangebricks/")));
    expect(thirdParty(pkg.dependencies)).toEqual(thirdParty(vendorPkg.dependencies));
    expect(pkg.devDependencies).toEqual(vendorPkg.devDependencies);
    // AGENTS.md says where the packages are (node_modules/ or vendor/), as the README does (story 4.25).
    for (const path of Object.keys(vendorPlan.files).filter((p) => !p.startsWith("vendor/") && !["package.json", "README.md", "AGENTS.md"].includes(p)))
      expect(files[path], path).toBe(vendorPlan.files[path]);
  });

  test("the README says the packages come from npm, how to upgrade them, and --vendor to own the code", () => {
    const readme = files["README.md"]!;
    expect(readme).toContain("packages come from npm.");
    expect(readme).toContain("--vendor");
    expect(readme).toContain("npx @tangebricks/cli@latest upgrade");
    expect(readme).not.toContain("file:./vendor/");
  });

  test("its self-check passes, and catches a vendor/ file, a range or a file: path for a registry package", () => {
    expect(checkEjectedFiles(files)).toEqual([]);
    expect(checkEjectedFiles({ ...files, "vendor/sdk/package.json": '{"name":"@tangebricks/sdk"}' }).join("\n")).toContain("vendor/");
    const sdk = pkg.dependencies["@tangebricks/sdk"]!;
    const ranged = files["package.json"]!.replace(`"@tangebricks/sdk": "${sdk}"`, `"@tangebricks/sdk": "^${sdk}"`);
    expect(checkEjectedFiles({ ...files, "package.json": ranged }).join("\n")).toContain("not one exact version");
    const fileDep = files["package.json"]!.replace(`"@tangebricks/sdk": "${sdk}"`, '"@tangebricks/sdk": "file:./vendor/sdk"');
    expect(checkEjectedFiles({ ...files, "package.json": fileDep }).join("\n")).toContain("@tangebricks/sdk");
  });

  test("the settings the packages' code reads are still listed, as with --vendor", () => {
    expect(files[".dev.vars.example"]).toBe(vendorPlan.files[".dev.vars.example"]);
  });

  test("UNLISTED_PACKAGE: a package that is not on the publish list is refused by name, suggesting --vendor; nothing is written", () => {
    const base = ["multi-workspace", { id: "core-auth", config: { authProfile: "paid" } }];
    const blueprint = { project: "x", identity: "core-auth", bricks: [...base, "credit-wallet"] };
    const refused = planEject({
      blueprint,
      catalog,
      repoRoot,
      date: DATE,
      published: ["@tangebricks/sdk", "@tangebricks/core-auth", "@tangebricks/multi-workspace"],
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.errors).toHaveLength(1);
      expect(refused.errors[0]).toContain("@tangebricks/credit-wallet is not published");
      expect(refused.errors[0]).toContain("--vendor");
    }
    // An experimental brick, against the repository's own publish list, through the command.
    const tiers = JSON.parse(readFileSync(join(repoRoot, "evidence", "brick-tiers.json"), "utf8")) as { bricks: Array<{ id: string; tier: string }> };
    const experimental =
      tiers.bricks.find((b) => b.tier === "experimental" && b.id === "oauth-server")?.id ?? tiers.bricks.find((b) => b.tier === "experimental")!.id;
    const dir = scratch();
    const file = join(dir, "experimental.blueprint.json");
    writeFileSync(file, JSON.stringify({ ...blueprint, bricks: [...base, experimental] }));
    const out = join(dir, "app");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
    try {
      expect(main(["eject", file, "--out", out, "--date", DATE, "--no-lockfile"])).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(errors.join("\n")).toContain(`@tangebricks/${experimental} is not published`);
    expect(existsSync(out)).toBe(false);
  });

  test("NO_LOCKFILE: --no-lockfile writes the folder with no lockfile and no vendor/", () => {
    const out = join(scratch(), "app");
    expect(main(["eject", "reference-ai-saas", "--out", out, "--date", DATE, "--no-lockfile"])).toBe(0);
    expect(existsSync(join(out, "package-lock.json"))).toBe(false);
    expect(existsSync(join(out, "vendor"))).toBe(false);
    expect(existsSync(join(out, ".npmrc"))).toBe(false);
    expect(readFileSync(join(out, "package.json"), "utf8")).toBe(files["package.json"]);
    expect(checkEjectedFolder(out)).toEqual([]);
  });

  test("VENDOR: --vendor writes vendor/ and points package.json at it, as before", () => {
    const out = join(scratch(), "app");
    expect(main(["eject", "reference-ai-saas", "--out", out, "--date", DATE, "--no-lockfile", "--vendor"])).toBe(0);
    expect(readFileSync(join(out, "package.json"), "utf8")).toBe(vendorPlan.files["package.json"]);
    expect(existsSync(join(out, "vendor", "sdk", "package.json"))).toBe(true);
  });

  // A stand-in registry: each package at the one version the app pins (no dependencies, no tarball needed to lock),
  // except the names in `missing`, which are 404s.
  const fakeRegistry = async (versions: Record<string, string>, missing: (name: string) => boolean) => {
    const serve = [
      "const [versions, missing] = JSON.parse(process.argv[1]);",
      "require('node:http').createServer((q, s) => {",
      " const name = decodeURIComponent(q.url.slice(1)); const v = versions[name];",
      " if (!v || missing.includes(name)) { s.writeHead(404, { 'content-type': 'application/json' }); s.end(JSON.stringify({ error: 'not found' })); return; }",
      " const tarball = 'http://' + q.headers.host + '/' + name + '/-/x-' + v + '.tgz';",
      " s.writeHead(200, { 'content-type': 'application/json' });",
      " s.end(JSON.stringify({ name, 'dist-tags': { latest: v }, versions: { [v]: { name, version: v, dist: { tarball } } } }));",
      "}).listen(0, '127.0.0.1', function () { console.log(this.address().port); });",
    ].join("");
    const names = Object.keys(versions).filter(missing);
    const server = spawn(process.execPath, ["-e", serve, JSON.stringify([versions, names])], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((done) => server.stdout!.once("data", (d: Buffer) => done(d.toString().trim())));
    return { url: `http://127.0.0.1:${port}/`, port, stop: () => server.kill() };
  };
  const pinned = { ...pkg.dependencies, ...pkg.devDependencies };
  const ejectAgainst = (url: string) => {
    const dir = scratch();
    const out = join(dir, "app");
    const errors: string[] = [];
    const warnings: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args.join(" ")));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    // npm gets a throwaway cache inside the test's temp folder, never the developer's own.
    const env = { ...process.env, npm_config_cache: join(dir, "npm-cache") };
    try {
      const code = main(["eject", "reference-ai-saas", "--out", out, "--date", DATE, "--registry", url], env);
      return { code, out, errors: errors.join("\n"), warnings: warnings.join("\n") };
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      log.mockRestore();
    }
  };

  test("NOT_ON_REGISTRY: a registry without the packages fails, says so and suggests --vendor or --no-lockfile; its address is written nowhere", async () => {
    const registry = await fakeRegistry(pinned, (name) => name.startsWith("@tangebricks/"));
    try {
      const { code, out, errors } = ejectAgainst(registry.url);
      expect(code).toBe(1);
      expect(errors).toMatch(/not on the registry \([^)]*\): @tangebricks\//);
      expect(errors).toContain("--vendor");
      expect(errors).toContain("--no-lockfile");
      expect(existsSync(join(out, "package-lock.json"))).toBe(false);
      expect(existsSync(join(out, ".npmrc"))).toBe(false);
      const written = Object.keys(JSON.parse(readFileSync(join(out, EJECT_MARKER), "utf8")).files as Record<string, string>);
      for (const path of written) expect(readFileSync(join(out, path), "utf8"), path).not.toContain(`127.0.0.1:${registry.port}`);
    } finally {
      registry.stop();
    }
  }, 180_000);

  test("a missing third-party package is not blamed on the Tangebricks packages: the lockfile warning, as before, and exit 0", async () => {
    const registry = await fakeRegistry(pinned, (name) => name === "hono");
    try {
      const { code, errors, warnings } = ejectAgainst(registry.url);
      expect(code).toBe(0);
      expect(errors).not.toContain("not on the registry");
      expect(warnings).toContain("no package-lock.json");
    } finally {
      registry.stop();
    }
  }, 180_000);
});

describe("story 4.3: the command line's registry options", () => {
  test("parses --vendor and --registry, and refuses --registry with --vendor or --no-lockfile", () => {
    expect(parseEjectArgs(["p", "--out", "x", "--vendor"])).toMatchObject({ vendor: true });
    expect(parseEjectArgs(["p", "--out", "x", "--registry", "http://127.0.0.1:4873/"])).toMatchObject({ vendor: false, registry: "http://127.0.0.1:4873/" });
    expect(parseEjectArgs(["p", "--out", "x", "--registry"])).toContain("--registry");
    expect(parseEjectArgs(["p", "--out", "x", "--registry", "ftp://x"])).toContain("--registry");
    expect(parseEjectArgs(["p", "--out", "x", "--registry", "http://r/", "--vendor"])).toContain("--registry");
    expect(parseEjectArgs(["p", "--out", "x", "--registry", "http://r/", "--no-lockfile"])).toContain("--registry");
  });

  test("the registry reaches npm through the environment only: the one given, or the one in effect", () => {
    expect(registryEnv("http://127.0.0.1:1/", { PATH: "/bin" }).npm_config_registry).toBe("http://127.0.0.1:1/");
    expect(registryEnv(undefined, { npm_config_registry: "https://mirror.example/" }).npm_config_registry).toBe("https://mirror.example/");
    expect(registryEnv(undefined, { PATH: "/bin" }).npm_config_registry).toBeUndefined();
    expect(registryEnv(undefined, { npm_config_registry: "x", npm_config_user_agent: "pnpm" }).npm_config_user_agent).toBeUndefined();
    expect(registryEnv(undefined, { npm_config_cache: "/tmp/c" }).npm_config_cache).toBe("/tmp/c");
  });

  test("npm's not-on-the-registry lines are recognised; other failures are not", () => {
    const output = [
      "npm error code E404",
      "npm error 404 Not Found - GET http://127.0.0.1:4873/@tangebricks%2fsdk - no such package available",
      "npm error 404  '@tangebricks/sdk@0.0.0' is not in this registry.",
    ].join("\n");
    expect(notOnRegistry(output).length).toBeGreaterThan(0);
    expect(notOnRegistry("npm error code ETARGET\nnpm error notarget No matching version found for @tangebricks/core-auth@2.6.0.")).toHaveLength(2);
    expect(notOnRegistry("npm error code ECONNREFUSED")).toEqual([]);
  });
});
