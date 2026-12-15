import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Where `build-css.ts` writes the design-system CSS of the connector pages. Build output, never committed. */
export const connectorCssFile = new URL("./generated/connector.css", import.meta.url);

/** The build script. It renders the pages to collect their classes, so it is the one process that loads them before the CSS exists. */
const builder = fileURLToPath(new URL("./build-css.ts", import.meta.url));
const repoRoot = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const designBuilder = resolve(repoRoot, "packages/design-system/build.ts");
const designHelper = resolve(repoRoot, "tools/vibestack/vibestack/design/project.ts");

function readCss(): string {
  try {
    return readFileSync(connectorCssFile, "utf8");
  } catch {
    return "";
  }
}

/**
 * In local dev/test checkouts (never staging/production), lazily build `connector.css` if it has
 * not been generated yet so fresh checkouts don't crash before `pnpm run connector:css` is run.
 */
const DEPLOYED_ENV_VALUES = new Set(["production", "prod", "staging", "stage"]);

/**
 * Autobuild is a local dev/test shortcut, so it fails closed when any environment variable names a
 * deployed environment (the same values core's dev-loopback guard treats as deployed), not only
 * when PLATFORM_ENV does: a production process that declares itself through NODE_ENV or
 * NETWORK_ENV must fail on the missing stylesheet, not spawn the CSS build at import time.
 */
export function connectorCssAutobuildAllowed(env: Record<string, string | undefined> = process.env): boolean {
  if (env.CONNECTOR_CSS_AUTOBUILD === "0") return false;
  return ![env.PLATFORM_ENV, env.NETWORK_ENV, env.NODE_ENV]
    .some((value) => value !== undefined && DEPLOYED_ENV_VALUES.has(value.trim().toLowerCase()));
}

function ensureBuiltInDev(): void {
  if (!connectorCssAutobuildAllowed()) return;
  if (!existsSync(builder) || !existsSync(designBuilder) || !existsSync(designHelper)) return;
  const designTheme = resolve(repoRoot, "packages/design-system/generated/theme.css");
  if (!existsSync(designTheme)) {
    spawnSync(process.execPath, [designBuilder, "build"], { cwd: repoRoot, stdio: "pipe" });
  }
  spawnSync(process.execPath, ["--import", "tsx", builder], { cwd: repoRoot, stdio: "pipe" });
}

/**
 * Reads the built CSS. A missing or empty file stops the process: a connector page without its stylesheet must never be served.
 * @throws {Error} when the file is missing or empty and this process is not the build script.
 */
function read(): string {
  if (process.argv[1] && resolve(process.argv[1]) === builder) return "";
  let css = readCss();
  if (!css.trim()) {
    ensureBuiltInDev();
    css = readCss();
  }
  if (!css.trim()) throw new Error(`${fileURLToPath(connectorCssFile)} is missing or empty. Run \`pnpm run connector:css\` before the server starts.`);
  return css;
}

/** The CSS that each connector page inlines, read once at start. */
export const connectorCss = read();

/** The CSP `style-src` value: the hash of exactly the inlined CSS, so no other style can load. */
export const styleSource = connectorCss ? `'sha256-${createHash("sha256").update(connectorCss, "utf8").digest("base64")}'` : "'none'";
