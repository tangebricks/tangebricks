import { describe, expect, it } from "vitest";
import { LOCAL_OPERATOR, contentSecurityPolicy, headersFile, siteConfig } from "../site-config.ts";

const API = "https://trial-api.example.com";

const OPERATOR = { VITE_TRIAL_OPERATOR_NAME: "Example Ltd", VITE_TRIAL_OPERATOR_CONTACT: "help@example.com", VITE_TRIAL_OPERATOR_COUNTRY: "Exampleland" };
const operator = { name: "Example Ltd", contact: "help@example.com", country: "Exampleland" };

describe("site config", () => {
  it("takes an https backend with who is responsible, or a local one with obvious placeholders", () => {
    expect(siteConfig({ VITE_TRIAL_API: API, ...OPERATOR })).toEqual({ api: API, operator, search: false });
    expect(siteConfig({ VITE_TRIAL_API: "http://127.0.0.1:8787" })).toEqual({ api: "http://127.0.0.1:8787", operator: LOCAL_OPERATOR, search: false });
    expect(() => siteConfig({ VITE_TRIAL_API: "http://127.0.0.1:8787", ...OPERATOR }, true)).toThrow("VITE_TRIAL_API");
  });
  it.each(Object.keys(OPERATOR))("refuses to build for a real address without %s, or with a placeholder or markup in it", (setting) => {
    for (const value of [undefined, "", " ", "x](https://evil.example)", "<b>x</b>", LOCAL_OPERATOR.name, LOCAL_OPERATOR.contact, LOCAL_OPERATOR.country]) {
      // The one placeholder that is a fine name is still refused for what it is.
      expect(() => siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, [setting]: value }), String(value)).toThrow(setting);
    }
  });
  it("takes a company's name with parentheses", () => {
    expect(siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, VITE_TRIAL_OPERATOR_NAME: "Example (Land) Private Limited" }).operator.name).toBe(
      "Example (Land) Private Limited",
    );
  });
  it("names every missing setting at once, and never a value", () => {
    expect(() => siteConfig({ VITE_TRIAL_API: API })).toThrow(/OPERATOR_NAME[\s\S]*OPERATOR_CONTACT[\s\S]*OPERATOR_COUNTRY/);
    expect(() => siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, VITE_TRIAL_OPERATOR_CONTACT: "private words" })).toThrow(/^(?![\s\S]*private words)/);
  });
  it.each(["javascript:alert(1)", "http://example.com", "a@b", "help@example.com, other@example.com", "https://user@example.com"])(
    "refuses the contact %j",
    (contact) => expect(() => siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, VITE_TRIAL_OPERATOR_CONTACT: contact })).toThrow("VITE_TRIAL_OPERATOR_CONTACT"),
  );
  it.each([undefined, "", "trial-api.example.com", `${API}/`, `${API}/v1`, "http://trial-api.example.com", "https://*; script-src *", "javascript:alert(1)"])(
    "refuses to build with the backend %j",
    (api) => expect(() => siteConfig({ VITE_TRIAL_API: api, ...OPERATOR })).toThrow("VITE_TRIAL_API"),
  );
  it("keeps the page out of search engines until told otherwise", () => {
    expect(headersFile({ api: API, search: false })).toContain("\n  X-Robots-Tag: noindex, nofollow\n");
    expect(siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, VITE_TRIAL_SEARCH: "allow" }).search).toBe(true);
    expect(headersFile({ api: API, search: true })).not.toContain("Robots");
    expect(() => siteConfig({ VITE_TRIAL_API: API, ...OPERATOR, VITE_TRIAL_SEARCH: "no" })).toThrow("VITE_TRIAL_SEARCH");
  });
});

it("the policy allows our own files, the backend and the bot check, and nothing inline", () => {
  const policy = contentSecurityPolicy(API);
  const origins = policy.match(/https?:\/\/[^\s;]+/g);
  expect(new Set(origins)).toEqual(new Set([API, "https://challenges.cloudflare.com"]));
  expect(headersFile({ api: API, search: false })).toContain("no-transform");
  expect(policy).toContain("default-src 'none'");
  expect(policy).not.toMatch(/unsafe|\*|data:|blob:/);
  expect(headersFile({ api: API, search: false })).toContain(`Content-Security-Policy: ${policy}; frame-ancestors 'none'`);
});
