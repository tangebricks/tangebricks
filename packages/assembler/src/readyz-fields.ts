/**
 * Story 4.27: fields a brick adds to the generated `/readyz` (`worker.readyz: { field, export }` in its manifest). The
 * export is a function `(env) => value`; `/readyz` shows its answer under `field`. Shown, never counted: `ok`, `checks`
 * and the status code do not depend on it, so a brick can report a state that is valid but worth a warning. A throw is
 * shown as `{ problem: "READYZ_FIELD_ERROR" }`. The first enabled brick to claim a field name keeps it.
 */
interface ReadyzBrick {
  manifest: { isolation?: string; worker: { package: string; readyz?: { field: string; export: string } } };
}

interface ReadyzField {
  pkg: string;
  field: string;
  export: string;
}

/** The in-process bricks' `/readyz` fields, in install order, one per field name. */
export function readyzFields(ordered: readonly ReadyzBrick[]): ReadyzField[] {
  const fields: ReadyzField[] = [];
  for (const brick of ordered) {
    const hook = brick.manifest.worker.readyz;
    if (!hook || brick.manifest.isolation === "dispatch" || fields.some((f) => f.field === hook.field)) continue;
    fields.push({ pkg: brick.manifest.worker.package, field: hook.field, export: hook.export });
  }
  return fields;
}

/** The generated `/readyz` lines that compute the fields, and the spread that adds them to the answer. */
export function readyzFieldLines(fields: readonly ReadyzField[]): { compute: string[]; spread: string } {
  if (fields.length === 0) return { compute: [], spread: "" };
  const compute = [
    "  // Story 4.27: fields bricks add to /readyz. Shown, never counted: ok and the status code do not depend on them.",
    "  const extra: Record<string, unknown> = {};",
  ];
  for (const f of fields) {
    compute.push(
      "  try {",
      `    const value: unknown = ${f.export}(envObj);`,
      `    if (value !== undefined) extra[${JSON.stringify(f.field)}] = value;`,
      "  } catch {",
      `    extra[${JSON.stringify(f.field)}] = { problem: "READYZ_FIELD_ERROR" };`,
      "  }",
    );
  }
  return { compute, spread: ", ...extra" };
}
