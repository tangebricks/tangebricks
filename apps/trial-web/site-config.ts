// What the page is built with, checked at build time, and the security headers that follow from it.

export interface SiteConfig {
  /** The trial backend's origin, e.g. https://trial-api.example.com */
  api: string;
  /** Our own terms for trials. Empty until they exist: the page then shows no such link. */
  termsUrl: string;
}

export function siteConfig(env: Record<string, string | undefined>): SiteConfig {
  const api = env.VITE_TRIAL_API ?? "";
  const url = URL.canParse(api) ? new URL(api) : null;
  const local = url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  // The origin alone: a path, a wildcard or a quote would end up in the Content-Security-Policy.
  if (!url || url.origin !== api || !(url.protocol === "https:" || local))
    throw new Error("Set VITE_TRIAL_API to the trial backend's address, with no path and no slash at the end, such as https://trial-api.example.com");
  const termsUrl = env.VITE_TRIAL_TERMS_URL ?? "";
  if (termsUrl && !(URL.canParse(termsUrl) && new URL(termsUrl).protocol === "https:")) throw new Error("VITE_TRIAL_TERMS_URL must be an https address");
  return { api, termsUrl };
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

/** The `_headers` file, which Cloudflare's static hosting reads. The page also carries the policy itself, for any other host. */
export const headersFile = (api: string): string => `/*
  Content-Security-Policy: ${contentSecurityPolicy(api)}; frame-ancestors 'none'
  Referrer-Policy: strict-origin
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`;
