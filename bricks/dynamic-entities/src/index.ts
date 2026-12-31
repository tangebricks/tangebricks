export { createEntityRoutes } from "./routes.ts";
export type { EntityEnv, EntityRoutesOptions } from "./routes.ts";
export { createEntityRecordExecutor, executeEntityCreateRecord } from "./create-record-step.ts";

export async function executeEntityRecordCreatedTrigger(ctx: {
  readonly nodeId: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly payload: unknown;
}): Promise<Record<string, unknown>> {
  const record =
    ctx.payload !== null && typeof ctx.payload === "object" && !Array.isArray(ctx.payload)
      ? (ctx.payload as Record<string, unknown>)
      : { value: ctx.payload ?? null };
  return {
    out: {
      entity: typeof ctx.data.entity === "string" ? ctx.data.entity : "record",
      record,
    },
  };
}
