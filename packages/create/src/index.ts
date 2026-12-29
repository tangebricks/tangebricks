// `npm create @tangebricks <dir>` (story 4.4): writes a new app from a template into <dir>, names its Worker after the
// folder, generates its local secrets (.dev.vars), runs `npm install` and prints the next steps.
//
// The templates are baked at build time (scripts/build-templates.ts): each is the output of `tangebricks eject` (registry
// mode) for one preset, with `npm run dev` and `npm run deploy` wired in. They live in dist/templates/, listed in
// dist/templates/presets.json. This module depends on nothing but Node.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The preset used when none is chosen: the AI-credits SaaS. */
export const DEFAULT_PRESET = "reference-ai-saas";
/** The placeholder the templates carry where the app's name goes (the NAMED_FILES). */
export const APP_NAME_PLACEHOLDER = "__TANGEBRICKS_APP_NAME__";
/** The files the app's name is written into. */
export const NAMED_FILES = ["package.json", "wrangler.jsonc", "README.md", "project.json", "openapi.json"] as const;
/** The name a folder whose name has nothing usable in it gives the app. */
const FALLBACK_NAME = "tangebricks-app";

export const USAGE = [
  "usage: npm create @tangebricks@latest <dir> -- [--preset <name>] [--yes] [--no-install]",
  "",
  "  npm create passes on only what comes after --, so every option goes there.",
  "",
  "  <dir>             the folder to create (it must not exist, or be empty); the Worker is named after it",
  "  --preset <name>   the app to start from (default reference-ai-saas)",
  "  --yes, -y         ask nothing: use the defaults",
  "  --no-install      write the files only; run `npm install` yourself",
  "  --help, -h        this help",
].join("\n");

/** One offered template, as dist/templates/presets.json lists it. */
export interface PresetInfo {
  name: string;
  description: string;
  /** App path (forward slashes) -> stored path under the templates folder. */
  files: Record<string, string>;
  /** The secrets the app generates for itself: `.dev.vars` gets a random value for each. */
  generatedSecrets: string[];
  /** Other secrets the app needs; the next steps list them. */
  requiredSecrets: string[];
  /** The @tangebricks/* packages the app depends on, name -> exact version (the published ones). */
  packages: Record<string, string>;
}

export interface TemplateIndex {
  presets: PresetInfo[];
}

/** The templates folder: dist/templates beside the built module, or (running from src/ in the repository) ../dist/templates. */
export function defaultTemplatesDir(): string {
  const beside = fileURLToPath(new URL("./templates/", import.meta.url));
  if (existsSync(join(beside, "presets.json"))) return beside;
  return fileURLToPath(new URL("../dist/templates/", import.meta.url));
}

/** The offered templates. */
export function readTemplates(templatesDir: string = defaultTemplatesDir()): TemplateIndex {
  const file = join(templatesDir, "presets.json");
  if (!existsSync(file)) throw new Error(`no templates at ${templatesDir} (build the package first: pnpm --filter @tangebricks/create build)`);
  return JSON.parse(readFileSync(file, "utf8")) as TemplateIndex;
}

export interface CreateArgs {
  dir?: string;
  preset?: string;
  yes: boolean;
  install: boolean;
  help: boolean;
}

/** Parses the command's arguments; a string is the problem. */
export function parseArgs(argv: readonly string[]): CreateArgs | string {
  const out: CreateArgs = { yes: false, install: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--yes" || arg === "-y") out.yes = true;
    else if (arg === "--no-install") out.install = false;
    else if (arg === "--preset" || arg.startsWith("--preset=")) {
      const value = arg === "--preset" ? argv[++i] : arg.slice("--preset=".length);
      if (!value || value.startsWith("-")) return "--preset needs a name";
      out.preset = value;
    } else if (arg.startsWith("-")) return `unknown option ${arg}`;
    else if (out.dir === undefined) out.dir = arg;
    else return `unexpected argument ${arg}`;
  }
  return out;
}

/**
 * A valid Worker (and D1 database) name from a folder name: lowercase letters, digits and dashes, starting and ending
 * with a letter or digit, at most 55 characters: story 4.30's staging Worker adds `-staging`, and a Worker name has at
 * most 63.
 */
export function appName(folder: string): string {
  const name = folder
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55)
    .replace(/-+$/, "");
  return name || FALLBACK_NAME;
}

/**
 * Story 4.19: core-auth's rate-limit buckets, raised for `npm run dev` only (`PX_RATE_LIMITS` in .dev.vars), so signing
 * in a few times while testing is not refused. A test keeps this list equal to core-auth's manifest.
 */
export const LOCAL_RATE_LIMIT_BUCKETS = [
  "auth-login-ip",
  "auth-login-account",
  "auth-signup-ip",
  "auth-signup-account",
  "auth-reset-ip",
  "auth-reset-account",
  "auth-magic-link-ip",
  "auth-magic-link-account",
  "auth-reset-complete-ip",
  "auth-reset-link-ip",
  "auth-magic-link-verify-ip",
  "auth-magic-link-confirm-ip",
  "auth-otp-send-ip",
  "auth-otp-send-account",
  "auth-otp-sign-in-ip",
  "auth-otp-sign-in-account",
  "auth-otp-sign-in-account-day",
  "auth-otp-check-ip",
  "auth-passkey-options-ip",
  "auth-passkey-options-global",
  "auth-passkey-sign-in-ip",
  "auth-passkey-register-options-ip",
  "auth-passkey-register-ip",
  "auth-email-change-ip",
  "auth-email-change-user",
  "auth-email-change-address",
  "auth-email-change-confirm-ip",
  "auth-email-change-confirm-user",
  "auth-two-factor-verify-ip",
  "auth-two-factor-settings-ip",
  "auth-two-factor-settings-user",
] as const;
/** The local limit for each of them: 1000 a minute. */
export const LOCAL_RATE_LIMIT = { limit: 1000, windowSeconds: 60 } as const;

/** The local-only settings .dev.vars gets (never wrangler.jsonc or .dev.vars.example, so a deploy never has them). */
function localOnlyVars(randomHex: (bytes: number) => string): string[] {
  const limits = Object.fromEntries(LOCAL_RATE_LIMIT_BUCKETS.map((bucket) => [bucket, LOCAL_RATE_LIMIT]));
  return [
    "",
    "# Local only (story 4.19). Opens GET /api/message-outbox to the x-poc-key header, where emailed codes are stored.",
    `POC_ACCESS_KEY=${randomHex(32)}`,
    "# Prints each emailed sign-in code to this terminal. Local only: never set it on a deployed Worker.",
    "PX_DEV_PRINT_SIGNIN_CODES=true",
    "# Generous sign-in rate limits for local testing (the deployed app keeps the brick's own limits).",
    `PX_RATE_LIMITS='${JSON.stringify(limits)}'`,
  ];
}

/** The local .dev.vars: a new random value for each generated secret, the local-only settings, the required ones to fill in. */
export function devVars(preset: Pick<PresetInfo, "generatedSecrets" | "requiredSecrets">, randomHex: (bytes: number) => string): string {
  const lines = [
    "# Local secrets for `npm run dev` (wrangler dev). Never commit this file (.gitignore lists it).",
    "# Generated by npm create @tangebricks; `npm run deploy` gives the deployed Worker values of its own.",
    "# Every setting the app reads is listed in .dev.vars.example.",
    ...preset.generatedSecrets.map((name) => `${name}=${randomHex(32)}`),
    ...localOnlyVars(randomHex),
  ];
  if (preset.requiredSecrets.length > 0) lines.push("", "# Required, fill in:", ...preset.requiredSecrets.map((name) => `${name}=`));
  return `${lines.join("\n")}\n`;
}

/** The steps printed once the app is written. */
export function nextSteps(input: { folder: string; cwd: string; installed: boolean; requiredSecrets: string[]; payments: boolean }): string {
  const rel = relative(input.cwd, input.folder) || ".";
  const cd = /\s/.test(rel) ? `"${rel}"` : rel;
  return [
    "Next steps:",
    "",
    `  cd ${cd}`,
    ...(input.installed ? [] : ["  npm install          # first: install the app's packages"]),
    "  npm run dev          # local: applies the migrations to a local D1, then wrangler dev --local (http://localhost:8787)",
    "                       # sign-in codes are printed in its terminal (Sign-in code for <email>: <code>)",
    "",
    "  npx wrangler login   # once: npm run deploy deploys to the account wrangler is logged in to",
    "  npm run deploy       # deploys staging (<app>-staging, its own D1 database): migrations, generated secrets, deploy",
    "  npm run deploy -- --env production   # production, once staging looks right",
    ...(input.requiredSecrets.length > 0
      ? [
          "",
          "  Before the app works deployed, set (staging and production each need their own):",
          ...input.requiredSecrets.flatMap((n) => [`    npx wrangler secret put ${n} --env staging`, `    npx wrangler secret put ${n} --env production`]),
        ]
      : []),
    "",
    "  README.md explains the rest.",
    // Only for an app with payment settings (PX_PAYMENT_* in .dev.vars.example).
    ...(input.payments ? ["  Payments are in beta: the payment settings in .dev.vars.example stay empty until you configure a provider."] : []),
  ].join("\n");
}

export interface InstallRun {
  status: number | null;
  error?: Error;
}

/** `npm install` in the folder, its output shown. */
export function npmInstall(folder: string, env: NodeJS.ProcessEnv = process.env): InstallRun {
  const args = ["install", "--no-audit", "--no-fund"];
  // On Windows npm is a .cmd file, which only a shell runs; the arguments are fixed words.
  const result =
    process.platform === "win32"
      ? spawnSync(`npm ${args.join(" ")}`, { cwd: folder, env, stdio: "inherit", shell: true })
      : spawnSync("npm", args, { cwd: folder, env, stdio: "inherit" });
  return { status: result.status, ...(result.error ? { error: result.error } : {}) };
}

export interface CreateOptions {
  /** The folder to create, relative to `cwd`. */
  dir: string;
  preset?: string;
  /** Run `npm install` (default true). */
  install?: boolean;
  cwd?: string;
  templatesDir?: string;
  /** Runs the install (tests pass a stand-in). */
  runInstall?: (folder: string) => InstallRun;
  randomHex?: (bytes: number) => string;
  log?: (line: string) => void;
}

export type CreateResult =
  | {
      ok: true;
      folder: string;
      name: string;
      /** Whether the name differs from the folder's own (it was made a valid Worker name). */
      renamed: boolean;
      preset: string;
      installed: boolean;
      files: number;
      steps: string;
    }
  | { ok: false; error: string; folder?: string };

/** Writes the app; nothing is written when the preset is unknown or the folder is in use. */
export function createApp(options: CreateOptions): CreateResult {
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? ((line: string) => console.log(line));
  const randomHex = options.randomHex ?? ((bytes: number) => randomBytes(bytes).toString("hex"));
  const templatesDir = options.templatesDir ?? defaultTemplatesDir();
  let index: TemplateIndex;
  try {
    index = readTemplates(templatesDir);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const presetName = options.preset ?? DEFAULT_PRESET;
  const preset = index.presets.find((p) => p.name === presetName);
  if (!preset) return { ok: false, error: `unknown preset "${presetName}"; the presets are: ${index.presets.map((p) => p.name).join(", ")}` };

  const folder = resolve(cwd, options.dir);
  if (existsSync(folder)) {
    if (!statSync(folder).isDirectory()) return { ok: false, error: `${folder} is a file, not a folder`, folder };
    if (readdirSync(folder).length > 0) return { ok: false, error: `${folder} is not empty; choose a new folder (nothing was written)`, folder };
  }
  const name = appName(basename(folder));
  const files: Record<string, string> = {};
  for (const [path, stored] of Object.entries(preset.files)) {
    const text = readFileSync(join(templatesDir, stored), "utf8");
    files[path] = (NAMED_FILES as readonly string[]).includes(path) ? text.split(APP_NAME_PLACEHOLDER).join(name) : text;
  }
  files[".dev.vars"] = devVars(preset, randomHex);
  for (const [path, text] of Object.entries(files)) {
    const target = join(folder, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const renamed = name !== basename(folder);
  log(`Created ${name}${renamed ? ` (the Worker name made from "${basename(folder)}")` : ""} in ${folder} from the ${preset.name} preset.`);

  let installed = false;
  if (options.install !== false) {
    log("Installing packages with npm install...");
    const run = (options.runInstall ?? npmInstall)(folder);
    if (run.error || run.status !== 0) {
      const why = run.error ? `could not run (${run.error.message})` : `exited ${run.status}`;
      return { ok: false, folder, error: `npm install ${why}. The app is written; run \`npm install\` in ${folder}, then npm run dev.` };
    }
    installed = true;
  }
  return {
    ok: true,
    folder,
    name,
    renamed,
    preset: preset.name,
    installed,
    files: Object.keys(files).length,
    steps: nextSteps({ folder, cwd, installed, requiredSecrets: preset.requiredSecrets, payments: /^PX_PAYMENT_/m.test(files[".dev.vars.example"] ?? "") }),
  };
}
