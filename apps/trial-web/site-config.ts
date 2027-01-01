// What the page is built with, checked at build time, and the security headers that follow from it.
import type { Operator } from "./src/legal.ts";

export interface SiteConfig {
  /** The trial backend's origin, e.g. https://trial-api.example.com */
  api: string;
  /** Who is responsible for the page: named in the terms, the privacy notice and the foot of every screen. */
  operator: Operator;
  /** Whether search engines may list the page. */
  search: boolean;
}

/** For a build against a backend on this machine. A page for a real address is never built with these. */
export const LOCAL_OPERATOR: Operator = { name: "EXAMPLE OPERATOR (local build)", contact: "operator@example.invalid", country: "EXAMPLE COUNTRY" };

const OPERATOR = {
  name: ["VITE_TRIAL_OPERATOR_NAME", "the name of the person or company responsible for the page, without < > [ ]", /^[^<>[\]\p{Cc}]{2,100}$/u],
  contact: [
    "VITE_TRIAL_OPERATOR_CONTACT",
    "an email address or an https address where people reach you",
    /^(?:[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https:\/\/[\w.-]+(?:\/[\w./~-]*)?)$/,
  ],
  country: ["VITE_TRIAL_OPERATOR_COUNTRY", "the country you are in, without < > [ ]", /^[^<>[\]\p{Cc}]{2,60}$/u],
} as const;

function operatorOf(env: Record<string, string | undefined>, local: boolean): Operator {
  const problems: string[] = [];
  const read = (key: keyof Operator): string => {
    const [setting, what, shape] = OPERATOR[key];
    const value = (env[setting] ?? "").trim();
    if (!value && local) return LOCAL_OPERATOR[key];
    if (!shape.test(value) || (!local && /\bEXAMPLE (?:OPERATOR|COUNTRY)\b|\.invalid$/.test(value))) problems.push(`${setting}: ${what}`);
    return value;
  };
  const operator = { name: read("name"), contact: read("contact"), country: read("country") };
  // The values themselves are not repeated: a build's output may be public.
  if (problems.length > 0) throw new Error(`The page must say who is responsible for it. Missing or not usable:\n- ${problems.join("\n- ")}`);
  return operator;
}

/** `live`: the build is for the internet, so an address on this machine is refused. */
export function siteConfig(env: Record<string, string | undefined>, live = false): SiteConfig {
  const api = env.VITE_TRIAL_API ?? "";
  const url = URL.canParse(api) ? new URL(api) : null;
  const local = !live && url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  // The origin alone: a path, a wildcard or a quote would end up in the Content-Security-Policy.
  if (!url || url.origin !== api || !(url.protocol === "https:" || local))
    throw new Error("Set VITE_TRIAL_API to the trial backend's address, with no path and no slash at the end, such as https://trial-api.example.com");
  const search = env.VITE_TRIAL_SEARCH ?? "";
  if (!["", "allow"].includes(search)) throw new Error('VITE_TRIAL_SEARCH must be "allow", or not set to keep the page out of search engines');
  return { api, operator: operatorOf(env, local === true), search: search === "allow" };
}

const TURNSTILE = "https://challenges.cloudflare.com";

/** Only our own files, the trial backend and Cloudflare's bot check. */
export const contentSecurityPolicy = (api: string): string =>
  [
    "default-src 'none'",
    `script-src 'self' ${TURNSTILE}`,
    `frame-src ${TURNSTILE}`,
    `connect-src ${api}`,
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

/**
 * The `_headers` file, which Cloudflare's static hosting reads. `no-transform` keeps Cloudflare from rewriting the pages: it would
 * hide the contact address behind a script, which the policy blocks. The page also carries the policy itself, for any other host.
 */
export const headersFile = ({ api, search }: Pick<SiteConfig, "api" | "search">): string => `/*
  Content-Security-Policy: ${contentSecurityPolicy(api)}; frame-ancestors 'none'
  Cache-Control: public, max-age=0, must-revalidate, no-transform
  Referrer-Policy: strict-origin
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
${search ? "" : "  X-Robots-Tag: noindex, nofollow\n"}`;
