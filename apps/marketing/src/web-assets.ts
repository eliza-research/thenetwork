import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/postcss";
import { build, buildSync } from "esbuild";
import postcss from "postcss";

const webDir = new URL("../web/", import.meta.url);
const stylesheetPath = fileURLToPath(new URL("styles.css", webDir));
const indexHtmlPath = fileURLToPath(new URL("index.html", webDir));
const hostGroteskPath = fileURLToPath(new URL("../../../apps/site/public/fonts/host-grotesk.woff2", import.meta.url));
const fallbackBrandsCssPath = fileURLToPath(new URL("../../../packages/design-system/generated/brands.css", import.meta.url));

const CSP_NONCE = /^[A-Za-z0-9+/_-]{16,256}={0,2}$/;

export interface PrecompressedMarketingAsset {
  readonly contentType: string;
  readonly raw: Buffer;
  readonly gzipped: Buffer;
  readonly etag: string;
  readonly cacheControl: string;
}

export interface MarketingWebAssets {
  readonly html: string;
  readonly css: PrecompressedMarketingAsset;
  readonly js: PrecompressedMarketingAsset;
  readonly font: PrecompressedMarketingAsset | null;
  readonly securityHeaders: (opts?: { nonce?: string }) => Record<string, string>;
}

function isEnoent(err: unknown): boolean {
  try {
    return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
  } catch {
    return false;
  }
}

function buildPrecompressed(
  content: string | Uint8Array,
  contentType: string,
  cacheControl: string,
): PrecompressedMarketingAsset {
  const raw = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  const gzipped = gzipSync(raw);
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return Object.freeze({
    contentType,
    raw,
    gzipped,
    etag: `"${hash}"`,
    cacheControl,
  });
}

function clonePrecompressed(asset: PrecompressedMarketingAsset): PrecompressedMarketingAsset {
  return Object.freeze({
    contentType: asset.contentType,
    raw: Buffer.from(asset.raw),
    gzipped: Buffer.from(asset.gzipped),
    etag: asset.etag,
    cacheControl: asset.cacheControl,
  });
}

function cloneMarketingAssets(assets: MarketingWebAssets): MarketingWebAssets {
  return Object.freeze({
    html: assets.html,
    css: clonePrecompressed(assets.css),
    js: clonePrecompressed(assets.js),
    font: assets.font ? clonePrecompressed(assets.font) : null,
    securityHeaders: assets.securityHeaders,
  });
}

function readValidatedNonce(opts: unknown): string | undefined {
  if (opts === undefined) return undefined;
  try {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) return undefined;
    const proto: unknown = Object.getPrototypeOf(opts);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(opts);
    if (keys.length === 0) return undefined;
    if (keys.length !== 1 || keys[0] !== "nonce" || !Object.hasOwn(opts, "nonce")) return undefined;
    const raw = (opts as { nonce?: unknown }).nonce;
    if (typeof raw !== "string" || !CSP_NONCE.test(raw)) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export function commandCenterSecurityHeaders(opts?: { nonce?: string }): Record<string, string> {
  const nonce = readValidatedNonce(opts);
  const noncePart = nonce ? ` 'nonce-${nonce}'` : "";
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src 'self'${noncePart}`,
      `style-src 'self' 'unsafe-inline'${noncePart}`,
      "img-src 'self' data: https:",
      "connect-src 'self'",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
  };
}

export function loadHostGroteskFont(): Uint8Array | null {
  try {
    const bytes = readFileSync(hostGroteskPath);
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

let cachedAssets: { development: boolean; value: MarketingWebAssets } | null = null;
let inflightProdBuild: Promise<MarketingWebAssets> | null = null;

async function compileMarketingAssets(isDev: boolean): Promise<MarketingWebAssets> {
  const [html, fontBytes, bundleResult, cssResult] = await Promise.all([
    readFile(indexHtmlPath, "utf8"),
    readFile(hostGroteskPath).catch((err: unknown) => {
      if (isEnoent(err)) return null;
      throw err;
    }),
    build({
      absWorkingDir: fileURLToPath(webDir),
      entryPoints: ["main.tsx"],
      outfile: "dist/app.js",
      write: false,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      minify: !isDev,
      jsx: "automatic",
    }),
    readFile(stylesheetPath, "utf8").then((source) =>
      postcss([tailwindcss({ base: fileURLToPath(webDir), optimize: !isDev })]).process(source, {
        from: stylesheetPath,
      }),
    ),
  ]);

  const jsFile = bundleResult.outputFiles.find((file) => file.path.endsWith(".js"));
  if (!jsFile || jsFile.text.length === 0) {
    throw new Error("Marketing web bundle produced no JavaScript output");
  }
  const jsText = jsFile.text;
  const cssText = cssResult.css;

  return Object.freeze({
    html,
    css: buildPrecompressed(cssText, "text/css; charset=utf-8", "public, max-age=300, must-revalidate"),
    js: buildPrecompressed(jsText, "application/javascript; charset=utf-8", "public, max-age=300, must-revalidate"),
    font: fontBytes
      ? buildPrecompressed(fontBytes, "font/woff2", "public, max-age=86400, must-revalidate")
      : null,
    securityHeaders: commandCenterSecurityHeaders,
  });
}

export async function buildMarketingAssets(development = false): Promise<MarketingWebAssets> {
  const isDev = development === true;
  if (!isDev && cachedAssets && !cachedAssets.development) {
    return cloneMarketingAssets(cachedAssets.value);
  }
  if (!isDev) {
    inflightProdBuild ??= compileMarketingAssets(false)
      .then((built) => {
        cachedAssets = { development: false, value: built };
        return built;
      })
      .finally(() => {
        inflightProdBuild = null;
      });
    const prodBuilt = await inflightProdBuild;
    return cloneMarketingAssets(prodBuilt);
  }
  const devBuilt = await compileMarketingAssets(true);
  return cloneMarketingAssets(devBuilt);
}

export function renderMarketingHtml(): string {
  return cachedAssets?.value.html ?? readFileSync(indexHtmlPath, "utf8");
}

export function renderCommandCenterHtml(): string {
  return renderMarketingHtml();
}

export function renderCommandCenterCss(): string {
  if (cachedAssets) return cachedAssets.value.css.raw.toString("utf8");
  try {
    return readFileSync(fallbackBrandsCssPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return ":root { --background: oklch(0.985 0 0); }";
    throw err;
  }
}

export function renderCommandCenterJs(): string {
  if (cachedAssets) return cachedAssets.value.js.raw.toString("utf8");
  const built = buildSync({
    absWorkingDir: fileURLToPath(webDir),
    entryPoints: ["main.tsx"],
    outfile: "dist/app.js",
    write: false,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    jsx: "automatic",
  });
  return built.outputFiles[0]?.text ?? "";
}
