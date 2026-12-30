/**
 * Runs the log writes that follow a change already made, in order. The change has happened whatever they do, so one that
 * fails is logged on the server and the answer only says `notRecorded: true`.
 *
 * Studio's rule for every route that changes something (story 14.15): a log entry that can be written before the change, or
 * in one batch with it, is, and then a failure stops the change. One that can only follow it is written through here, never
 * awaited bare: an error would invite the caller to make the same change again.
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
