import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
export {
  installOfflineFirewall,
  isLoopbackOrLocalUrl,
  type OfflineFirewallBlockedRequest,
  type OfflineFirewallContextLike,
  type OfflineFirewallHandle,
  type OfflineFirewallRouteLike,
} from "../../qa/offline-firewall.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../../..");

export interface QaConsoleError {
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface QaFailedRequest {
  url: string;
  status: number;
  statusText?: string;
  method?: string;
  resourceType?: string;
}

export interface QaOverflowFinding {
  kind: "document-overflow" | "element-overflow" | "clipped-text";
  selector: string;
  text?: string;
  overflowPx: number;
  scrollWidth?: number;
  clientWidth?: number;
  scrollHeight?: number;
  clientHeight?: number;
}

export interface QaEvidenceBundle {
  storyId: string;
  status: "pass" | "fail";
  timestamp: string;
  url?: string;
  consoleErrors: QaConsoleError[];
  pageErrors: string[];
  failedRequests: QaFailedRequest[];
  overflowFindings: QaOverflowFinding[];
  ariaSnapshot?: string;
  emulatorRequests?: Array<{ origin: string; requests: unknown[]; error?: string }>;
  screenshotPath?: string;
  notes?: string[];
}

export interface QaProbeOptions {
  minErrorStatus?: number;
  ignoreUrlPatterns?: readonly (string | RegExp)[];
  ignoreConsolePatterns?: readonly (string | RegExp)[];
  fetchImpl?: typeof fetch;
}

export interface QaCollectOptions {
  storyId?: string;
  status?: "pass" | "fail";
  checkOverflow?: boolean;
  captureAriaSnapshot?: boolean;
  screenshotPath?: string;
  emulatorOrigins?: readonly string[];
  notes?: readonly string[];
}

export interface QaProbeHandle {
  readonly consoleErrors: readonly QaConsoleError[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly QaFailedRequest[];
  reset(): void;
  collect(options?: QaCollectOptions): Promise<QaEvidenceBundle>;
  detach(): void;
}

export interface QaPageLike {
  url?(): string;
  on(event: "pageerror", listener: (error: Error) => void): unknown;
  on(event: "console", listener: (message: { type(): string; text(): string; location?(): { url?: string; lineNumber?: number; columnNumber?: number } }) => void): unknown;
  on(event: "response", listener: (response: { url(): string; status(): number; statusText?(): string; request?(): { method?(): string; resourceType?(): string } }) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  evaluate?<R = unknown>(fn: string | ((...args: unknown[]) => R), ...args: unknown[]): Promise<R>;
  screenshot?(options?: { path?: string; fullPage?: boolean }): Promise<unknown>;
  locator?(selector: string): { ariaSnapshot?(): Promise<string> };
}

interface VibestackEvidenceModule {
  attachQaProbes(page: QaPageLike, options?: QaProbeOptions): QaProbeHandle;
  writeEvidenceBundle(root: string, storySlug: string, bundle: QaEvidenceBundle): { evidenceDir: string; summaryPath: string; bundle: QaEvidenceBundle };
  OVERFLOW_CHECK_SCRIPT: string;
}

// Load vendored vibestack/qa/evidence.ts dynamically so root `tsc --noEmit -p .` does not pull
// `tools/vibestack`'s separate dependency graph (`@informalsystems/quint`, `vibelang`) when
// `tools/vibestack/node_modules` is not installed.
const evidenceModuleUrl = pathToFileURL(resolve(REPO_ROOT, "tools/vibestack/vibestack/qa/evidence.ts")).href;
const evidenceMod = (await import(evidenceModuleUrl)) as VibestackEvidenceModule;

export const attachQaProbes = evidenceMod.attachQaProbes;
export const writeEvidenceBundle = evidenceMod.writeEvidenceBundle;
export const OVERFLOW_CHECK_SCRIPT = evidenceMod.OVERFLOW_CHECK_SCRIPT;

export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const VIEWPORTS = [
  { name: "desktop", ...DESKTOP_VIEWPORT },
  { name: "mobile", ...MOBILE_VIEWPORT },
] as const;
export const COLOR_SCHEMES = ["light", "dark"] as const;

export interface PlaywrightLocatorLike {
  waitFor(options?: { state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number }): Promise<void>;
  click(options?: { timeout?: number; force?: boolean }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  check(options?: { timeout?: number }): Promise<void>;
  selectOption(value: string): Promise<string[]>;
  focus(): Promise<void>;
  first(): PlaywrightLocatorLike;
  nth(index: number): PlaywrightLocatorLike;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  isChecked(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  textContent(): Promise<string | null>;
  inputValue(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  ariaSnapshot(): Promise<string>;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  locator(selector: string): PlaywrightLocatorLike;
}

export interface PlaywrightPageLike extends QaPageLike {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<{ status(): number } | null>;
  reload(options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<{ status(): number } | null>;
  setViewportSize(viewport: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme?: "light" | "dark" | null }): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  title(): Promise<string>;
  url(): string;
  content(): Promise<string>;
  waitForLoadState(state?: "load" | "domcontentloaded" | "networkidle", options?: { timeout?: number }): Promise<void>;
  waitForResponse(
    predicate: string | ((res: { url(): string; status(): number; ok(): boolean; request(): { method(): string } }) => boolean),
    options?: { timeout?: number },
  ): Promise<{ status(): number; url(): string; ok(): boolean; headers(): Record<string, string>; json(): Promise<unknown> }>;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  locator(selector: string): PlaywrightLocatorLike;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  clock: {
    setFixedTime(time: Date | number | string): Promise<void>;
  };
  route(
    url: string | RegExp,
    handler: (route: { request(): { url(): string; method(): string }; continue(): Promise<void>; abort(): Promise<void>; fulfill(opts: { status: number; headers?: Record<string, string>; body?: string }): Promise<void> }) => Promise<void> | void,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  route(
    url: string | RegExp,
    handler: (route: { request(): { url(): string; method(): string }; continue(): Promise<void>; abort(): Promise<void> }) => Promise<void> | void,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: { userAgent?: string; viewport?: { width: number; height: number }; colorScheme?: "light" | "dark" }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export function resolveQaPlaywrightModule(): string | undefined {
  if (process.env.PLAYWRIGHT_MODULE && existsSync(process.env.PLAYWRIGHT_MODULE)) {
    return process.env.PLAYWRIGHT_MODULE;
  }
  const candidates = [
    resolve(REPO_ROOT, "packages/ui/node_modules/playwright/index.mjs"),
    resolve(REPO_ROOT, "node_modules/playwright/index.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function launchQaBrowser(): Promise<PlaywrightBrowserLike> {
  const modPath = resolveQaPlaywrightModule();
  if (!modPath) {
    throw new Error("Playwright module not found; run `pnpm install --frozen-lockfile`");
  }
  const pw = (await import(modPath)) as {
    chromium: {
      launch(opts?: { headless?: boolean; args?: string[] }): Promise<PlaywrightBrowserLike>;
    };
  };
  return pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
}

export interface AuditPageOptions {
  page: PlaywrightPageLike;
  probes: QaProbeHandle;
  storyId: string;
  storySlug: string;
  notes?: string[];
  emulatorOrigins?: string[];
  /** Allow horizontal element/document overflow findings to be filtered if explicitly expected. */
  allowClippedText?: boolean;
}

/**
 * Collect runtime, network, overflow, and ARIA probes for the current page state.
 * Writes a redacted failure evidence bundle under `.cache/qa/evidence/<storySlug>/summary.json`
 * whenever any runtime error, failed request, or horizontal overflow is detected.
 */
export async function auditPageState(opts: AuditPageOptions): Promise<{
  bundle: QaEvidenceBundle;
  horizontalOverflows: QaOverflowFinding[];
  clippedTextFindings: QaOverflowFinding[];
}> {
  const bundle = await opts.probes.collect({
    storyId: opts.storyId,
    checkOverflow: true,
    captureAriaSnapshot: true,
    ...(opts.emulatorOrigins?.length ? { emulatorOrigins: opts.emulatorOrigins } : {}),
    ...(opts.notes?.length ? { notes: opts.notes } : {}),
  });

  const horizontalOverflows = bundle.overflowFindings.filter(
    (f) => f.kind === "document-overflow" || f.kind === "element-overflow",
  );
  const clippedTextFindings = bundle.overflowFindings.filter((f) => f.kind === "clipped-text");

  const hasProblem =
    bundle.consoleErrors.length > 0
    || bundle.pageErrors.length > 0
    || bundle.failedRequests.length > 0
    || horizontalOverflows.length > 0
    || (!opts.allowClippedText && clippedTextFindings.length > 0);

  if (hasProblem) {
    writeEvidenceBundle(REPO_ROOT, opts.storySlug, {
      ...bundle,
      status: "fail",
    });
  }

  return { bundle, horizontalOverflows, clippedTextFindings };
}
