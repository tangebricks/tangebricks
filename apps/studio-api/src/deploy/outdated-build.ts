// Story 14.15: a saved build is used again while the blueprint stays as it is, also after Studio was updated. One whose
// /readyz has the old check of the entities' tables is assembled again, so that the next deploy brings the app the new check.
// A promotion or a move ships the build that ran, whatever it has.
import { withEntityReadiness } from "@tangebricks/assembler";

/** The saved build of a draft, or null when it has to be assembled again. */
export const usableBuild = <Row extends { bundle_code: string }>(row: Row | null): Row | null =>
  row && withEntityReadiness(row.bundle_code) === row.bundle_code ? row : null;
