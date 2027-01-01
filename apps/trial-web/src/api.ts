// The trial backend's HTTP interface, as apps/trial-api/README.md documents it.
import type { SiteConfig } from "../site-config.ts";
import type { StepId } from "./copy.ts";
import { TERMS_VERSION } from "./legal.ts";

declare const __SITE__: SiteConfig;
export const SITE = __SITE__;

export interface Config {
  enabled: boolean;
  templates: string[];
  cloudflareTerms: { termsOfService: string; privacyPolicy: string };
  turnstile: { siteKey: string; action: string };
}
export interface Step {
  id: StepId;
  status: "waiting" | "running" | "done" | "failed";
  startedAt?: string;
  finishedAt?: string;
}
export interface Trial {
  state: "working" | "ready" | "failed" | "expired" | "claimed";
  steps: Step[];
  secondsLeft?: number;
  app?: { url: string; aiAvailable: boolean };
  claim?: { url: string };
  error?: { code: string };
}
export interface Code {
  email: string;
  code: string;
  sentAt: string | null;
}

/** `unreachable` when there was no answer, or not one the backend gives. */
export type Answer<T> = { ok: true; data: T } | { ok: false; code: string };

async function call<T>(method: "GET" | "POST", path: string, key?: string, body?: unknown): Promise<Answer<T>> {
  try {
    const response = await fetch(SITE.api + path, {
      method,
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await response.json()) as T & { error?: { code?: unknown } };
    if (response.ok) return { ok: true, data };
    return { ok: false, code: typeof data.error?.code === "string" ? data.error.code : "unreachable" };
  } catch {
    return { ok: false, code: "unreachable" };
  }
}

export const getConfig = () => call<Config>("GET", "/v1/config");
export const startTrial = (key: string, template: string, turnstileToken: string) =>
  call<Trial>("POST", "/v1/trial", key, { template, turnstileToken, acceptCloudflareTerms: true, acceptTrialTerms: TERMS_VERSION });
export const getTrial = (key: string) => call<Trial>("GET", "/v1/trial", key);
export const getCodes = (key: string) => call<{ codes: Code[] }>("GET", "/v1/trial/codes", key);
export const forgetTrial = (key: string) => call<Trial>("POST", "/v1/trial/forget", key);

/** An address the page may link to: https only. */
export const httpsUrl = (url: string | undefined): string | null => (url && URL.canParse(url) && new URL(url).protocol === "https:" ? url : null);
