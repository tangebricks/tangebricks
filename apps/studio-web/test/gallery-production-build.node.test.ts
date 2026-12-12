// Story 7.3 (AD-5): `/_gallery` is dev-only. A production `vite build` drops the lazy gallery import with the rest of
// the `import.meta.env.DEV` branch, so no chunk carries gallery code; the path then renders what any unknown path does.
// The build is in memory (`write: false`), so nothing lands in dist/.
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { build } from "vite";
import type { Rolldown } from "vite";
import { describe, expect, it } from "vitest";

const studioWebRoot = resolve(import.meta.dirname, "..");
const gallerySource = readFileSync(resolve(studioWebRoot, "src/pages/gallery/index.tsx"), "utf8");

// Strings only the gallery has. The first test proves they are still in its source, so the absence below means something.
const GALLERY_MARKERS = ["Design gallery", "gallery-icons", "gallery-type-", "Dev builds only."];

// Phosphor is the app's icon set (AGENTS.md), so the production build carries the icons the app imports. The icons only
// the gallery imports must not be in it: those would have come in with gallery code.
const PHOSPHOR_IMPORT = /import\s+\{([^}]*)\}\s+from\s+"@phosphor-icons\/react"/g;
function phosphorImports(files: string[]): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, "utf8").matchAll(PHOSPHOR_IMPORT)) {
      for (const part of match[1]!.split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0]!;
        if (name && !name.startsWith("type ")) names.add(name.replace(/Icon$/, ""));
      }
    }
  }
  return names;
}
const sourceFiles = readdirSync(resolve(studioWebRoot, "src"), { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => resolve(studioWebRoot, "src", file));
const isGalleryFile = (file: string) => /^pages[\\/]gallery[\\/]/.test(relative(resolve(studioWebRoot, "src"), file));
const appIcons = phosphorImports(sourceFiles.filter((file) => !isGalleryFile(file)));
const GALLERY_ONLY_ICONS = [...phosphorImports(sourceFiles.filter(isGalleryFile))].filter((name) => !appIcons.has(name));

describe("the gallery in a production build", () => {
  it("has markers to look for", () => {
    for (const marker of GALLERY_MARKERS) expect(gallerySource).toContain(marker);
    expect(GALLERY_ONLY_ICONS.length).toBeGreaterThan(0);
  });

  it("is absent from the vite build output", async () => {
    // Vitest sets NODE_ENV=test, and Vite derives import.meta.env.DEV from NODE_ENV, not from the mode. `vite build`
    // runs with NODE_ENV unset (so production); set it for this build the same way.
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build({
        root: studioWebRoot,
        configFile: resolve(studioWebRoot, "vite.config.ts"),
        mode: "production",
        logLevel: "silent",
        build: { write: false },
      });
    } finally {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
    }
    const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
    const files = outputs.flatMap((o) => o.output);
    const chunks = files.filter((f): f is Rolldown.OutputChunk => f.type === "chunk");
    expect(chunks.length).toBeGreaterThan(0);

    expect(files.map((f) => f.fileName).filter((name) => /gallery/i.test(name))).toEqual([]);
    const galleryOnlyIcon = (id: string) => {
      const icon = /@phosphor-icons[\\/]react[\\/]dist[\\/]\w+[\\/](\w+)\.es\.js$/.exec(id)?.[1];
      return icon !== undefined && GALLERY_ONLY_ICONS.includes(icon);
    };
    for (const chunk of chunks) {
      expect(
        Object.keys(chunk.modules).filter((id) => /pages[\\/]gallery/.test(id) || galleryOnlyIcon(id)),
        chunk.fileName,
      ).toEqual([]);
      for (const marker of GALLERY_MARKERS) expect(chunk.code, `${chunk.fileName} carries "${marker}"`).not.toContain(marker);
    }
    // The fonts are bundled, so production serves them from Studio's own origin.
    expect(files.some((f) => /^assets\/inter-latin-opsz-normal-.*\.woff2$/.test(f.fileName))).toBe(true);
    expect(files.some((f) => /^assets\/geist-mono-latin-wght-normal-.*\.woff2$/.test(f.fileName))).toBe(true);
  }, 180_000);
});
