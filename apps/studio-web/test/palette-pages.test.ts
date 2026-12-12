import { describe, expect, it } from "vitest";
import { paletteGroups } from "../src/shell/palette-groups.ts";
import { SIDEBAR_ITEMS } from "../src/shell/sidebar-items.ts";

// Story 13.7 (audit P2-3): the top bar's search lists the sidebar's pages, in its order and with its names, and each
// hint describes the page as it is today (no "Backend map", "Canvas" or "ledger" from the old design).

const pages = () =>
  paletteGroups({ projectState: null, catalog: {}, revisions: [], openPage: () => undefined, select: () => undefined, toggleOutline: () => undefined }).find(
    (g) => g.heading === "Pages",
  )!.items;

describe("Story 13.7: the search's pages are the sidebar's", () => {
  it("in the sidebar's order, with its names and icons", () => {
    expect(pages().map((p) => p.label)).toEqual(SIDEBAR_ITEMS.map((i) => i.label));
    expect(pages().map((p) => p.icon)).toEqual(SIDEBAR_ITEMS.map((i) => i.icon));
  });

  it("each with a hint for the page as it is now", () => {
    for (const page of pages()) {
      expect(page.hint, page.label).toMatch(/^[A-Z]/);
      expect(page.hint, page.label).not.toMatch(/backend map|canvas|ledger|secrets and cloudflare/i);
    }
  });

  it("opens the page the sidebar item opens", () => {
    const opened: string[] = [];
    const items = paletteGroups({
      projectState: null,
      catalog: {},
      revisions: [],
      openPage: (nav) => opened.push(nav),
      select: () => undefined,
      toggleOutline: () => undefined,
    }).find((g) => g.heading === "Pages")!.items;
    for (const item of items) item.onSelect();
    expect(opened).toEqual(SIDEBAR_ITEMS.map((i) => i.page));
  });
});
