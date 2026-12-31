// Issue #218: parts of a request body that several deploy routes read (plan, deploy, promote, rollback, the move), moved from index.ts.
import { z } from "zod";

/** Story 6.1: the major brick upgrades a deploy acknowledges, as `<brick>@<major>` (or the exact `<brick>@<x.y.z>`). */
export const AcknowledgeUpgradesSchema = z
  .array(
    z
      .string()
      .max(140)
      .regex(/^[a-z][a-z0-9-]*@\d+(\.\d+\.\d+)?$/),
  )
  .max(64);

export const ConfirmTimedJobsSchema = z.array(z.string().max(300)).max(200).optional(); // story 14.54, deploy/timed-jobs.ts
