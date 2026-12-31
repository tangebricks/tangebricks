// Story 14.48: where a stored key may be used: at the runtime, for a project's own APIs and for apps of the catalog.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectionUse, D1Like } from "@tangebricks/sdk";
import { ensurePxConnectionsTable, fitsAddress, resolveCaseAConnection, savedForApi, upsertSealedConnection, validateAndBuildTargetUrl } from "../src/index.ts";
import { continueFromPageUrl, initPaginationState, updatePaginationOnPage } from "../src/integration/pagination.ts";

const db = (env as unknown as { DB: D1Like }).DB;
const KEY = "saved-address-test-key-2026";
const home: ConnectionUse = { app: "pets", imported: true, baseUrl: "https://api.pets.example/v1/", allowedHosts: ["api.pets.example", "EU.pets.example"] };
const away: ConnectionUse = { ...home, baseUrl: "https://pets.elsewhere.example", allowedHosts: ["pets.elsewhere.example"] };
const saved = savedForApi(home);

let asked: string[] = [];
const oauthFetcher = async (input: string | URL | Request) => {
  asked.push(String(input));
  return Response.json({ access_token: "renewed-token-0001", expires_in: 3600 });
};
const open = (use: ConnectionUse | undefined, savedAddresses = true) =>
  resolveCaseAConnection("pets", {
    db,
    connKey: KEY,
    projectId: "p",
    workspaceId: "default",
    defaultApp: "pets",
    oauthFetcher,
    savedAddresses,
    ...(use ? { use } : {}),
  });
const save = (savedFor: string | null, credentials: Record<string, unknown> = { apiKey: "pets-key-value-0001" }) =>
  upsertSealedConnection(db, { ref: "pets", projectId: "p", app: "pets", savedFor, credentials, expiresAt: (credentials.expiresAt as number) ?? null }, KEY);
const expired = { accessToken: "old-token-000001", refreshToken: "renew-token-0001", expiresAt: 1 };

beforeEach(async () => {
  asked = [];
  await ensurePxConnectionsTable(db);
  await db.prepare("DELETE FROM px_connections").run();
});

describe("the address a key is saved for", () => {
  it("fits the same origin and path or one below it, with no host more", () => {
    const fits = (baseUrl: string, allowedHosts: string[] = ["api.pets.example"]) => fitsAddress(saved, { imported: true, baseUrl, allowedHosts });
    expect(fits("https://api.pets.example/v1", ["eu.pets.example", "api.pets.example"])).toBe(true);
    expect(fits("https://api.pets.example/v1/dogs")).toBe(true);
    for (const other of [
      "https://api.pets.example/v10",
      "https://api.pets.example",
      "http://api.pets.example/v1",
      "https://api.pets.example:8443/v1",
      "https://eu.pets.example/v1",
    ])
      expect(fits(other), other).toBe(false);
    expect(fits("https://api.pets.example/v1", ["api.pets.example", "pets.elsewhere.example"])).toBe(false);
    for (const unreadable of [null, undefined, "", "none", "{", '{"baseUrl":"x","hosts":[]}', "[]", "1"])
      expect(fitsAddress(unreadable, home), String(unreadable)).toBe(false);
  });

  it("an app of the catalog may move; a project's own API never gets its key, nor the catalog the key of a project's API", async () => {
    await save("catalog");
    await expect(open({ ...away, imported: false })).resolves.toMatchObject({ apiKey: "pets-key-value-0001" });
    await expect(open(home)).rejects.toThrow(/CONNECTION_ADDRESS_CHANGED.*built-in app/);
    await save(saved);
    await expect(open({ ...away, imported: false })).rejects.toThrow("CONNECTION_ADDRESS_CHANGED");
    await expect(open({ ...home, imported: false })).resolves.toMatchObject({ apiKey: "pets-key-value-0001" });
  });

  it("a key without an address is used only where the host keeps none", async () => {
    await save(null);
    await expect(open(home)).rejects.toThrow("CONNECTION_ADDRESS_CHANGED");
    // A brick's own code, which says no address.
    await expect(open(undefined)).resolves.toMatchObject({ apiKey: "pets-key-value-0001" });
    await expect(open(home, false)).resolves.toMatchObject({ apiKey: "pets-key-value-0001" });
    await save(saved);
    await expect(open(away, false)).rejects.toThrow("CONNECTION_ADDRESS_CHANGED");
  });

  it("a sign-in is not renewed for another address, and keeps its address when it is renewed", async () => {
    await save(saved, { ...expired, tokenUrl: "https://login.pets.example/token" });
    await expect(open(away)).rejects.toThrow("CONNECTION_ADDRESS_CHANGED");
    expect(asked).toEqual([]);
    await expect(open(home)).resolves.toMatchObject({ accessToken: "renewed-token-0001" });
    expect(asked).toEqual(["https://login.pets.example/token"]);
    expect(await db.prepare("SELECT saved_for FROM px_connections WHERE ref = 'pets'").first()).toEqual({ saved_for: saved });
  });

  it("a sign-in for a project's own API is renewed only at an address saved with it", async () => {
    await save(saved, expired);
    await expect(open(home)).rejects.toThrow(/CONNECTION_EXPIRED.*without the address to renew it at/);
    expect(asked).toEqual([]);
  });

  it("a page address a step gives stays below the base address of a project's own API", () => {
    const manifest = { auth: { type: "apiKey" }, baseUrl: home.baseUrl, allowedHosts: ["api.pets.example"] } as never;
    const go = (url: string, imported: boolean) =>
      continueFromPageUrl(
        manifest,
        { pagination: { style: "link" } } as never,
        { targetUrl: new URL("https://api.pets.example/v1/pets") } as never,
        url,
        imported,
      );
    expect(() => go("https://api.pets.example/v1/pets?page=2", true)).not.toThrow();
    for (const url of ["https://api.pets.example/v2/pets", "https://api.pets.example/v1/../v2"])
      expect(() => go(url, true)).toThrow("INTEGRATION_HOST_FORBIDDEN");
    expect(() => go("https://api.pets.example/v2/pets", false)).not.toThrow();
  });

  it("no spelling of a path leaves the base address", () => {
    const manifest = { app: "pets", baseUrl: home.baseUrl, allowedHosts: ["api.pets.example"] } as never;
    for (const path of ["/.%2e/v2/pets", "/%2e./v2/pets", "/%2E%2E/v2/pets", "/.\t./v2/pets", "/a/../../v2", "/..%2fv2/pets", "/%2e%2E%5Cv2"])
      expect(() => validateAndBuildTargetUrl(manifest, path), path).toThrow("INTEGRATION_HOST_FORBIDDEN");
    expect(validateAndBuildTargetUrl(manifest, "/pets/./1").pathname).toBe("/v1/pets/1");
  });

  it("a next page read from a field of the answer stays below it too", () => {
    const manifest = { auth: { type: "apiKey" }, baseUrl: home.baseUrl, allowedHosts: ["api.pets.example"] } as never;
    const operation = { pagination: { style: "bodyNextUrl", nextUrlPath: "next" }, response: {} } as never;
    const next = (url: string, imported: boolean) => {
      const state = initPaginationState(operation, new URL("https://api.pets.example/v1/pets"));
      return updatePaginationOnPage(state, manifest, operation, 200, { next: url }, new Headers(), imported);
    };
    expect(next("https://api.pets.example/v1/pets?page=2", true)).toBe(true);
    expect(() => next("https://api.pets.example/v2/pets", true)).toThrow("INTEGRATION_HOST_FORBIDDEN");
    expect(next("https://api.pets.example/v2/pets", false)).toBe(true);
  });
});
