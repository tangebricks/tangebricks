import { describe, expect, it } from "vitest";
import { countOf, itOrThem } from "../src/copy/count.ts";
import { WALLET_LEDGER_COPY } from "../src/copy/data.ts";
import { PHONE_OVERVIEW_COPY } from "../src/copy/phone-overview.ts";
import { allLiveSentence, productionNotDeployed } from "../src/pages/_shared/overview-state.ts";

// Story 12.15 (fixes 8 and 9): a count reads in the singular for one, and the "your latest runs somewhere" line says
// "Everything is live" only when production runs it.

describe("count copy", () => {
  it("is singular for one and plural otherwise", () => {
    expect(countOf(0, "change", "changes")).toBe("0 changes");
    expect(countOf(1, "change", "changes")).toBe("1 change");
    expect(countOf(3, "change", "changes")).toBe("3 changes");
    expect(itOrThem(1)).toBe("it");
    expect(itOrThem(2)).toBe("them");
  });

  it.each([
    [1, "1 change is not live yet. Deploy it from a computer."],
    [2, "2 changes are not live yet. Deploy them from a computer."],
  ])("the phone's not-live line for %i", (n, line) => {
    expect(PHONE_OVERVIEW_COPY.status.notLive(n)).toBe(line);
  });

  it("the wallet ledger's count", () => {
    expect(WALLET_LEDGER_COPY.newest(1, 1)).toBe("Showing the newest 1 of 1 entry.");
    expect(WALLET_LEDGER_COPY.newest(50, 120)).toBe("Showing the newest 50 of 120 entries.");
  });
});

describe("the all-live line (fix 8)", () => {
  it("says Everything is live only when production runs the latest", () => {
    expect(allLiveSentence({ env: "production", revision: 7 }, false)).toBe("Everything is live. Production runs revision 7, your latest.");
  });

  it("says where the latest runs, and that production isn't deployed when it isn't", () => {
    const stops = [
      { env: "production" as const, revision: null },
      { env: "preview" as const, revision: 7 },
    ];
    expect(productionNotDeployed(stops)).toBe(true);
    expect(allLiveSentence({ env: "preview", revision: 7 }, productionNotDeployed(stops))).toBe(
      "Preview runs revision 7, your latest. Production isn't deployed yet.",
    );
    // No production environment at all: nothing to say about it.
    expect(productionNotDeployed([{ env: "preview", revision: 7 }])).toBe(false);
    expect(allLiveSentence({ env: "preview", revision: 7 }, false)).toBe("Preview runs revision 7, your latest.");
    expect(allLiveSentence({ env: "preview", revision: 7 }, false)).not.toContain("Everything is live");
  });
});
