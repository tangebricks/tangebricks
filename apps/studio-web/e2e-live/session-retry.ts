// Story 7.14 review: a session check the server fails (a 5xx; studio-api has known intermittent ones) shows "Studio
// couldn't reach the server" with Retry, not the sign-in page. The live specs click Retry when they see it, as a visitor
// would; they never read that state as signed out.
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** Clicks Retry on "Studio couldn't reach the server" whenever it shows; returns how many times it did. */
export function retryWhenUnreachable(page: Page): () => number {
  let retries = 0;
  void page.addLocatorHandler(page.getByTestId("session-unreachable"), async (overlay) => {
    retries += 1;
    await overlay.getByRole("button", { name: "Retry" }).click();
    await expect(overlay).toHaveCount(0, { timeout: 30_000 });
  });
  return () => retries;
}

/** Waits for the URL, clicking Retry on the unreachable state on the way (a URL wait is not an action, so it is polled). */
export async function waitForUrl(page: Page, read: (page: Page) => string | boolean, want: string | boolean) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (read(page) === want) return;
    const unreachable = page.getByTestId("session-unreachable");
    if (await unreachable.isVisible().catch(() => false))
      await unreachable
        .getByRole("button", { name: "Retry" })
        .click()
        .catch(() => undefined);
    if (Date.now() > deadline) expect(read(page)).toBe(want);
    await page.waitForTimeout(250);
  }
}

/**
 * Wraps a value `expect.poll` reads (the URL, say) so each poll first clicks Retry if the unreachable state shows: a poll
 * is not an action, so the locator handler does not run for it.
 */
export function retrying<T>(page: Page, read: () => T | Promise<T>): () => Promise<T> {
  return async () => {
    const unreachable = page.getByTestId("session-unreachable");
    if (await unreachable.isVisible().catch(() => false))
      await unreachable
        .getByRole("button", { name: "Retry" })
        .click()
        .catch(() => undefined);
    return read();
  };
}
