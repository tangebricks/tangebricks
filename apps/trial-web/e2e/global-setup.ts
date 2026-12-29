import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { API, PAGE } from "./addresses.ts";

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

/** Builds the page for the test backend and serves it as a static host would, `_headers` included. */
export default async function setup(): Promise<() => Promise<void>> {
  process.env.VITE_TRIAL_API = API;
  const outDir = fileURLToPath(new URL("../dist-e2e/", import.meta.url));
  await build({ configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)), logLevel: "warn", build: { outDir, emptyOutDir: true } });
  const headers = Object.fromEntries(
    readFileSync(join(outDir, "_headers"), "utf8")
      .split("\n")
      .slice(1)
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim()]),
  );
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, PAGE);
    try {
      const file = normalize(pathname === "/" ? "/index.html" : pathname);
      const body = readFileSync(join(outDir, file));
      response.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(Number(new URL(PAGE).port), "127.0.0.1", resolve));
  return () => new Promise((resolve) => server.close(() => resolve()));
}
