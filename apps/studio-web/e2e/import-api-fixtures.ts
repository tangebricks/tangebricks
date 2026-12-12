// Story 10.6: local spec fixtures for the import sheet's browser tests. They are uploaded as files, so the real import
// service reads them (no spec host is reached, and no third-party URL is ever fetched). Hosts are made-up `.example`.

/**
 * A small OpenAPI 3 spec: `count` GET operations on an https server. With `approximation`, listPets gains a `filter`
 * parameter whose schema is a bare `oneOf`, which the importer maps to a string and reports as approximated
 * (SCHEMA_COMPOSITION_ERASED), so the review asks for an acknowledgement.
 */
export function openApiSpec(title: string, count: number, { approximation = false }: { approximation?: boolean } = {}): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    const id = i === 0 ? "listPets" : `getThing${String(i).padStart(2, "0")}`;
    paths[i === 0 ? "/pets" : `/things/${i}`] = {
      get: {
        operationId: id,
        summary: i === 0 ? "List pets" : `Get thing ${i}`,
        parameters:
          i === 0
            ? [
                { name: "limit", in: "query", schema: { type: "integer" } },
                ...(approximation ? [{ name: "filter", in: "query", schema: { oneOf: [{ type: "string" }, { type: "integer" }] } }] : []),
              ]
            : [],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
      },
    };
  }
  return { openapi: "3.0.3", info: { title, version: "1.0.0" }, servers: [{ url: "https://api.petstore.example/v1" }], paths };
}

/** A spec file for `setInputFiles`. */
export function specFile(name: string, spec: unknown): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(spec, null, 2)) };
}

/** A JSON file just over the 2 MiB cap: a valid spec padded with a long description. */
export function oversizeSpecFile(): { name: string; mimeType: string; buffer: Buffer } {
  const spec = openApiSpec("Too big", 1);
  (spec.info as Record<string, unknown>).description = "x".repeat(2 * 1024 * 1024 + 16);
  return specFile("too-big.json", spec);
}
