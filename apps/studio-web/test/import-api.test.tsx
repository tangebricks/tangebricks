import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { computeSemanticDiff } from "@tangebricks/blueprint";
import type { BlueprintState, ProjectIntegration } from "@tangebricks/blueprint";
import { IntegrationsDiffSection } from "../src/components/IntegrationsDiffSection.tsx";
import { BricksPage } from "../src/pages/bricks/index.tsx";
import { ImportApiSheet } from "../src/pages/bricks/import-sheet.tsx";
import { useStudioStore } from "../src/store.ts";
import { getCatalogNodeDefinition, getEffectiveNodePorts, getPaletteCatalogItems } from "../src/types.ts";
import type { IntegrationImportPreview } from "../src/api.ts";

// The Bricks page sits in InspectorLayout (story 10.4), whose panels measure themselves; jsdom has no ResizeObserver.
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// Set directly, not stubbed: the suite's afterEach unstubs every global.
globalThis.ResizeObserver ??= NoopResizeObserver as unknown as typeof ResizeObserver;

// Story 6.13: import your own API in Studio: the project's imported APIs in the palette and the bricks view, and the
// reviewer's diff section. Story 10.6: the import sheet (source, operations, review), its gates, and every refusal as a
// sentence and a fix with the code only under Details.

const RECORD: ProjectIntegration = {
  manifest: {
    manifestVersion: 2,
    kind: "integration",
    app: "petstore",
    version: "1.0.0",
    ui: { displayName: "Petstore", category: "developer", summary: "Imported", maturity: "experimental", maturityReason: "Imported by a builder" },
    auth: { type: "apiKey", in: "header", headerName: "X-API-Key" },
    baseUrl: "https://api.petstore.example/v1",
    allowedHosts: ["api.petstore.example"],
    operations: [
      {
        operationId: "listPets",
        label: "List pets",
        summary: "List pets",
        method: "GET",
        path: "/pets",
        params: [{ name: "limit", in: "query", dataType: "number" }],
        response: {},
        sideEffects: "read",
      },
    ],
    fidelity: {
      specHash: `sha256:${"a".repeat(64)}`,
      importerVersion: "2.0.0",
      level: "partial",
      unsupported: [{ op: "listPets", code: "PAGINATION_UNMODELLED", pointer: "#/paths/~1pets/get", blocking: false }],
    },
  },
  specHash: `sha256:${"a".repeat(64)}`,
  source: { kind: "url", url: "https://specs.example/petstore.json" },
  acknowledged: [{ op: "listPets", code: "PAGINATION_UNMODELLED", pointer: "#/paths/~1pets/get", status: "approximated" }],
};

const BASE: BlueprintState = { project: "imp-app", identity: "stub", bricks: [], entities: [], workflows: [], secretRefs: [], metadata: {} };
const WITH_IMPORT: BlueprintState = { ...BASE, integrations: { petstore: RECORD } };

const PREVIEW: IntegrationImportPreview = {
  app: "petstore",
  format: "openapi3",
  specHash: `sha256:${"b".repeat(64)}`,
  source: { kind: "url", url: "https://specs.example/petstore.json" },
  baseUrl: "https://api.petstore.example/v1",
  allowedHosts: ["api.petstore.example"],
  authType: "apiKey",
  operations: [
    { operationId: "listPets", method: "GET", path: "/pets", label: "List pets", selected: true, blocking: false, losses: 1 },
    { operationId: "getStatus", method: "GET", path: "/status", label: "Status", selected: true, blocking: true, losses: 1 },
  ],
  selection: ["listPets", "getStatus"],
  cap: { max: 30, total: 2, capped: false, reason: null },
  report: {
    app: "petstore",
    format: "openapi3",
    specHash: `sha256:${"b".repeat(64)}`,
    importerVersion: "2.0.0",
    summary: { mapped: 5, normalized: 0, curated: 1, approximated: 1, unsupported: 1 },
    excludedByCuration: 0,
    entries: [
      {
        op: "getStatus",
        element: "server",
        pointer: "#/paths/~1status/get/servers/0",
        status: "unsupported",
        code: "OPERATION_SERVER_OVERRIDE",
        blocking: true,
      },
      { op: "listPets", element: "pagination", pointer: "#/paths/~1pets/get", status: "approximated", code: "PAGINATION_UNMODELLED", blocking: false },
    ],
  },
  blockingOperations: ["getStatus"],
  acknowledgements: [{ op: "listPets", code: "PAGINATION_UNMODELLED", pointer: "#/paths/~1pets/get", status: "approximated" }],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function withQuery(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderSheet(onClose: (imported: string | null) => void = () => {}) {
  return render(withQuery(<ImportApiSheet project="imp-app" onClose={onClose} />));
}

/** Ticks or unticks a ui Checkbox inside the element with this test id. */
const tick = (testId: string) => fireEvent.click(within(screen.getByTestId(testId)).getByRole("checkbox"));
const sheetStep = () => screen.getByTestId("import-api-sheet").getAttribute("data-step");
const button = (testId: string) => screen.getByTestId(testId) as HTMLButtonElement;
const disabled = (testId: string) => button(testId).getAttribute("aria-disabled") === "true" || button(testId).disabled;

/** Fills step 1 with a spec URL and an app id. */
function fillSource(url = "https://specs.example/petstore.json", app = "petstore") {
  fireEvent.change(screen.getByTestId("import-api-url"), { target: { value: url } });
  fireEvent.change(screen.getByTestId("import-api-app"), { target: { value: app } });
}

/** A code-shaped word shown outside the open Details (the shape test/bare-code.test.ts judges). */
function visibleCodes(root: HTMLElement): string[] {
  const clone = root.cloneNode(true) as HTMLElement;
  for (const d of clone.querySelectorAll("details")) d.remove();
  return (clone.textContent ?? "").match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/g) ?? [];
}

describe("story 6.13: import your own API in Studio", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_alice", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme Org", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "imp-app",
      projectState: BASE,
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test("the palette and node definitions include the project's imported operations, and only when it has them", () => {
    expect(getPaletteCatalogItems(undefined, [], WITH_IMPORT.integrations).some((i) => i.type === "int:petstore.listPets")).toBe(true);
    expect(getPaletteCatalogItems(undefined, []).some((i) => i.type === "int:petstore.listPets")).toBe(false);
    const def = getCatalogNodeDefinition("int:petstore.listPets", undefined, WITH_IMPORT.integrations);
    expect(def.label).toBe("List pets");
    expect(def.inputs.map((p) => p.id)).toContain("limit");
    expect(getCatalogNodeDefinition("int:petstore.listPets").label).toBe("int:petstore.listPets");
  });

  test("the diff section shows the imported API: host, auth type, operations, source and acknowledged losses", () => {
    render(<IntegrationsDiffSection integrations={computeSemanticDiff(BASE, WITH_IMPORT).integrations} />);
    expect(screen.getByTestId("integrations-review-banner").textContent).toContain("human approval");
    const card = screen.getByTestId("integration-added-petstore");
    expect(card.textContent).toContain("https://api.petstore.example/v1");
    expect(card.textContent).toContain("apiKey");
    expect(card.textContent).toContain("https://specs.example/petstore.json");
    expect(screen.getByTestId("integration-op-int:petstore.listPets").textContent).toContain("GET /pets");
    expect(screen.getByTestId("integration-acknowledged-petstore").textContent).toContain("PAGINATION_UNMODELLED");
  });

  test("the bricks view lists imported APIs as Imported cards and opens the import sheet; a viewer sees the reason and no Import", () => {
    useStudioStore.setState((s) => ({ projectState: WITH_IMPORT, view: { ...s.view, bricksTab: "imported" } }));
    render(withQuery(<BricksPage />));
    const card = screen.getByTestId("imported-integration-card-petstore");
    expect(card.textContent).toContain("Imported");
    expect(card.textContent).toContain("api.petstore.example");
    expect(card.textContent).toContain("With approximations");
    fireEvent.click(screen.getByTestId("import-api-open"));
    expect(screen.getByTestId("import-api-sheet").getAttribute("data-step")).toBe("1");
    cleanup();
    useStudioStore.setState({ orgs: [{ id: "org_1", slug: "acme", name: "Acme Org", role: "viewer" }] });
    render(withQuery(<BricksPage />));
    expect(screen.queryByTestId("import-api-open")).toBeNull();
    expect(screen.getByTestId("import-api-reason").textContent).toContain("Viewers can't import APIs.");
    // The sheet asks again where it opens: nothing for a viewer.
    cleanup();
    renderSheet();
    expect(screen.queryByTestId("import-api-sheet")).toBeNull();
  });

  test("a replay, a comparison or a suggested change's preview disables Import with the reason", () => {
    useStudioStore.setState({ activeProposalId: "prop_1" });
    render(withQuery(<BricksPage />));
    const open = screen.getByTestId("import-api-open");
    expect(open.getAttribute("aria-disabled")).toBe("true");
    expect(open.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.click(open);
    expect(screen.queryByTestId("import-api-sheet")).toBeNull();
  });

  test("story 10.6: the sheet goes source, operations, review; blocking operations and the acknowledgement gate Import; Import proposes and accepts", async () => {
    const calls: Array<{ url: string; body: unknown; signal: AbortSignal | null | undefined }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body, signal: init?.signal });
      if (url.endsWith("/integrations/import/preview")) {
        const ops = (body as { operations?: string[] }).operations;
        return json({ project: "imp-app", preview: ops ? { ...PREVIEW, selection: ops, blockingOperations: [] } : PREVIEW });
      }
      if (url.endsWith("/integrations/import/proposal")) return json({ project: "imp-app", proposalId: "prop_x", status: "pending", preview: PREVIEW });
      if (url.endsWith("/proposals/prop_x/accept"))
        return json({ revision: 2, state: WITH_IMPORT, semanticHash: "h", readiness: { ready: true, needs: [] }, proposal: {} });
      return json({ error: { code: "NOT_FOUND" } }, 404);
    });
    const closed: Array<string | null> = [];
    renderSheet((imported) => closed.push(imported));
    expect(sheetStep()).toBe("1");
    fillSource();
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(sheetStep()).toBe("2"));
    // The preview is a query: its request carries the abort signal.
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(screen.getByTestId("import-api-blocking-getStatus").textContent).toContain("Can't run faithfully");
    expect(disabled("import-api-review")).toBe(true);
    expect(document.body.textContent).toContain("getStatus can't run faithfully. Untick it to go on.");

    tick("import-api-op-getStatus");
    expect(disabled("import-api-review")).toBe(false);
    fireEvent.click(screen.getByTestId("import-api-review"));
    await waitFor(() => expect(sheetStep()).toBe("3"));
    // The changed selection was previewed again before the review.
    expect(calls.filter((c) => c.url.endsWith("/preview")).at(-1)!.body).toMatchObject({ operations: ["listPets"] });
    expect(screen.getByTestId("import-api-summary-mapped").textContent).toContain("5");
    expect(screen.getByTestId("import-api-acknowledgements").textContent).toContain("List pets: Pagination unmodelled");
    expect(visibleCodes(screen.getByTestId("import-api-sheet"))).toEqual([]);

    expect(disabled("import-api-approve")).toBe(true);
    expect(document.body.textContent).toContain("Tick that you understand the approximations first.");
    tick("import-api-acknowledge");
    expect(disabled("import-api-approve")).toBe(false);
    expect(button("import-api-approve").textContent).toContain("Import 1 operation");

    fireEvent.click(button("import-api-approve"));
    await waitFor(() => expect(closed).toEqual(["petstore"]));
    const proposalCall = calls.find((c) => c.url.endsWith("/integrations/import/proposal"))!;
    // What an import sends is what the dialog sent: the source, the app id, the operations and the previewed spec hash.
    expect(proposalCall.body).toEqual({
      app: "petstore",
      source: { kind: "url", url: "https://specs.example/petstore.json" },
      operations: ["listPets"],
      expectedSpecHash: PREVIEW.specHash,
    });
    expect(calls.some((c) => c.url.endsWith("/proposals/prop_x/accept"))).toBe(true);
    expect(useStudioStore.getState().projectState?.integrations?.petstore).toBeTruthy();
  });

  test("an imported node's ports on the canvas are its manifest's, not the generic ones", () => {
    const node = { id: "n1", type: "int:petstore.listPets", data: {} };
    const ports = getEffectiveNodePorts(node, undefined, [], WITH_IMPORT.integrations);
    const def = getCatalogNodeDefinition("int:petstore.listPets", undefined, WITH_IMPORT.integrations);
    expect(ports.inputs.map((p) => p.id)).toEqual(def.inputs.map((p) => p.id));
    expect(ports.inputs.map((p) => p.id)).toContain("limit");
    expect(ports.outputs.map((p) => p.id)).toEqual(expect.arrayContaining(["out", "status", "body"]));
    expect(getEffectiveNodePorts(node).inputs.map((p) => p.id)).not.toContain("limit");
  });

  test("Import sends the base URL and app id the preview was made from; going back and changing them asks for a new preview", async () => {
    const one = { ...PREVIEW, selection: ["listPets"], blockingOperations: [], operations: [PREVIEW.operations[0]!], acknowledgements: [] };
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      bodies.push(body);
      if (String(input).endsWith("/integrations/import/proposal")) return json({ error: { code: "IMPORT_SPEC_CHANGED", message: "changed" } }, 409);
      return json({ project: "imp-app", preview: one });
    });
    renderSheet();
    fillSource();
    fireEvent.change(screen.getByTestId("import-api-base-url"), { target: { value: "https://api.petstore.example/v2" } });
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(sheetStep()).toBe("2"));
    fireEvent.click(screen.getByTestId("import-api-back"));
    expect(sheetStep()).toBe("1");
    expect((screen.getByTestId("import-api-base-url") as HTMLInputElement).value).toBe("https://api.petstore.example/v2");
    fireEvent.change(screen.getByTestId("import-api-base-url"), { target: { value: "https://api.petstore.example/v3" } });
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(sheetStep()).toBe("2"));
    expect(bodies.at(-1)).toMatchObject({ baseUrl: "https://api.petstore.example/v3" });
    fireEvent.click(screen.getByTestId("import-api-review"));
    await waitFor(() => expect(sheetStep()).toBe("3"));
    expect(screen.getByTestId("import-api-report").textContent).toContain("Every selected operation imports as the spec describes it.");
    fireEvent.click(button("import-api-approve"));
    await waitFor(() => expect(screen.getByTestId("import-api-error").textContent).toContain("The spec changed since the preview."));
    expect(bodies.at(-1)).toMatchObject({ app: "petstore", baseUrl: "https://api.petstore.example/v3", operations: ["listPets"] });
    // A refusal at Import stays on the review.
    expect(sheetStep()).toBe("3");
  });

  test("an API refusal is shown as a sentence, with its code under Details (story 7.10)", async () => {
    vi.stubGlobal("fetch", async () => json({ error: { code: "IMPORT_URL_FORBIDDEN", message: "refused" } }, 400));
    renderSheet();
    fillSource("https://169.254.169.254/", "meta");
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(screen.getByTestId("import-api-error").textContent).toContain("That address isn't a public https address"));
    const error = screen.getByTestId("import-api-error");
    expect(error.textContent).toContain("Use a public URL, or upload the file.");
    expect(visibleCodes(error)).toEqual([]);
    expect(error.querySelector("details")!.textContent).toContain("IMPORT_URL_FORBIDDEN: refused");
    expect(error.querySelector("details")!.hasAttribute("open")).toBe(false);
    expect(sheetStep()).toBe("1");
  });

  test.each([
    [
      "an http URL",
      "http://specs.example/petstore.json",
      "IMPORT_URL_NOT_HTTPS",
      "The spec URL must start with https://.",
      "Use the https address of the spec.",
    ],
    [
      "a URL with credentials",
      "https://user:pw@specs.example/petstore.json",
      "IMPORT_URL_CREDENTIALS",
      "The spec URL carries a username, password, key or token.",
      "Remove them from the URL.",
    ],
    ["an unknown code", "https://specs.example/petstore.json", "SOMETHING_BRAND_NEW", "Studio couldn't finish that.", "open Details"],
  ])("story 10.6: %s reads as a sentence and a fix, the code only under Details", async (_name, url, code, sentence, fix) => {
    vi.stubGlobal("fetch", async () => json({ error: { code, message: "refused" } }, 400));
    renderSheet();
    fillSource(url);
    fireEvent.click(screen.getByTestId("import-api-preview"));
    const error = await screen.findByTestId("import-api-error");
    expect(error.textContent).toContain(sentence);
    expect(error.textContent).toContain(fix);
    expect(visibleCodes(error)).toEqual([]);
    expect(error.querySelector("details")!.textContent).toContain(code);
  });

  test("story 10.6: the sheet's own checks (no spec, a bad app id, a file over 2 MiB) use the same copy and send nothing", async () => {
    const fetchSpy = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchSpy);
    renderSheet();
    fireEvent.click(screen.getByTestId("import-api-preview"));
    expect(screen.getByTestId("import-api-error").textContent).toContain("There's no spec to read yet.");
    fillSource("https://specs.example/petstore.json", "Bad App");
    fireEvent.click(screen.getByTestId("import-api-preview"));
    expect(screen.getByTestId("import-api-error").textContent).toContain("The app id isn't valid.");
    expect(screen.getByTestId("import-api-error").querySelector("details")!.textContent).toContain("IMPORT_APP_INVALID");

    fireEvent.change(screen.getByTestId("import-api-app"), { target: { value: "big" } });
    fireEvent.click(screen.getByRole("radio", { name: "Upload a file" }));
    const big = new File(["x"], "big.json", { type: "application/json" });
    Object.defineProperty(big, "size", { value: 2 * 1024 * 1024 + 1 });
    await act(async () => {
      fireEvent.change(screen.getByTestId("import-api-file"), { target: { files: [big] } });
    });
    fireEvent.click(screen.getByTestId("import-api-preview"));
    const error = screen.getByTestId("import-api-error");
    expect(error.textContent).toContain("The spec is larger than 2 MiB.");
    expect(error.textContent).toContain("Trim it to the operations you need and upload that.");
    expect(visibleCodes(error)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("story 10.6: a spec of 31 operations says one import holds 30 and what to do; a 31st can't be ticked", async () => {
    const ops = Array.from({ length: 31 }, (_, i) => ({
      operationId: `op${String(i).padStart(2, "0")}`,
      method: "GET",
      path: `/x/${i}`,
      label: `Op ${i}`,
      selected: i < 30,
      blocking: false,
      losses: 0,
    }));
    const many: IntegrationImportPreview = {
      ...PREVIEW,
      operations: ops,
      selection: ops.slice(0, 30).map((o) => o.operationId),
      blockingOperations: [],
      acknowledgements: [],
      cap: { max: 30, total: 31, capped: true, reason: "server words" },
    };
    vi.stubGlobal("fetch", async () => json({ project: "imp-app", preview: many }));
    renderSheet();
    fillSource();
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(sheetStep()).toBe("2"));
    const cap = screen.getByTestId("import-api-cap");
    expect(cap.textContent).toContain("This spec has 31 operations; one import holds at most 30.");
    expect(cap.textContent).toContain("The first 30 are selected.");
    expect(visibleCodes(screen.getByTestId("import-api-sheet"))).toEqual([]);
    const last = within(screen.getByTestId("import-api-op-op30")).getByRole("checkbox");
    expect(last.getAttribute("aria-disabled") === "true" || (last as HTMLButtonElement).disabled).toBe(true);
    tick("import-api-op-op30");
    expect(screen.getByTestId("import-api-count").textContent).toContain("30 of at most 30 selected, from 31 in the spec.");
    tick("import-api-op-op00");
    tick("import-api-op-op30");
    expect(screen.getByTestId("import-api-count").textContent).toContain("30 of at most 30 selected");
    expect(within(screen.getByTestId("import-api-op-op30")).getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
  });

  test("story 10.6: while another change saves, the review shows one alert and Import waits", async () => {
    const one = { ...PREVIEW, selection: ["listPets"], blockingOperations: [], operations: [PREVIEW.operations[0]!], acknowledgements: [] };
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL) => json({ project: "imp-app", preview: one }));
    vi.stubGlobal("fetch", fetchSpy);
    renderSheet();
    fillSource();
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(sheetStep()).toBe("2"));
    fireEvent.click(screen.getByTestId("import-api-review"));
    await waitFor(() => expect(sheetStep()).toBe("3"));
    act(() => useStudioStore.setState({ isMutating: true }));
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toBe("Another change is still saving.");
    expect(disabled("import-api-approve")).toBe(true);
    fireEvent.click(button("import-api-approve"));
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/proposal"))).toBe(false);
  });
  test("story 10.6 review: while a preview is asked for, Back, step 1 and the selection wait, and an answer for changed inputs is dropped", async () => {
    let release: (() => void) | null = null;
    const bodies: Array<Record<string, unknown>> = [];
    const one = {
      ...PREVIEW,
      selection: ["listPets"],
      blockingOperations: [],
      operations: PREVIEW.operations.map((o) => ({ ...o, blocking: false })),
      acknowledgements: [],
    };
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      await new Promise<void>((resolve) => (release = resolve));
      const ops = body.operations as string[] | undefined;
      return json({ project: "imp-app", preview: ops ? { ...one, selection: ops } : one });
    });
    renderSheet();
    fillSource("https://specs.example/petstore.json", "petstore");
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(bodies).toHaveLength(1));
    // Step 1 is disabled while the server reads the spec.
    expect((screen.getByTestId("import-api-app") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId("import-api-url") as HTMLInputElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("Studio is reading the spec.");
    // An answer for inputs that changed meanwhile (forced past the disabled field) is dropped, never shown.
    fireEvent.change(screen.getByTestId("import-api-app"), { target: { value: "pets2" } });
    await act(async () => release!());
    await waitFor(() => expect(button("import-api-preview").getAttribute("aria-busy")).toBeNull());
    expect(sheetStep()).toBe("1");

    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(bodies).toHaveLength(2));
    await act(async () => release!());
    await waitFor(() => expect(sheetStep()).toBe("2"));
    expect(bodies[1]).toMatchObject({ app: "pets2" });

    // Step 2 to 3: Back and the ticks wait for the review's preview.
    tick("import-api-op-getStatus");
    fireEvent.click(screen.getByTestId("import-api-review"));
    await waitFor(() => expect(bodies).toHaveLength(3));
    expect(disabled("import-api-back")).toBe(true);
    const listPets = within(screen.getByTestId("import-api-op-listPets")).getByRole("checkbox");
    expect(listPets.getAttribute("aria-disabled") === "true" || (listPets as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("import-api-back"));
    expect(sheetStep()).toBe("2");
    await act(async () => release!());
    await waitFor(() => expect(sheetStep()).toBe("3"));
    // The review names the app id the import will use.
    expect(screen.getByTestId("import-api-report").textContent).toContain("pets2");
  });

  test("story 10.6 review: a chosen file is read before Preview, a slower read of an earlier file is ignored, and an unreadable file says so", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      return json({ project: "imp-app", preview: { ...PREVIEW, selection: ["listPets"], blockingOperations: [] } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderSheet();
    fireEvent.change(screen.getByTestId("import-api-app"), { target: { value: "petstore" } });
    fireEvent.click(screen.getByRole("radio", { name: "Upload a file" }));
    const slow = (name: string) => {
      let resolve: (text: string) => void = () => {};
      let reject: (error: Error) => void = () => {};
      const file = new File(["{}"], name, { type: "application/json" });
      Object.defineProperty(file, "text", { value: () => new Promise<string>((res, rej) => ((resolve = res), (reject = rej))) });
      return { file, resolve: (t: string) => resolve(t), reject: (e: Error) => reject(e) };
    };
    const first = slow("first.json");
    const second = slow("second.json");
    await act(async () => fireEvent.change(screen.getByTestId("import-api-file"), { target: { files: [first.file] } }));
    expect(screen.getByTestId("import-api-file-note").textContent).toBe("Studio is still reading the file.");
    expect(disabled("import-api-preview")).toBe(true);
    await act(async () => fireEvent.change(screen.getByTestId("import-api-file"), { target: { files: [second.file] } }));
    await act(async () => second.resolve('{"second":true}'));
    await act(async () => first.resolve('{"first":true}'));
    expect(screen.getByTestId("import-api-file-note").textContent).toBe("Chosen: second.json");
    fireEvent.click(screen.getByTestId("import-api-preview"));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toContain("filename=second.json");
    expect(init?.body).toBe('{"second":true}');

    cleanup();
    renderSheet();
    fireEvent.change(screen.getByTestId("import-api-app"), { target: { value: "petstore" } });
    fireEvent.click(screen.getByRole("radio", { name: "Upload a file" }));
    const broken = slow("broken.json");
    await act(async () => fireEvent.change(screen.getByTestId("import-api-file"), { target: { files: [broken.file] } }));
    await act(async () => broken.reject(new Error("NotReadableError")));
    expect(screen.getByTestId("import-api-file-note").textContent).toContain("Studio couldn't read that file.");
    fireEvent.click(screen.getByTestId("import-api-preview"));
    expect(screen.getByTestId("import-api-error").textContent).toContain("Studio couldn't read that file.");
    expect(screen.getByTestId("import-api-error").textContent).toContain("Check it opens on your computer, then choose it again.");
  });
});
