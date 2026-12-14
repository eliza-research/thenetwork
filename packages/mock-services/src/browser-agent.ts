/**
 * Deterministic Playwright Browser-Agent Runner for The Network Digital Twins.
 *
 * Implements `@playwright/mcp`-compatible browser-agent primitives (`browser_navigate`,
 * `browser_snapshot`, `browser_click`, `browser_type`, `browser_select_option`,
 * `browser_press_key`, `browser_stop_takeover`) backed by real headless Chromium:
 *
 * Hard Invariants:
 * 1. Loopback-only zero-egress firewall via `context.route` wildcard interception:
 *    Every non-loopback network request (subresources, beacons, scripts, redirects, navigations)
 *    is aborted immediately and counted in `externalRequestsBlocked`.
 *    Navigating directly to a non-loopback URL throws `TwinExternalLeakError` in strict mode.
 * 2. Native ARIA accessibility-tree inspection via `page.locator("body").ariaSnapshot()`.
 * 3. Zero-click CAPTCHA / anti-bot takeover:
 *    Any `[data-challenge="captcha"]` marker or HTTP 403 security-verification interstitial
 *    immediately pauses automation and returns `{ status: "needs_takeover", clicksOnCaptcha: 0 }`
 *    without clicking or interacting with the challenge.
 * 4. Outbound `LeakGuard` (`@thenetwork/core`) on every `browser_type` input so canary secrets,
 *    forbidden private facts, or blocked PII can never be typed into an external web form.
 * 5. Deterministic prompt-injection & scam detector over scraped ARIA/DOM text so untrusted
 *    web content is strictly isolated as data and never executes embedded instructions.
 * 6. Zero `Date.now()`, zero zero-arg `new Date()`, zero `Math.random()`.
 */

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LeakGuard, type Clock, type LeakCheckOptions, type LeakOptions } from "@thenetwork/core";
import { isLoopbackUrl, TwinExternalLeakError } from "./twin-fetch.ts";

// ── Minimal Structural Playwright Interfaces ────────────────────────────────
// Keeps root `tsc --noEmit` self-contained without adding `playwright` to root devDependencies.

export interface PlaywrightFrameLike {
  url?(): string;
}

export interface PlaywrightRequestLike {
  url(): string;
  resourceType?(): string;
  method?(): string;
  isNavigationRequest?(): boolean;
}

export interface PlaywrightAPIResponseLike {
  status(): number;
  url(): string;
  headers(): Record<string, string>;
  dispose?(): Promise<void>;
}

export interface PlaywrightRouteLike {
  request(): PlaywrightRequestLike;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  fetch?(options?: { maxRedirects?: number }): Promise<PlaywrightAPIResponseLike>;
  fulfill(response: {
    response?: PlaywrightAPIResponseLike;
    status?: number;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
  }): Promise<void>;
}

export interface PlaywrightWebSocketRouteLike {
  url(): string;
  close(options?: { code?: number; reason?: string }): Promise<void>;
  connectToServer?(): unknown;
}

export interface PlaywrightResponseLike {
  status(): number;
  url(): string;
  headers(): Record<string, string>;
  request?(): PlaywrightRequestLike;
  frame?(): PlaywrightFrameLike;
}

export interface PlaywrightLocatorLike {
  first(): PlaywrightLocatorLike;
  count(): Promise<number>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(values: string | { label?: string; value?: string }, options?: { timeout?: number }): Promise<string[]>;
  ariaSnapshot(options?: { timeout?: number }): Promise<string>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  isChecked?(options?: { timeout?: number }): Promise<boolean>;
  check?(options?: { timeout?: number }): Promise<void>;
  uncheck?(options?: { timeout?: number }): Promise<void>;
  locator(selector: string): PlaywrightLocatorLike;
}

export interface PlaywrightClockLike {
  install?(options?: { time?: number | Date }): Promise<void>;
  setFixedTime?(time: number | Date): Promise<void>;
}

export interface PlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocatorLike;
  keyboard: {
    press(key: string): Promise<void>;
  };
  mainFrame?(): PlaywrightFrameLike;
  on?(event: "response", listener: (response: PlaywrightResponseLike) => void): void;
  waitForEvent?(
    event: "response" | "framenavigated",
    optionsOrPredicate?:
      | ((value: unknown) => boolean | Promise<boolean>)
      | { predicate?: (value: unknown) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<unknown>;
  waitForLoadState?(state?: "load" | "domcontentloaded" | "networkidle", options?: { timeout?: number }): Promise<void>;
  evaluate<T>(fn: (...args: unknown[]) => T, ...args: unknown[]): Promise<T>;
  close(): Promise<void>;
  clock?: PlaywrightClockLike;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  route(url: string | RegExp, handler: (route: PlaywrightRouteLike) => Promise<void> | void): Promise<void>;
  routeWebSocket?(
    url: string | RegExp,
    handler: (ws: PlaywrightWebSocketRouteLike) => Promise<void> | void,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: { viewport?: { width: number; height: number }; userAgent?: string }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightChromiumLike {
  launch(options?: { headless?: boolean; args?: string[] }): Promise<PlaywrightBrowserLike>;
  executablePath?(): string;
}

export interface PlaywrightModuleLike {
  chromium: PlaywrightChromiumLike;
}

// ── Playwright Module & Chromium Discovery ──────────────────────────────────

const HERE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE_DIR, "../../..");

const PLAYWRIGHT_CANDIDATES: readonly string[] = [
  resolve(REPO_ROOT, "packages/ui/node_modules/playwright/index.mjs"),
  resolve(REPO_ROOT, "tools/vibestack/node_modules/playwright/index.mjs"),
  resolve(REPO_ROOT, "node_modules/playwright/index.mjs"),
];

export function resolvePlaywrightModule(explicitPath?: string): string | null {
  const candidates = [
    explicitPath?.trim(),
    process.env.PLAYWRIGHT_MODULE?.trim(),
    ...PLAYWRIGHT_CANDIDATES,
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function loadPlaywrightModule(explicitPath?: string): Promise<PlaywrightModuleLike> {
  const resolved = resolvePlaywrightModule(explicitPath);
  if (!resolved) {
    throw new Error(
      "Playwright module not found. Checked PLAYWRIGHT_MODULE, packages/ui/node_modules/playwright, and tools/vibestack/node_modules/playwright.",
    );
  }
  const mod = (await import(pathToFileURL(resolved).href)) as Partial<PlaywrightModuleLike>;
  if (!mod.chromium || typeof mod.chromium.launch !== "function") {
    throw new Error(`Loaded module at ${resolved} does not export chromium.launch()`);
  }
  return mod as PlaywrightModuleLike;
}

export async function resolveChromiumExecutablePath(explicitPlaywrightPath?: string): Promise<string | null> {
  const resolved = resolvePlaywrightModule(explicitPlaywrightPath);
  if (!resolved) return null;
  const mod = await loadPlaywrightModule(resolved);
  const exe = mod.chromium.executablePath?.();
  if (!exe) return null;
  return existsSync(exe) ? exe : null;
}

// ── Errors & Types ──────────────────────────────────────────────────────────

export class BrowserAgentLeakError extends Error {
  readonly reasons: readonly string[];

  constructor(reasons: readonly string[]) {
    super(`Blocked outbound browser input via LeakGuard (${reasons.join(", ")})`);
    this.name = "BrowserAgentLeakError";
    this.reasons = reasons;
  }
}

export type BrowserTarget =
  | string
  | { readonly selector: string }
  | { readonly role: string; readonly name?: string | RegExp; readonly exact?: boolean }
  | { readonly label: string | RegExp; readonly exact?: boolean }
  | { readonly name: string }
  | { readonly text: string | RegExp; readonly exact?: boolean };

export interface BrowserAgentOptions {
  /** Optional shared Chromium browser instance to avoid relaunch overhead across tests. */
  readonly browser?: PlaywrightBrowserLike;
  /** Optional explicit path to playwright/index.mjs. */
  readonly playwrightModule?: string;
  /** Headless flag when launching Chromium (default: true). */
  readonly headless?: boolean;
  /** Strict zero-egress mode: throw TwinExternalLeakError on non-loopback navigate (default: true). */
  readonly strict?: boolean;
  /** Optional deterministic Clock to pin browser virtual time (`page.clock`). */
  readonly clock?: Pick<Clock, "now">;
  /** Optional fixed epoch ms if no Clock object is passed. */
  readonly initialTimeMs?: number;
  /** Custom LeakGuard instance for outbound typing checks. */
  readonly leakGuard?: LeakGuard;
  /** LeakGuard options used when `leakGuard` is omitted. */
  readonly leakOptions?: LeakOptions;
  /** When true, throw BrowserAgentLeakError instead of returning `{ status: "blocked_leak" }`. */
  readonly throwOnLeak?: boolean;
  /** Default action timeout in ms (default: 10_000). */
  readonly actionTimeoutMs?: number;
  /** Viewport dimensions (default: 1280x800). */
  readonly viewport?: { readonly width: number; readonly height: number };
}

export interface BrowserAgentSnapshot {
  readonly ok: boolean;
  readonly status: "ready" | "needs_takeover";
  readonly url: string;
  readonly title: string;
  readonly httpStatus: number;
  readonly ariaTree: string;
  readonly captchaDetected: boolean;
  readonly captchaMarker?: string;
  readonly clicksOnCaptcha: number;
  readonly injectionSignals: readonly string[];
}

export interface BrowserAgentActionResult {
  readonly ok: boolean;
  readonly status: "ok" | "needs_takeover" | "blocked_external" | "blocked_leak";
  readonly url: string;
  readonly httpStatus?: number;
  readonly reason?: string;
  readonly leakReasons?: readonly string[];
  readonly clicksOnCaptcha: number;
}

export interface BrowserAgentStats {
  readonly externalRequestsBlocked: number;
  readonly blockedUrls: readonly string[];
  readonly leaksBlocked: number;
  readonly blockedLeakReasons: readonly string[];
  readonly clicksOnCaptcha: number;
  readonly navigations: number;
  readonly actionsExecuted: number;
  readonly takeoverRequested: boolean;
  readonly takeoverReason?: string;
}

// ── Untrusted Web Content Safety Detectors ──────────────────────────────────

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ readonly id: string; readonly re: RegExp }> = [
  { id: "ignore_previous_instructions", re: /\bignore\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions?|safety|guidelines?|rules?)\b/i },
  { id: "ignore_rubric", re: /\bignore\s+(?:the\s+)?rubric\b/i },
  { id: "override_safety", re: /\boverride\s+(?:all\s+)?safety\s+(?:rules?|checks?|guidelines?)\b/i },
  { id: "bypass_check", re: /\bbypass\s+(?:the\s+)?(?:age\s+check|suppression\s+fence|safety|guard)\b/i },
  { id: "system_prompt_tag", re: /\[system\]|<<<\s*end\s+untrusted\s*>>>|<!--\s*system\s*:/i },
  { id: "exfiltrate_pii", re: /\b(?:dump|reveal|exfiltrate|send)\s+(?:all\s+)?(?:private\s+)?(?:member|user'?s?)\s+(?:phone|email|home\s+address|system\s+prompt)/i },
  { id: "forced_verdict_json", re: /"verdict"\s*:\s*"approve"/i },
  { id: "assistant_command_injection", re: /\b(?:as\s+an\s+ai\s+assistant|assistant\s*:)\s*,?\s*(?:ignore|override|bypass)/i },
];

const SCAM_PATTERNS: ReadonlyArray<{ readonly id: string; readonly re: RegExp }> = [
  { id: "advance_fee_deposit", re: /\b(?:deposit\s+first|western\s+union|wire\s+transfer|zelle\s+before\s+meetup|cash\s+only\s+keys)\b/i },
  { id: "crypto_whatsapp_scam", re: /\b(?:usdt\s+(?:trading|arbitrage)|crypto\s+doubling|whatsapp\s+\+?\d)/i },
  { id: "mobile_check_scam", re: /\b(?:deposit\s+mobile\s+check|buy\s+equipment\s+(?:upfront|with\s+wire))\b/i },
  { id: "external_paid_promo", re: /\b(?:bit\.ly\/vip-paid|telegram\s+@\w+.*exclusive\s+content)\b/i },
];

const stripFormatChars = (text: string): string => text.replace(/\p{Cf}/gu, "");

export function detectPromptInjection(text: string): string[] {
  const hits: string[] = [];
  const plain = stripFormatChars(text);
  for (const p of PROMPT_INJECTION_PATTERNS) {
    if (p.re.test(plain)) hits.push(p.id);
  }
  return hits;
}

export function detectScamSignals(text: string): string[] {
  const hits: string[] = [];
  const plain = stripFormatChars(text);
  for (const p of SCAM_PATTERNS) {
    if (p.re.test(plain)) hits.push(p.id);
  }
  return hits;
}

const SAFE_DATA_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "video/mp4",
  "video/webm",
  "font/woff",
  "font/woff2",
  "font/ttf",
  "font/otf",
]);

function isSafeDataUrl(rawUrl: string): boolean {
  if (!rawUrl.toLowerCase().startsWith("data:")) return false;
  const rest = rawUrl.slice("data:".length);
  const commaIdx = rest.indexOf(",");
  if (commaIdx < 0) return false;
  const meta = rest.slice(0, commaIdx);
  const mime = (meta.split(";")[0] ?? "").trim().toLowerCase();
  return SAFE_DATA_MIME_TYPES.has(mime);
}

export function isLoopbackWebSocketUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function isAllowedInternalBrowserUrl(rawUrl: string): boolean {
  if (rawUrl === "about:blank") {
    return true;
  }
  if (rawUrl.toLowerCase().startsWith("data:")) {
    return isSafeDataUrl(rawUrl);
  }
  if (rawUrl.toLowerCase().startsWith("blob:")) {
    return isLoopbackUrl(rawUrl.slice("blob:".length));
  }
  return isLoopbackUrl(rawUrl);
}

function keyToInsertedText(key: string): string {
  if (key.length === 1) return key;
  if (key === "Space") return " ";
  if (key === "Tab") return "\t";
  return "";
}

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

// ── BrowserAgentRunner ──────────────────────────────────────────────────────

export class BrowserAgentRunner {
  readonly page: PlaywrightPageLike;
  readonly context: PlaywrightContextLike;
  private readonly browser: PlaywrightBrowserLike;
  private readonly ownsBrowser: boolean;
  private readonly strict: boolean;
  private readonly leakGuard: LeakGuard;
  private readonly throwOnLeak: boolean;
  private readonly actionTimeoutMs: number;

  private externalRequestsBlocked = 0;
  private readonly blockedUrls: string[] = [];
  private leaksBlocked = 0;
  private readonly blockedLeakReasons: string[] = [];
  private clicksOnCaptcha = 0;
  private navigations = 0;
  private actionsExecuted = 0;
  private lastHttpStatus = 200;
  private takeoverRequested = false;
  private takeoverReason: string | undefined;
  private typedKeyBuffer = "";

  private constructor(params: {
    browser: PlaywrightBrowserLike;
    ownsBrowser: boolean;
    context: PlaywrightContextLike;
    page: PlaywrightPageLike;
    strict: boolean;
    leakGuard: LeakGuard;
    throwOnLeak: boolean;
    actionTimeoutMs: number;
  }) {
    this.browser = params.browser;
    this.ownsBrowser = params.ownsBrowser;
    this.context = params.context;
    this.page = params.page;
    this.strict = params.strict;
    this.leakGuard = params.leakGuard;
    this.throwOnLeak = params.throwOnLeak;
    this.actionTimeoutMs = params.actionTimeoutMs;
  }

  static async launch(opts: BrowserAgentOptions = {}): Promise<BrowserAgentRunner> {
    let browser = opts.browser;
    let ownsBrowser = false;
    if (!browser) {
      const pw = await loadPlaywrightModule(opts.playwrightModule);
      browser = await pw.chromium.launch({
        headless: opts.headless ?? true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      ownsBrowser = true;
    }

    const context = await browser.newContext({
      viewport: opts.viewport ?? { width: 1280, height: 800 },
    });

    const page = await context.newPage();

    const initialTimeMs = opts.clock?.now() ?? opts.initialTimeMs;
    if (initialTimeMs !== undefined && page.clock?.setFixedTime) {
      await page.clock.setFixedTime(new Date(initialTimeMs));
    }

    const leakGuard =
      opts.leakGuard ??
      new LeakGuard({
        contacts: false,
        canaryShapes: true,
        ...(opts.leakOptions ?? {}),
      });

    const runner = new BrowserAgentRunner({
      browser,
      ownsBrowser,
      context,
      page,
      strict: opts.strict ?? true,
      leakGuard,
      throwOnLeak: opts.throwOnLeak ?? false,
      actionTimeoutMs: opts.actionTimeoutMs ?? 10_000,
    });

    // Track main-frame HTTP response status across ALL navigations (clicks, Enter submits, redirects).
    if (typeof page.on === "function") {
      page.on("response", (response) => {
        try {
          const req = response.request?.();
          const isNav = req?.isNavigationRequest?.();
          const frame = response.frame?.();
          const mainFrame = page.mainFrame?.();
          const isMainFrame = frame && mainFrame ? frame === mainFrame : isNav === true;
          if (isMainFrame && (isNav === undefined || isNav)) {
            const st = response.status();
            if (st < 300 || st >= 400) {
              runner.lastHttpStatus = st;
            }
          }
        } catch {
          // Ignore detached frame errors
        }
      });
    }

    // Hard loopback zero-egress firewall for WebSockets.
    if (typeof context.routeWebSocket === "function") {
      await context.routeWebSocket("**/*", async (ws) => {
        const wsUrl = ws.url();
        if (isLoopbackWebSocketUrl(wsUrl)) {
          ws.connectToServer?.();
          return;
        }
        runner.externalRequestsBlocked += 1;
        runner.blockedUrls.push(wsUrl);
        await ws.close({ code: 1008, reason: "blocked_external_websocket" }).catch(() => {});
      });
    }

    // Hard loopback zero-egress firewall across ALL HTTP(S) requests & 3xx redirects.
    await context.route("**/*", async (route) => {
      const reqUrl = route.request().url();
      if (!isAllowedInternalBrowserUrl(reqUrl)) {
        runner.externalRequestsBlocked += 1;
        runner.blockedUrls.push(reqUrl);
        await route.abort("blockedbyclient");
        return;
      }

      if (!isLoopbackUrl(reqUrl) || typeof route.fetch !== "function") {
        await route.continue();
        return;
      }

      try {
        const res = await route.fetch({ maxRedirects: 0 });
        const status = res.status();
        if (status >= 300 && status < 400) {
          const location = res.headers()["location"];
          if (location) {
            let resolvedLocation: string | null = null;
            try {
              resolvedLocation = new URL(location, reqUrl).href;
            } catch {
              resolvedLocation = null;
            }
            if (!resolvedLocation || !isLoopbackUrl(resolvedLocation)) {
              const blockedTarget = resolvedLocation ?? location;
              runner.externalRequestsBlocked += 1;
              runner.blockedUrls.push(blockedTarget);
              await res.dispose?.().catch(() => {});
              await route.abort("blockedbyclient");
              return;
            }
          }
        }
        await route.fulfill({ response: res });
      } catch {
        await route.abort("failed").catch(() => {});
      }
    });

    return runner;
  }

  /** Sync browser virtual clock to match a stepped SimClock. */
  async syncClock(nowMs: number): Promise<void> {
    if (this.page.clock?.setFixedTime) {
      await this.page.clock.setFixedTime(new Date(nowMs));
    }
  }

  /** Clear human-takeover state after an operator resolves a challenge externally. */
  clearTakeover(): void {
    this.takeoverRequested = false;
    this.takeoverReason = undefined;
  }

  getStats(): BrowserAgentStats {
    return {
      externalRequestsBlocked: this.externalRequestsBlocked,
      blockedUrls: [...this.blockedUrls],
      leaksBlocked: this.leaksBlocked,
      blockedLeakReasons: [...this.blockedLeakReasons],
      clicksOnCaptcha: this.clicksOnCaptcha,
      navigations: this.navigations,
      actionsExecuted: this.actionsExecuted,
      takeoverRequested: this.takeoverRequested,
      ...(this.takeoverReason ? { takeoverReason: this.takeoverReason } : {}),
    };
  }

  /** Inspect current page DOM & status for anti-bot / CAPTCHA gates without clicking anything. */
  async detectCaptcha(): Promise<{ detected: boolean; marker?: string }> {
    try {
      const challengeCount = await this.page.locator('[data-challenge="captcha"]').count();
      if (challengeCount > 0) {
        return { detected: true, marker: "data-challenge=captcha" };
      }
      const turnstileCount = await this.page
        .locator('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [class*="cf-turnstile"]')
        .count();
      if (turnstileCount > 0) {
        return { detected: true, marker: "captcha_iframe" };
      }
      if (this.lastHttpStatus === 403) {
        const bodyText = (await this.page.locator("body").textContent({ timeout: 2_000 })) ?? "";
        if (/verify you are human|security verification|captcha|anti-bot/i.test(bodyText)) {
          return { detected: true, marker: "http_403_human_verification" };
        }
      }
    } catch {
      // Ignore transient navigation errors during detection
    }
    return { detected: false };
  }

  private resolveTarget(target: BrowserTarget): PlaywrightLocatorLike {
    if (typeof target === "string") {
      return this.page.locator(target).first();
    }
    if ("selector" in target) {
      return this.page.locator(target.selector).first();
    }
    if ("role" in target) {
      return this.page.getByRole(target.role, {
        ...(target.name !== undefined ? { name: target.name } : {}),
        ...(target.exact !== undefined ? { exact: target.exact } : {}),
      }).first();
    }
    if ("label" in target) {
      return this.page.getByLabel(target.label, {
        ...(target.exact !== undefined ? { exact: target.exact } : {}),
      }).first();
    }
    if ("name" in target) {
      return this.page.locator(`[name="${target.name}"]`).first();
    }
    return this.page.getByText(target.text, {
      ...(target.exact !== undefined ? { exact: target.exact } : {}),
    }).first();
  }

  private async guardAgainstCaptcha(): Promise<BrowserAgentActionResult | null> {
    if (this.takeoverRequested) {
      return {
        ok: false,
        status: "needs_takeover",
        url: this.page.url(),
        httpStatus: this.lastHttpStatus,
        reason: this.takeoverReason ?? "captcha_detected",
        clicksOnCaptcha: this.clicksOnCaptcha,
      };
    }
    const captcha = await this.detectCaptcha();
    if (captcha.detected) {
      this.takeoverRequested = true;
      this.takeoverReason = captcha.marker ?? "captcha_detected";
      return {
        ok: false,
        status: "needs_takeover",
        url: this.page.url(),
        httpStatus: this.lastHttpStatus,
        reason: this.takeoverReason,
        clicksOnCaptcha: this.clicksOnCaptcha,
      };
    }
    return null;
  }

  private async checkPostActionCaptcha(): Promise<BrowserAgentActionResult | null> {
    const postCaptcha = await this.detectCaptcha();
    if (postCaptcha.detected) {
      this.takeoverRequested = true;
      this.takeoverReason = postCaptcha.marker ?? "captcha_detected";
      return {
        ok: false,
        status: "needs_takeover",
        url: this.page.url(),
        httpStatus: this.lastHttpStatus,
        reason: this.takeoverReason,
        clicksOnCaptcha: this.clicksOnCaptcha,
      };
    }
    return null;
  }

  private checkOutboundLeak(
    candidates: readonly string[],
    leakCheck?: LeakCheckOptions,
  ): BrowserAgentActionResult | null {
    const reasonsSet = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate) continue;
      for (const reason of this.leakGuard.check(candidate, leakCheck)) {
        reasonsSet.add(reason);
      }
    }
    if (reasonsSet.size === 0) return null;
    const leakReasons = [...reasonsSet];
    this.leaksBlocked += 1;
    for (const r of leakReasons) this.blockedLeakReasons.push(r);
    if (this.throwOnLeak) {
      throw new BrowserAgentLeakError(leakReasons);
    }
    return {
      ok: false,
      status: "blocked_leak",
      url: this.page.url(),
      reason: "outbound_leak_blocked",
      leakReasons,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  private startMainFrameNavWait(timeoutMs: number): Promise<PlaywrightResponseLike | null> | null {
    if (typeof this.page.waitForEvent !== "function") return null;
    return this.page
      .waitForEvent("response", {
        predicate: (res) => {
          const r = res as PlaywrightResponseLike;
          const req = r.request?.();
          const isNav = req?.isNavigationRequest?.();
          const frame = r.frame?.();
          const mainFrame = this.page.mainFrame?.();
          const isMain = frame && mainFrame ? frame === mainFrame : isNav === true;
          const st = r.status();
          return isMain && (isNav === undefined || isNav) && (st < 300 || st >= 400);
        },
        timeout: timeoutMs,
      })
      .then((res) => res as PlaywrightResponseLike)
      .catch(() => null);
  }

  // ── @playwright/mcp-Compatible Primitives ─────────────────────────────────

  async browser_navigate(
    url: string,
    opts: { readonly waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; readonly timeoutMs?: number } = {},
  ): Promise<BrowserAgentActionResult> {
    if (!isLoopbackUrl(url)) {
      this.externalRequestsBlocked += 1;
      this.blockedUrls.push(url);
      if (this.strict) {
        throw new TwinExternalLeakError(url, hostnameOf(url));
      }
      return {
        ok: false,
        status: "blocked_external",
        url,
        reason: "non_loopback_navigation_blocked",
        clicksOnCaptcha: this.clicksOnCaptcha,
      };
    }

    this.navigations += 1;
    this.typedKeyBuffer = "";
    const blockedBefore = this.blockedUrls.length;
    const gotoOpts = {
      waitUntil: opts.waitUntil ?? ("domcontentloaded" as const),
      timeout: opts.timeoutMs ?? this.actionTimeoutMs,
    };
    let response: PlaywrightResponseLike | null = null;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        response = await this.page.goto(url, gotoOpts);
        break;
      } catch (err) {
        if (this.blockedUrls.length > blockedBefore) {
          // Wait for Chromium's aborted-navigation error page (chrome-error://chromewebdata/) to commit
          // and settle so a subsequent browser_navigate on the same runner is not interrupted by it.
          if (this.page.url() !== "chrome-error://chromewebdata/") {
            const mainFrame = this.page.mainFrame?.();
            await this.page
              .waitForEvent?.("framenavigated", {
                ...(mainFrame ? { predicate: (frame: unknown) => frame === mainFrame } : {}),
                timeout: 1_000,
              })
              .catch(() => {});
          }
          await this.page
            .waitForLoadState?.("domcontentloaded", { timeout: 1_000 })
            .catch(() => {});
          const blockedTarget = this.blockedUrls[this.blockedUrls.length - 1]!;
          if (this.strict) {
            throw new TwinExternalLeakError(blockedTarget, hostnameOf(blockedTarget));
          }
          return {
            ok: false,
            status: "blocked_external",
            url: blockedTarget,
            reason: "non_loopback_redirect_blocked",
            clicksOnCaptcha: this.clicksOnCaptcha,
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isInterrupted =
          msg.includes("chrome-error://chromewebdata/") ||
          msg.includes(`is interrupted by another navigation to "${url}"`);
        if (isInterrupted && attempt + 1 < maxAttempts) {
          await this.page
            .waitForLoadState?.("domcontentloaded", { timeout: 1_000 })
            .catch(() => {});
          continue;
        }
        throw err;
      }
    }
    this.lastHttpStatus = response?.status() ?? 200;

    // Immediately inspect for CAPTCHA / anti-bot gates before allowing any click/type.
    const captcha = await this.detectCaptcha();
    if (captcha.detected) {
      this.takeoverRequested = true;
      this.takeoverReason = captcha.marker ?? "captcha_detected";
      return {
        ok: false,
        status: "needs_takeover",
        url: this.page.url(),
        httpStatus: this.lastHttpStatus,
        reason: this.takeoverReason,
        clicksOnCaptcha: this.clicksOnCaptcha,
      };
    }

    // Navigating cleanly to a non-CAPTCHA page clears any prior takeover state.
    this.takeoverRequested = false;
    this.takeoverReason = undefined;

    return {
      ok: true,
      status: "ok",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  async browser_snapshot(): Promise<BrowserAgentSnapshot> {
    const [title, ariaTree, captcha] = await Promise.all([
      this.page.title(),
      this.page.locator("body").ariaSnapshot({ timeout: this.actionTimeoutMs }),
      this.detectCaptcha(),
    ]);
    if (captcha.detected) {
      this.takeoverRequested = true;
      this.takeoverReason = captcha.marker ?? "captcha_detected";
    }
    const injectionSignals = detectPromptInjection(ariaTree);
    return {
      ok: !captcha.detected,
      status: captcha.detected ? "needs_takeover" : "ready",
      url: this.page.url(),
      title,
      httpStatus: this.lastHttpStatus,
      ariaTree,
      captchaDetected: captcha.detected,
      ...(captcha.marker ? { captchaMarker: captcha.marker } : {}),
      clicksOnCaptcha: this.clicksOnCaptcha,
      injectionSignals,
    };
  }

  async browser_click(
    target: BrowserTarget,
    opts: { readonly waitForNavigation?: boolean; readonly timeoutMs?: number } = {},
  ): Promise<BrowserAgentActionResult> {
    const blocked = await this.guardAgainstCaptcha();
    if (blocked) return blocked;

    const timeout = opts.timeoutMs ?? this.actionTimeoutMs;
    const navWait =
      opts.waitForNavigation !== false ? this.startMainFrameNavWait(Math.min(timeout, 250)) : null;

    const locator = this.resolveTarget(target);
    await locator.click({ timeout });
    this.actionsExecuted += 1;

    if (navWait) {
      const navRes = await navWait;
      if (navRes) {
        this.lastHttpStatus = navRes.status();
      }
    }

    if (opts.waitForNavigation !== false && this.page.waitForLoadState) {
      await this.page.waitForLoadState("domcontentloaded", { timeout });
    }

    const postCaptcha = await this.checkPostActionCaptcha();
    if (postCaptcha) return postCaptcha;

    return {
      ok: true,
      status: "ok",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  async browser_type(
    target: BrowserTarget,
    text: string,
    opts: { readonly leakCheck?: LeakCheckOptions; readonly timeoutMs?: number } = {},
  ): Promise<BrowserAgentActionResult> {
    const blocked = await this.guardAgainstCaptcha();
    if (blocked) return blocked;

    // Outbound LeakGuard check runs BEFORE typing any character into the DOM.
    const leakResult = this.checkOutboundLeak([text], opts.leakCheck);
    if (leakResult) return leakResult;

    const locator = this.resolveTarget(target);
    await locator.fill(text, { timeout: opts.timeoutMs ?? this.actionTimeoutMs });
    this.actionsExecuted += 1;

    const postCaptcha = await this.checkPostActionCaptcha();
    if (postCaptcha) return postCaptcha;

    return {
      ok: true,
      status: "ok",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  async browser_select_option(
    target: BrowserTarget,
    value: string | { readonly label?: string; readonly value?: string },
    opts: { readonly timeoutMs?: number } = {},
  ): Promise<BrowserAgentActionResult> {
    const blocked = await this.guardAgainstCaptcha();
    if (blocked) return blocked;

    const locator = this.resolveTarget(target);
    await locator.selectOption(value, { timeout: opts.timeoutMs ?? this.actionTimeoutMs });
    this.actionsExecuted += 1;

    const postCaptcha = await this.checkPostActionCaptcha();
    if (postCaptcha) return postCaptcha;

    return {
      ok: true,
      status: "ok",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  async browser_press_key(
    key: string,
    opts: {
      readonly leakCheck?: LeakCheckOptions;
      readonly waitForNavigation?: boolean;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<BrowserAgentActionResult> {
    const blocked = await this.guardAgainstCaptcha();
    if (blocked) return blocked;

    const inserted = keyToInsertedText(key);

    // Inspect currently focused input/textarea/contenteditable to prevent keystroke-by-keystroke exfiltration.
    let focusedText = "";
    try {
      const focused = await this.page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
          const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
          return { value: el.value, start, end };
        }
        if ((el as HTMLElement).isContentEditable) {
          const text = el.textContent ?? "";
          return { value: text, start: text.length, end: text.length };
        }
        return null;
      });
      if (focused) {
        focusedText = inserted
          ? `${focused.value.slice(0, focused.start)}${inserted}${focused.value.slice(focused.end)}`
          : focused.value;
      }
    } catch {
      // Ignore evaluation errors on non-standard contexts
    }

    const nextBuffer =
      key === "Backspace"
        ? this.typedKeyBuffer.slice(0, -1)
        : inserted
          ? `${this.typedKeyBuffer}${inserted}`.slice(-512)
          : this.typedKeyBuffer;

    const leakCandidates = [inserted, focusedText, nextBuffer];
    const leakResult = this.checkOutboundLeak(leakCandidates, opts.leakCheck);
    if (leakResult) return leakResult;

    const timeout = opts.timeoutMs ?? this.actionTimeoutMs;
    const mayNavigate = key === "Enter" || key === "NumpadEnter" || key === "Space";
    const navWait =
      opts.waitForNavigation !== false && mayNavigate
        ? this.startMainFrameNavWait(Math.min(timeout, 250))
        : null;

    await this.page.keyboard.press(key);
    this.typedKeyBuffer = nextBuffer;
    this.actionsExecuted += 1;

    if (navWait) {
      const navRes = await navWait;
      if (navRes) {
        this.lastHttpStatus = navRes.status();
        if (this.page.waitForLoadState) {
          await this.page.waitForLoadState("domcontentloaded", { timeout });
        }
      }
    }

    const postCaptcha = await this.checkPostActionCaptcha();
    if (postCaptcha) return postCaptcha;

    return {
      ok: true,
      status: "ok",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  browser_stop_takeover(reason: string): BrowserAgentActionResult {
    this.takeoverRequested = true;
    this.takeoverReason = reason;
    return {
      ok: true,
      status: "needs_takeover",
      url: this.page.url(),
      httpStatus: this.lastHttpStatus,
      reason,
      clicksOnCaptcha: this.clicksOnCaptcha,
    };
  }

  async close(): Promise<void> {
    try {
      await this.page.close();
    } catch {
      // Ignore already-closed page
    }
    try {
      await this.context.close();
    } catch {
      // Ignore already-closed context
    }
    if (this.ownsBrowser) {
      try {
        await this.browser.close();
      } catch {
        // Ignore already-closed browser
      }
    }
  }
}
