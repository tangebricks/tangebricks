import { createElement } from "react";
import { vi } from "vitest";

// Story 12.10 loads the desktop Workflows page lazily, so React Flow never reaches the phone bundle. Two things change
// for jsdom tests, and this file puts both back for every test.
//
// 1. jsdom has no ResizeObserver. The workflow canvas installs a no-op one when its module loads, and every test that
//    rendered the shell used to get it that way. The shell no longer loads the canvas, so install the same no-op here.
if (typeof globalThis.ResizeObserver === "undefined") {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
}

// 2. The lazy page appears a tick after navigation, but the tests query it straight away. The split only matters to
//    real bundles (e2e/phone-workflows.spec.ts checks that no React Flow code loads on the phone), so render the page
//    directly here.
vi.mock("../src/pages/workflows/lazy-page.tsx", async () => {
  const { WorkflowsPage } = await import("../src/pages/workflows/index.tsx");
  return {
    LazyWorkflowsPage: (props: { workflowId: string | null }) => createElement(WorkflowsPage, props),
  };
});
