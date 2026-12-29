import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, headersFile, siteConfig } from "../site-config.ts";

const API = "https://trial-api.example.com";

describe("site config", () => {
  it("takes an https backend, or a local one, and optional terms", () => {
    expect(siteConfig({ VITE_TRIAL_API: API })).toEqual({ api: API, termsUrl: "" });
    expect(siteConfig({ VITE_TRIAL_API: "http://127.0.0.1:8787", VITE_TRIAL_TERMS_URL: "https://example.com/terms" })).toEqual({
      api: "http://127.0.0.1:8787",
      termsUrl: "https://example.com/terms",
    });
  });
  it.each([undefined, "", "trial-api.example.com", `${API}/`, `${API}/v1`, "http://trial-api.example.com", "https://*; script-src *", "javascript:alert(1)"])(
    "refuses to build with the backend %j",
    (api) => expect(() => siteConfig({ VITE_TRIAL_API: api })).toThrow("VITE_TRIAL_API"),
  );
  it("refuses terms that are not an https address", () => {
    expect(() => siteConfig({ VITE_TRIAL_API: API, VITE_TRIAL_TERMS_URL: "javascript:alert(1)" })).toThrow("VITE_TRIAL_TERMS_URL");
  });
});

it("the policy allows our own files, the backend and the bot check, and nothing inline", () => {
  const policy = contentSecurityPolicy(API);
  const origins = policy.match(/https?:\/\/[^\s;]+/g);
  expect(new Set(origins)).toEqual(new Set([API, "https://challenges.cloudflare.com"]));
  expect(policy).toContain("default-src 'none'");
  expect(policy).not.toMatch(/unsafe|\*|data:|blob:/);
  expect(headersFile(API)).toContain(`Content-Security-Policy: ${policy}; frame-ancestors 'none'`);
});
