// The files of an npm package tarball. Shared by the upgrade command (story 4.31: the new release's manifest, migrations
// and CHANGELOG, from `npm pack`) and the registry checks (scripts/lib/registry-tracer.ts re-exports it).
import { gunzipSync } from "node:zlib";

/**
 * The files of a gzipped tarball (as `npm pack` and `pnpm pack` write it), by path with the leading `package/` removed.
 * Reads ustar headers (name and prefix) and pax `path` records; directories and links are skipped (a package tarball
 * has neither).
 */
export function readTarball(gz: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(gz);
  const files = new Map<string, Buffer>();
  const text = (from: number, length: number) => {
    const raw = tar.subarray(from, from + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
  };
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= tar.length) {
    if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    const type = text(offset + 156, 1) || "0";
    const prefix = text(offset + 345, 155);
    const name = prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (type === "x") {
      const match = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      paxPath = match?.[1];
    } else if (type === "0" || type === "\0") {
      const path = (paxPath ?? name).replace(/^package\//, "");
      files.set(path, Buffer.from(body));
      paxPath = undefined;
    } else paxPath = undefined;
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
