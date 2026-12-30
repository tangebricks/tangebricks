// Story 14.29: saving a build. A build is written only while its project is still there, in the organization that built it,
// so one that finishes after the project was deleted leaves no row; and one too large for a D1 row is refused by name
// before anything is written.
import type { D1Like } from "@tangebricks/sdk";

/** D1 holds at most 2,000,000 bytes in one row; the rest of a build's row (hashes, names, dates) fits in what is kept back. */
export const MAX_BUILD_ROW_BYTES = 2_000_000 - 4_096;

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/** A build Studio does not save. app.onError answers it as JSON with its status. */
class BuildNotSavedError extends Error {
  readonly code: "BUILD_TOO_LARGE" | "PROJECT_NOT_FOUND";
  constructor(code: BuildNotSavedError["code"], message: string) {
    super(message);
    this.name = "BuildNotSavedError";
    this.code = code;
  }
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: this.code === "PROJECT_NOT_FOUND" ? 404 : 422 });
  }
}

export interface BuildToSave {
  project: string;
  orgId: string;
  revision: number;
  semanticHash: string;
  buildHash: string;
  files: Readonly<Record<string, string>>;
  /** What a later deploy of the same revision reuses; left out for a build that is only looked at. */
  deployable?: { codeHash: string; graphHash: string; catalogVersion: string; bundleCode: string; assembleCount: number };
}

/** Saves a build (and, when it is deployable, the row deploys reuse) in one batch. */
export async function saveBuild(db: D1Like, build: BuildToSave): Promise<{ fileCount: number; byteCount: number }> {
  const { project, orgId, revision, semanticHash, buildHash, files, deployable } = build;
  const filesJson = JSON.stringify(files);
  const fileCount = Object.keys(files).length;
  const byteCount = Object.values(files).reduce((sum, text) => sum + bytesOf(text), 0);
  const rowBytes = bytesOf(filesJson) + (deployable ? bytesOf(deployable.bundleCode) : 0);
  if (rowBytes > MAX_BUILD_ROW_BYTES) {
    throw new BuildNotSavedError(
      "BUILD_TOO_LARGE",
      `The build of revision ${revision} is ${(rowBytes / 1_000_000).toFixed(1)} MB in ${fileCount} files, and Studio can keep at most ${(MAX_BUILD_ROW_BYTES / 1_000_000).toFixed(1)} MB. Nothing was saved or deployed. Turn off bricks the app does not use, then build again.`,
    );
  }
  const here = "EXISTS (SELECT 1 FROM projects WHERE project_id = ? AND org_id = ?)";
  const statements = [
    db
      .prepare(
        `INSERT INTO studio_builds (project_id, revision, build_hash, semantic_hash, file_count, byte_count, files_json, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, datetime('now') WHERE ${here}
         ON CONFLICT(project_id, revision) DO UPDATE SET
           build_hash = excluded.build_hash,
           semantic_hash = excluded.semantic_hash,
           file_count = excluded.file_count,
           byte_count = excluded.byte_count,
           files_json = excluded.files_json,
           created_at = excluded.created_at`,
      )
      .bind(project, revision, buildHash, semanticHash, fileCount, byteCount, filesJson, project, orgId),
  ];
  if (deployable) {
    const { codeHash, graphHash, catalogVersion, bundleCode, assembleCount } = deployable;
    statements.push(
      db
        .prepare(
          `INSERT INTO builds (
             build_hash, project_id, revision, semantic_hash, code_hash, graph_hash,
             catalog_version, bundle_code, bundle_sha256, files_json, assemble_count, created_at
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now') WHERE ${here}
           ON CONFLICT(build_hash) DO UPDATE SET
             revision = excluded.revision,
             semantic_hash = excluded.semantic_hash,
             files_json = excluded.files_json
           WHERE builds.project_id = excluded.project_id`,
        )
        .bind(buildHash, project, revision, semanticHash, codeHash, graphHash, catalogVersion, bundleCode, codeHash, filesJson, assembleCount, project, orgId),
    );
  }
  const [saved] = await db.batch(statements);
  if (Number(saved?.meta?.changes ?? 0) === 0) {
    throw new BuildNotSavedError("PROJECT_NOT_FOUND", `Project "${project}" was deleted while it was being built, so the build was not saved.`);
  }
  return { fileCount, byteCount };
}
