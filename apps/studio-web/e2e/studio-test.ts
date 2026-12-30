import { test as base } from "@playwright/test";
import { startStudio } from "./studio-server.ts";
import type { StudioOptions } from "./studio-server.ts";

export { expect } from "@playwright/test";

/**
 * The `test` of one spec file: `const test = studioTest();` at its top, instead of Playwright's own.
 *
 * It starts a Studio (page, API and freshly seeded data) with the worker and stops it with the worker. Playwright gives
 * a worker only tests whose worker fixtures are the same, and each call here makes a new fixture, so every spec file
 * gets a new worker process: no data, and no state in the server's modules, carries over from another file. What a
 * file finds therefore never depends on which files ran before it or beside it (story 15.6).
 */
export function studioTest(options: StudioOptions = {}) {
  return base.extend<object, { studio: void }>({
    studio: [
      // eslint-disable-next-line no-empty-pattern
      async ({}, use) => {
        const stop = await startStudio(options);
        await use();
        await stop();
      },
      { scope: "worker", auto: true },
    ],
  });
}
