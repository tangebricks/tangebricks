/**
 * Runs the log writes that follow a change already made, in order. The change has happened whatever they do, so one that
 * fails is logged on the server and the answer only says `notRecorded: true`.
 */
export async function recordedAfter(...writes: ReadonlyArray<() => Promise<unknown>>): Promise<{ notRecorded?: true }> {
  let failed = false;
  for (const write of writes) {
    try {
      await write();
    } catch (error) {
      failed = true;
      console.error("a change was made but not fully recorded:", error instanceof Error ? error.message : error);
    }
  }
  return failed ? { notRecorded: true } : {};
}

/** How the audit log names the answer of a blueprint change. */
export function changeAuditStatus(httpStatus: number): "succeeded" | "forbidden" | "conflict" | "validation_failed" {
  if (httpStatus === 200) return "succeeded";
  if (httpStatus === 403) return "forbidden";
  return httpStatus === 409 ? "conflict" : "validation_failed";
}
