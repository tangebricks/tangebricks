// What a run costs of D1's daily limits, and how long its statements take: each answer of the database says so.

export interface D1Usage {
  fetch: (request: Request) => Promise<Response>;
  rowsRead: number;
  rowsWritten: number;
  /** Time inside the database. */
  milliseconds: number;
}

export function createD1Usage(send: (request: Request) => Promise<Response>): D1Usage {
  const usage: D1Usage = {
    rowsRead: 0,
    rowsWritten: 0,
    milliseconds: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const response = await send(request);
      if (!response.ok || !/\/d1\/database\/[^/]+\/(?:query|raw)$/.test(pathname)) return response;
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as { result?: Array<{ meta?: { rows_read?: number; rows_written?: number; duration?: number } }> } | null;
      for (const { meta } of Array.isArray(body?.result) ? body.result : []) {
        usage.rowsRead += meta?.rows_read ?? 0;
        usage.rowsWritten += meta?.rows_written ?? 0;
        usage.milliseconds += meta?.duration ?? 0;
      }
      return response;
    },
  };
  return usage;
}
