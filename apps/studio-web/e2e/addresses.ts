// Story 15.6: every Playwright worker has a Studio of its own, on its own pair of ports, so specs in different workers
// share nothing. Playwright sets TEST_PARALLEL_INDEX (0 to workers - 1) before a worker loads its config or a spec; a
// new worker takes the index, and so the ports, of the one it replaces.
const index = Number(process.env.TEST_PARALLEL_INDEX ?? 0);

/** The Studio page, with /api and /mcp behind it: what the browser opens. */
export const WEB_PORT = 4173 + index;
export const WEB = `http://127.0.0.1:${WEB_PORT}`;

/** The Studio API itself, for a spec that calls it as a script or an agent does. */
export const API_PORT = 8787 + index;
export const API = `http://127.0.0.1:${API_PORT}`;
