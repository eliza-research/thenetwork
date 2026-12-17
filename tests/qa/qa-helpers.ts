import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  computeStoryFingerprint,
  recordQaReceipt,
} from "../../tools/vibestack/vibestack/qa/cache.ts";
import {
  attachQaProbes,
  defineStoryFlow,
  OVERFLOW_CHECK_SCRIPT,
  writeEvidenceBundle,
  type QaEvidenceBundle,
  type QaOverflowFinding,
  type QaPageLike,
  type QaProbeHandle,
  type QaProbeOptions,
  type StoryFlow,
} from "../../tools/vibestack/vibestack/qa/evidence.ts";
import { discoverStories, findStories, slugifyStory } from "../../tools/vibestack/vibestack/qa/stories.ts";
import { discoverMonorepoStories, getRepoDefaultBranch } from "../../scripts/vibestack-qa.ts";

import {
  installOfflineFirewall,
  isLoopbackOrLocalUrl,
  type OfflineFirewallBlockedRequest,
  type OfflineFirewallContextLike,
  type OfflineFirewallHandle,
  type OfflineFirewallRouteLike,
} from "./offline-firewall.ts";

export {
  attachQaProbes,
  computeStoryFingerprint,
  defineStoryFlow,
  discoverStories,
  findStories,
  installOfflineFirewall,
  isLoopbackOrLocalUrl,
  OVERFLOW_CHECK_SCRIPT,
  recordQaReceipt,
  slugifyStory,
  writeEvidenceBundle,
};

export type {
  OfflineFirewallBlockedRequest,
  OfflineFirewallContextLike,
  OfflineFirewallHandle,
  OfflineFirewallRouteLike,
  QaEvidenceBundle,
  QaOverflowFinding,
  QaPageLike,
  QaProbeHandle,
  QaProbeOptions,
  StoryFlow,
};

export const QA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const QA_SCREENSHOT_DIR =
  process.env.QA_SCREENSHOT_DIR ||
  process.env.QA_EVIDENCE_DIR ||
  resolve(QA_ROOT, ".cache/qa/screenshots");

export interface PwLocator {
  first(): PwLocator;
  last(): PwLocator;
  nth(index: number): PwLocator;
  filter(opts: { hasText?: string | RegExp; has?: PwLocator }): PwLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  isChecked(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
  click(opts?: { timeout?: number; force?: boolean }): Promise<void>;
  check(opts?: { timeout?: number }): Promise<void>;
  uncheck(opts?: { timeout?: number }): Promise<void>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(value: string): Promise<string[]>;
  textContent(): Promise<string | null>;
  waitFor(opts?: { state?: "visible" | "hidden" | "attached"; timeout?: number }): Promise<void>;
  locator(selector: string): PwLocator;
  getByRole(role: string, opts?: { name?: string | RegExp; exact?: boolean }): PwLocator;
  getByLabel(label: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  getByText(text: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  ariaSnapshot?(): Promise<string>;
}

export interface PwResponseLike {
  url(): string;
  status(): number;
  ok(): boolean;
  headers(): Record<string, string>;
  json(): Promise<unknown>;
  request(): { method(): string; postData?(): string | null; postDataJSON?(): unknown };
}

export interface PwPage extends QaPageLike {
  url(): string;
  goto(url: string, opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  reload(opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  setDefaultTimeout(timeout: number): void;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<Buffer>;
  locator(selector: string): PwLocator;
  getByRole(role: string, opts?: { name?: string | RegExp; exact?: boolean }): PwLocator;
  getByLabel(label: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  getByPlaceholder(placeholder: string | RegExp): PwLocator;
  getByText(text: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  evaluate<R = unknown>(fn: string | ((...args: unknown[]) => R), ...args: unknown[]): Promise<R>;
  waitForResponse(
    predicate: string | ((res: PwResponseLike) => boolean),
    opts?: { timeout?: number },
  ): Promise<PwResponseLike>;
  waitForTimeout(ms: number): Promise<void>;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  close(): Promise<void>;
}

export interface PwContext extends OfflineFirewallContextLike {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}

export interface PwBrowser {
  newContext(opts?: {
    viewport?: { width: number; height: number };
    colorScheme?: "light" | "dark";
    extraHTTPHeaders?: Record<string, string>;
  }): Promise<PwContext>;
  close(): Promise<void>;
}

export interface PwModule {
  chromium: {
    launch(opts?: { headless?: boolean }): Promise<PwBrowser>;
    executablePath?(): string;
  };
}

function resolvePlaywrightEntry(): string | null {
  try {
    return createRequire(import.meta.url).resolve("playwright");
  } catch {
    for (const candidate of [
      resolve(QA_ROOT, "packages/ui/node_modules/playwright/index.mjs"),
      resolve(process.cwd(), "packages/ui/node_modules/playwright/index.mjs"),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
}

export function isQaPlaywrightAvailable(): boolean {
  return resolvePlaywrightEntry() !== null;
}

export async function loadQaPlaywright(): Promise<PwModule> {
  const entry = resolvePlaywrightEntry();
  if (!entry) throw new Error("Playwright not found in root or packages/ui/node_modules");
  return (await import(pathToFileURL(entry).href)) as PwModule;
}

export async function ensureScreenshotDir(): Promise<string> {
  await mkdir(QA_SCREENSHOT_DIR, { recursive: true });
  return QA_SCREENSHOT_DIR;
}

export function storySlugFromCitation(citation: string): string {
  const match = /^([^,]+),\s*"(.+)"$/.exec(citation.trim());
  if (!match) return slugifyStory("spec/qa.md", citation);
  return slugifyStory(match[1]!, match[2]!);
}

export async function checkViewportOverflow(page: PwPage): Promise<QaOverflowFinding[]> {
  const findings = await page.evaluate<QaOverflowFinding[]>(OVERFLOW_CHECK_SCRIPT);
  if (!Array.isArray(findings)) return [];
  return findings.filter((item) => item.kind === "document-overflow" || item.kind === "element-overflow");
}

/**
 * Whether an overflow finding is ignored. A caller-supplied pattern with the
 * global or sticky flag carries `lastIndex` between `test` calls, so the same
 * selector would alternate between ignored and reported; reset it around
 * every test so each finding is judged from the start of the selector.
 */
export function isIgnoredOverflowFinding(
  finding: QaOverflowFinding,
  ignoreOverflowPatterns?: readonly RegExp[],
): boolean {
  if (finding.kind === "document-overflow") return false;
  if (finding.selector === "a.skip-link") return true;
  return Boolean(ignoreOverflowPatterns?.some((re) => {
    re.lastIndex = 0;
    const matched = re.test(finding.selector);
    re.lastIndex = 0;
    return matched;
  }));
}

export async function runBrowserStoryFlow<TContext>(
  flow: StoryFlow<TContext>,
  context: TContext,
  options: {
    page: PwPage;
    probeOptions?: QaProbeOptions;
    emulatorOrigins?: readonly string[];
    screenshotPath?: string;
    strictClippedText?: boolean;
    ignoreOverflowPatterns?: readonly RegExp[];
  },
): Promise<QaEvidenceBundle> {
  const probes = attachQaProbes(options.page, options.probeOptions);
  let thrownError: unknown = undefined;
  try {
    await flow.run(context);
  } catch (err) {
    thrownError = err;
  }

  const bundle = await probes.collect({
    storyId: flow.stories[0],
    checkOverflow: true,
    captureAriaSnapshot: false,
    screenshotPath: options.screenshotPath,
    emulatorOrigins: options.emulatorOrigins,
    notes: thrownError ? [thrownError instanceof Error ? thrownError.message : String(thrownError)] : undefined,
  });
  probes.detach();

  const isIgnoredOverflow = (f: QaOverflowFinding): boolean =>
    isIgnoredOverflowFinding(f, options.ignoreOverflowPatterns);

  const layoutOverflows = options.strictClippedText
    ? bundle.overflowFindings.filter((f) => !isIgnoredOverflow(f))
    : bundle.overflowFindings.filter((f) => f.kind !== "clipped-text" && !isIgnoredOverflow(f));

  const hasProbeFailure =
    bundle.consoleErrors.length > 0 ||
    bundle.pageErrors.length > 0 ||
    bundle.failedRequests.length > 0 ||
    layoutOverflows.length > 0;

  if (thrownError || hasProbeFailure) {
    const failedBundle: QaEvidenceBundle = {
      ...bundle,
      status: "fail",
      overflowFindings: layoutOverflows,
    };
    for (const citation of flow.stories) {
      writeEvidenceBundle(QA_ROOT, storySlugFromCitation(citation), {
        ...failedBundle,
        storyId: citation,
      });
    }
    if (thrownError) throw thrownError;
    throw new Error(
      `QA probes failed for ${flow.id}: console=${bundle.consoleErrors.length}, page=${bundle.pageErrors.length}, http=${bundle.failedRequests.length}, overflow=${layoutOverflows.length}`,
    );
  }

  return bundle;
}

export function stampStoryReceipts(citations: readonly string[], note: string): number {
  const stories = discoverMonorepoStories(QA_ROOT);
  const branch = getRepoDefaultBranch(QA_ROOT);
  let count = 0;
  for (const citation of citations) {
    const matched = findStories(stories, citation);
    if (matched.length !== 1) continue;
    const story = matched[0]!;
    const fp = computeStoryFingerprint(QA_ROOT, story);
    recordQaReceipt(QA_ROOT, {
      storyId: story.id,
      fingerprint: fp.fingerprint,
      status: "pass",
      testFiles: story.testFiles,
      note,
      branch,
    });
    count += 1;
  }
  return count;
}
