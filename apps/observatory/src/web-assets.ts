import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/postcss";
import { build, type Plugin } from "esbuild";
import postcss from "postcss";

const serverOnlyCoreStub: Plugin = {
  name: "server-only-core-stub",
  setup(b) {
    b.onResolve({ filter: /^\.\/(?:(?:trajectory|pacing)\/index|externalRecs)\.ts$/ }, args => {
      if (args.importer.replace(/\\/g, "/").endsWith("/packages/core/src/index.ts")) {
        return { path: args.path, namespace: "server-only-stub", sideEffects: false };
      }
      return undefined;
    });
    b.onLoad({ filter: /.*/, namespace: "server-only-stub" }, () => ({
      contents: "export {};",
      loader: "js",
    }));
  },
};

const web = new URL("../web/", import.meta.url);
const stylesheet = fileURLToPath(new URL("styles.css", web));
const hostGrotesk = new URL("../../../apps/site/public/fonts/host-grotesk.woff2", import.meta.url);

/** Compile the fixed web entry points before opening the Observatory listener. */
export async function buildWebRoutes(development: boolean): Promise<Record<string, () => Response>> {
  const [html, font, { outputFiles }, { css }] = await Promise.all([
    readFile(new URL("index.html", web), "utf8"),
    readFile(hostGrotesk),
    build({
      absWorkingDir: fileURLToPath(web),
      entryPoints: ["main.tsx"],
      outdir: "dist",
      write: false,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      minify: !development,
      loader: { ".png": "dataurl" },
      plugins: [serverOnlyCoreStub],
    }),
    readFile(stylesheet, "utf8").then(source => postcss([tailwindcss({ base: fileURLToPath(web), optimize: !development })])
      .process(source, { from: stylesheet })),
  ]);

  const routes: Record<string, () => Response> = {
    "/": page(html, "text/html"),
    "/assets/styles.css": page(css, "text/css"),
    "/fonts/host-grotesk.woff2": () => new Response(new Uint8Array(font), {
      headers: { "content-type": "font/woff2", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    }),
  };
  // A bundled output named like a fixed route (styles.css) or another
  // output must fail the build, not silently replace what the page loads.
  for (const [route, handler] of Object.entries(assetRoutes(outputFiles))) {
    if (route in routes) throw new Error(`duplicate web asset route ${route}`);
    routes[route] = handler;
  }
  return routes;
}

const page = (body: string | Uint8Array<ArrayBuffer>, contentType: string) => () => new Response(body, {
  headers: {
    "content-type": `${contentType}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  },
});

/** Routes for the bundled outputs, keyed by basename under /assets. */
export function assetRoutes(
  outputFiles: readonly { path: string; contents: Uint8Array }[],
): Record<string, () => Response> {
  const routes: Record<string, () => Response> = {};
  for (const file of outputFiles) {
    const name = basename(file.path);
    const route = `/assets/${name}`;
    if (route in routes) throw new Error(`duplicate web asset route ${route}`);
    routes[route] = page(new Uint8Array(file.contents), name.endsWith(".css") ? "text/css" : "text/javascript");
  }
  return routes;
}
