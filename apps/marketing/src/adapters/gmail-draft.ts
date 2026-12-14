import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, readlink, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RealClock } from "../../../../packages/core/src/clock.ts";
import {
  canDispatchLocalGmail,
  effectiveGmailDailyCap,
  shouldSuppressFromGmailPoll,
} from "../../../../packages/core/src/generated/marketingPolicy.ts";
import { type LeakGuard } from "../../../../packages/core/src/guard.ts";
import { findExecutable, spawnProcess } from "../../../../packages/core/src/runtime/process.ts";
import {
  checkLiveSendAllowlist,
  isDeployedEnvironment,
  isLoopbackHttpUrl,
  MarketingComplianceRuntime,
  resolveMockBaseUrl,
} from "../compliance-runtime.ts";
import { marketingLeakAllowlist, type SocialObjectionKey } from "../constants.ts";
import { stripQuotedInboundText } from "../../../../packages/core/src/replies.ts";
import { classifyInboundMessage, isBareNoText } from "../inbound-classifier.ts";
import { checkContactEmailFence, type NetworkCoreBridge } from "../network-bridge.ts";
import { createMarketingLeakGuard, keyedContactHash } from "../policy.ts";
import type { MarketingStore } from "../store.ts";
import type { Clock } from "../types.ts";

const maximumDraftBytes = 24 * 1024;
const legacyMaximumDraftBytes = 8 * 1024;
const harnessPackage = "browser-use==1.0.9";
const mailbox = /^[A-Z0-9_+.'%-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z0-9]{2,}$/i;
const resultPrefix = "NTWRK_GMAIL_DRAFT ";
const localResultPrefix = "NTWRK_GMAIL_LOCAL ";
const DEFAULT_GMAIL_ORIGIN = "https://mail.google.com";
const CHROME_DEBUG_HINT =
  "Open Chrome, enable remote debugging at chrome://inspect/#remote-debugging, then check again.";

const failures = new Map<string, string>([
  ["local_chrome_required", CHROME_DEBUG_HINT],
  ["unconfigured", "Set MARKETING_GMAIL_ACCOUNT on the local server."],
  ["unchecked", "Check the Gmail account in Chrome."],
  ["uvx_missing", "Install uv so the console can run Browser Use with uvx."],
  ["chrome_permission_required", "Approve the remote debugging request in Chrome, then check again."],
  ["account_unverified", "Open Gmail in Chrome, wait for your account to load, then check again."],
  ["browser_check_failed", "The local browser driver could not complete the check. Verify the Browser Use installation, then check again."],
  ["session_expired", "Gmail session expired. Sign into the configured Gmail account in Chrome before retrying."],
  ["needs_takeover", "Complete Google’s verification in Chrome, then check the connection again."],
  ["account_mismatch", "Open Gmail in the signed-in Chrome profile for the requested account, then try again."],
  ["compose_unavailable", "Gmail could not open a new compose window. Check the browser tab before retrying."],
  ["check_open_draft", "Review the open Gmail draft for incomplete fields before you try again."],
  ["send_unconfirmed", "Gmail did not confirm delivery after clicking Send. Check Sent and Drafts before retrying."],
]);

export interface GmailDraft {
  account: string;
  to: string;
  subject: string;
  text: string;
}

export type GmailLocalMode = "draft" | "send";
export type GmailDriverKind = "browser_use" | "playwright_cdp";
export type GmailDriverAction = "status" | "draft" | "send" | "poll";

export type GmailDriverStatus =
  | "ready"
  | "chrome_permission_required"
  | "account_unverified"
  | "browser_check_failed"
  | "open_for_review"
  | "sent"
  | "polled"
  | "local_chrome_required"
  | "needs_takeover"
  | "session_expired"
  | "account_mismatch"
  | "compose_unavailable"
  | "check_open_draft"
  | "send_unconfirmed";

export interface GmailDriverRawMessage {
  readonly threadId: string;
  readonly fromEmail: string;
  readonly bouncedRecipient?: string | null;
  readonly subject: string;
  readonly snippet: string;
  readonly receivedLabel: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly bounceType?: string | null;
  readonly dsnCode?: string | null;
}

export interface GmailDriverRequest {
  readonly action: GmailDriverAction;
  readonly mode?: GmailLocalMode;
  readonly account?: string;
  readonly accountIndex?: number;
  readonly baseUrl: string;
  readonly to?: string;
  readonly subject?: string;
  readonly text?: string;
  readonly attachments?: readonly string[];
  readonly query?: string;
  readonly limit?: number;
}

export interface GmailDriverResponse {
  readonly status: GmailDriverStatus;
  readonly activeAccount?: string | null;
  readonly accounts?: readonly string[];
  readonly detectedAccounts?: readonly string[];
  readonly slot?: number;
  readonly cdpConnected?: boolean;
  readonly threadId?: string | null;
  readonly toastConfirmed?: boolean;
  readonly reason?: string;
  readonly messages?: readonly GmailDriverRawMessage[];
}

export interface GmailLocalDriver {
  readonly kind: GmailDriverKind;
  detectDebugEndpoint?(): Promise<string | null>;
  run(request: GmailDriverRequest): Promise<GmailDriverResponse>;
}

export interface GmailLocalStatus {
  readonly ok: boolean;
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly account: string | null;
  readonly accountIndex: number | null;
  readonly detectedAccounts: readonly string[];
  readonly driver: GmailDriverKind;
  readonly status: GmailDriverStatus | "unconfigured" | "unchecked" | "uvx_missing";
  readonly checkedAt: string | null;
  readonly sendEnabled: boolean;
  readonly needsTakeover: boolean;
  readonly takeoverReason: string | null;
  readonly warmupDay: number;
  readonly warmupStage: string;
  readonly warmupUsedToday: number;
  readonly warmupCapToday: number;
  readonly dailyCap: number;
  readonly sentToday: number;
  readonly remainingToday: number;
  readonly allowlistMode: boolean;
  readonly lastPollAt: string | null;
  readonly cdpConnected: boolean;
  readonly cdpReachable: boolean;
  readonly uvxAvailable: boolean;
  readonly playwrightAvailable: boolean;
  readonly baseUrl: string;
  readonly setupHint: string | null;
  readonly instructions: string | null;
}

export interface GmailLocalSendInput {
  readonly account?: string;
  readonly accountIndex?: number;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly attachments?: readonly string[];
  readonly attachmentRoot?: string;
  readonly requireAttachmentRoot?: boolean;
  readonly mode?: GmailLocalMode;
  readonly isCommercial?: boolean;
  readonly isCold?: boolean;
  readonly isAiGenerated?: boolean;
  readonly autoAppendCanSpamFooter?: boolean;
  readonly campaignId?: string;
  readonly appId?: string;
  readonly brandName?: string;
  readonly humanId?: string;
  readonly city?: string;
  readonly beforeSend?: () => Promise<void>;
  readonly idempotencyKey?: string;
  readonly recipientCountry?: string;
  readonly hasRecordedConsent?: boolean;
  readonly targetStopped?: boolean;
  readonly lockdown?: boolean;
  readonly forceDryRun?: boolean;
}

export interface GmailLocalSendResult {
  readonly ok: boolean;
  readonly mode:
    | "draft"
    | "send"
    | "dry_run"
    | "blocked_policy"
    | "blocked_stop"
    | "needs_takeover"
    | "uncertain";
  readonly status: GmailDriverStatus | "blocked" | "dry_run";
  readonly provider: "gmail_local";
  readonly account: string | null;
  readonly externalRef: string | null;
  readonly threadId: string | null;
  readonly reason: string;
  readonly violations?: readonly string[];
  readonly executedAt: string;
}

export interface GmailPolledMessage {
  readonly threadId: string;
  readonly kind:
    | "reply"
    | "bounce"
    | "soft_bounce"
    | "ooo"
    | "stop"
    | "soft_decline"
    | "objection"
    | "underage"
    | "self"
    | "ignored";
  readonly fromEmail: string;
  readonly bouncedRecipient?: string | null;
  readonly subject: string;
  readonly snippet: string;
  readonly receivedLabel: string;
  readonly isOptOut: boolean;
  readonly isMinorSignal: boolean;
  readonly isHardStop?: boolean;
  readonly isSoftDecline?: boolean;
  readonly isOoo?: boolean;
  readonly isSoftBounce?: boolean;
  readonly isObjection?: boolean;
  readonly isReadyToJoin?: boolean;
  readonly objectionKey?: SocialObjectionKey | null;
  readonly isTracked?: boolean;
  readonly matchedOutreachId?: string | null;
}

export function canReconcileGmailPollMessage(message: GmailPolledMessage): boolean {
  if (message.kind === "ooo" || message.kind === "soft_bounce") return false;
  if (message.kind === "reply" || message.kind === "objection") return message.isTracked === true;
  return shouldSuppressFromGmailPoll(
    message.kind === "bounce",
    message.kind === "self",
    message.kind === "ignored",
    message.isTracked === true,
    message.kind === "stop" || message.kind === "soft_decline",
    message.kind === "underage",
  );
}

export interface GmailLocalRuntimeStateStore {
  getRuntimeState<T = Record<string, unknown>>(stateKey: string): Promise<T | null>;
  setRuntimeState(stateKey: string, state: unknown): Promise<void>;
}

export interface GmailLocalPollResult {
  readonly ok: boolean;
  readonly status: GmailDriverStatus | "unconfigured";
  readonly account: string | null;
  readonly checkedAt: string;
  readonly scanned: number;
  readonly messages: readonly GmailPolledMessage[];
  readonly events: readonly GmailPolledMessage[];
  readonly repliesCount: number;
  readonly bouncesCount: number;
  readonly softBouncesCount?: number;
  readonly oooCount?: number;
  readonly softDeclinesCount?: number;
  readonly objectionsCount?: number;
  readonly stopsCount: number;
  readonly minorsCount: number;
  readonly replies: number;
  readonly bounces: number;
  readonly stops: number;
  readonly minors: number;
  readonly reason?: string;
}

export interface GmailLocalAdapterOptions {
  readonly env?: Record<string, string | undefined>;
  readonly clock?: Clock;
  readonly compliance?: MarketingComplianceRuntime;
  readonly bridge?: NetworkCoreBridge;
  readonly store?: MarketingStore;
  readonly leakGuard?: LeakGuard;
  readonly driver?: GmailLocalDriver;
  readonly account?: string;
  readonly accountIndex?: number;
  readonly baseUrl?: string;
  readonly warmupDay?: number;
  readonly dailyCap?: number;
  readonly cdpUrl?: string;
  readonly attachmentRoot?: string;
  readonly requireAttachmentRoot?: boolean;
  readonly runtimeState?: GmailLocalRuntimeStateStore;
}

export function isGmailMailbox(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && mailbox.test(value);
}

function localUvx(env: Record<string, string | undefined>): string | null {
  if (env.PATH === undefined) return findExecutable("uvx");
  for (const dir of env.PATH.split(delimiter).filter(Boolean)) {
    const executable = findExecutable(join(dir, process.platform === "win32" ? "uvx.exe" : "uvx"));
    if (executable) return executable;
  }
  return null;
}

function debugProfiles(env: Record<string, string | undefined>): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (process.platform === "darwin") {
    return ["Google/Chrome", "Google/Chrome Canary", "Comet", "Arc/User Data", "Dia/User Data",
      "Microsoft Edge", "Microsoft Edge Beta", "Microsoft Edge Dev", "Microsoft Edge Canary",
      "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Origin"].map(name => join(home, "Library/Application Support", name));
  }
  if (process.platform === "win32") {
    const root = env.LOCALAPPDATA || join(home, "AppData/Local");
    return ["Google/Chrome", "Google/Chrome SxS", "Google/Chrome Beta", "Google/Chrome Dev", "Chromium",
      "Microsoft/Edge", "Microsoft/Edge Beta", "Microsoft/Edge Dev", "Microsoft/Edge SxS",
      "BraveSoftware/Brave-Browser"].map(name => join(root, name, "User Data"));
  }
  return [".config/google-chrome", ".config/chromium", ".config/chromium-browser", ".config/microsoft-edge",
    ".config/microsoft-edge-beta", ".config/microsoft-edge-dev", ".var/app/org.chromium.Chromium/config/chromium",
    ".var/app/com.google.Chrome/config/google-chrome", ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser",
    ".var/app/com.microsoft.Edge/config/microsoft-edge"].map(name => join(home, name));
}

async function debugVersion(base: string): Promise<{ path: string } | { status: number } | null> {
  try {
    const response = await fetch(new URL("/json/version", base), {
      signal: AbortSignal.timeout(800), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    const version: unknown = await response.json();
    if (!version || typeof version !== "object" || !("webSocketDebuggerUrl" in version) ||
      typeof version.webSocketDebuggerUrl !== "string") return null;
    const ws = new URL(version.webSocketDebuggerUrl);
    if (!["ws:", "wss:"].includes(ws.protocol) || ws.host !== new URL(base).host ||
      !/^\/devtools\/browser\/[\w-]+$/.test(ws.pathname)) return null;
    return { path: ws.pathname };
  } catch {
    return null;
  }
}

async function detectDebugEndpoint(env: Record<string, string | undefined>, explicit?: string): Promise<string | null> {
  if (explicit && !isLoopbackHttpUrl(explicit)) return null;
  if (explicit) {
    const version = await debugVersion(explicit);
    if (version && "path" in version) return new URL(version.path, explicit).href;
    if (!version || ![403, 404].includes(version.status)) return null;
  }
  for (const profile of debugProfiles(env)) {
    try {
      const file = join(profile, "DevToolsActivePort");
      const [port, path] = (await readFile(file, "utf8")).trim().split(/\r?\n/);
      if (!port || !/^\d+$/.test(port) || !path || !/^\/devtools\/browser\/[\w-]+$/.test(path)) continue;
      if (explicit && new URL(explicit).port !== port) continue;
      const base = `http://127.0.0.1:${port}`;
      const version = await debugVersion(base);
      if (!version) continue;
      if ("path" in version) {
        if (version.path === path) return new URL(path, base).href;
        continue;
      }
      if (![403, 404].includes(version.status)) continue;
      if (process.platform !== "win32") {
        const lock = join(profile, "SingletonLock");
        const pid = /-(\d+)$/.exec(await readlink(lock))?.[1];
        if (!pid || Number(pid) < 1 || (await stat(file)).mtimeMs < (await lstat(lock)).mtimeMs) continue;
        process.kill(Number(pid), 0);
      }
      return new URL(path, base).href;
    } catch {
      continue;
    }
  }
  return null;
}

export class GmailComposeNotStarted extends Error {}

export function gmailWarmupDailyCap(warmupDay: number, maxCapOverride?: number): number {
  const day = Number.isFinite(warmupDay) ? Math.max(1, Math.floor(warmupDay)) : 1;
  const overrideCap =
    maxCapOverride !== undefined && Number.isFinite(maxCapOverride) && maxCapOverride > 0
      ? Math.floor(maxCapOverride)
      : 0;
  return effectiveGmailDailyCap(day, overrideCap);
}

function warmupStageLabel(warmupDay: number): string {
  if (warmupDay <= 3) return "warmup_days_1_3";
  if (warmupDay <= 7) return "warmup_days_4_7";
  if (warmupDay <= 14) return "warmup_days_8_14";
  return "steady_state";
}

function resolveGmailOrigin(
  explicitBaseUrl: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const mockBase = resolveMockBaseUrl(env);
  const candidate =
    explicitBaseUrl?.trim() ||
    env["MARKETING_GMAIL_BASE_URL"]?.trim() ||
    env["MARKETING_GMAIL_ORIGIN"]?.trim() ||
    (mockBase ? `${mockBase}/gmail` : undefined);
  if (!candidate) return DEFAULT_GMAIL_ORIGIN;
  const cleaned = candidate.replace(/\/+$/, "");
  if (cleaned === DEFAULT_GMAIL_ORIGIN) return cleaned;
  if (!isDeployedEnvironment(env) && isLoopbackHttpUrl(cleaned)) {
    return cleaned;
  }
  throw new Error("MARKETING_GMAIL_BASE_URL must be https://mail.google.com or a loopback URL in dev/test.");
}

function hasDisallowedControlChars(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code < 0x20) {
      if (allowNewlines && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
      return true;
    }
  }
  return false;
}

export async function readGmailDraft(input: NodeJS.ReadStream): Promise<GmailDraft> {
  if (input.isTTY) throw new Error("Provide the draft JSON on stdin.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    length += buffer.length;
    if (length > legacyMaximumDraftBytes) throw new Error("Draft JSON exceeds 8 KiB.");
    chunks.push(buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error("Draft stdin must contain valid UTF-8 JSON.");
  }
  return parseGmailDraft(value);
}

export function parseGmailDraft(value: unknown): GmailDraft {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Provide one draft object with account, to, subject and text.");
  }
  const draft = value as Record<string, unknown>;
  const { account, to, subject, text } = draft;
  if (
    Object.keys(draft).length !== 4 ||
    !isGmailMailbox(account) || !isGmailMailbox(to) ||
    typeof subject !== "string" || !subject.trim() || hasDisallowedControlChars(subject, false) ||
    typeof text !== "string" || !text.trim() || hasDisallowedControlChars(text, true)
  ) {
    throw new Error("Provide one Gmail account, one recipient, a single-line subject and a plain-text message.");
  }
  const parsed = { account, to, subject, text: text.replace(/\r\n?/g, "\n") };
  if (Buffer.byteLength(JSON.stringify(parsed)) > legacyMaximumDraftBytes) throw new Error("Draft JSON exceeds 8 KiB.");
  return parsed;
}

function validateGmailMessageFields(input: {
  account: unknown;
  to: unknown;
  subject: unknown;
  text: unknown;
}): { ok: true; draft: GmailDraft } | { ok: false; reason: string } {
  const { account, to, subject, text } = input;
  if (!isGmailMailbox(account)) {
    return { ok: false, reason: "Provide one valid Gmail sender account address." };
  }
  if (!isGmailMailbox(to)) {
    return { ok: false, reason: "Provide one valid recipient email address (no recipient lists)." };
  }
  if (typeof subject !== "string" || !subject.trim() || hasDisallowedControlChars(subject, false)) {
    return { ok: false, reason: "Provide a non-empty single-line email subject." };
  }
  if (typeof text !== "string" || !text.trim() || hasDisallowedControlChars(text, true)) {
    return { ok: false, reason: "Provide a non-empty plain-text email body." };
  }
  const normalized = { account: account.trim(), to: to.trim(), subject: subject.trim(), text: text.replace(/\r\n?/g, "\n") };
  if (Buffer.byteLength(JSON.stringify(normalized)) > maximumDraftBytes) {
    return { ok: false, reason: "Email payload exceeds 24 KiB limit." };
  }
  return { ok: true, draft: normalized };
}

async function validateAttachments(
  paths: readonly string[] | undefined,
  opts: {
    readonly attachmentRoot?: string;
    readonly requireAttachmentRoot?: boolean;
    readonly env?: Record<string, string | undefined>;
  } = {},
): Promise<{ ok: true; files: string[] } | { ok: false; reason: string }> {
  if (!paths || paths.length === 0) return { ok: true, files: [] };
  if (paths.length > 5) return { ok: false, reason: "At most 5 attachments are allowed per email." };

  const rawRoot = opts.attachmentRoot?.trim() || opts.env?.MARKETING_GMAIL_ATTACHMENTS_ROOT?.trim() || "";
  if (!rawRoot && opts.requireAttachmentRoot) {
    return {
      ok: false,
      reason: "Attachments require MARKETING_GMAIL_ATTACHMENTS_ROOT to be configured.",
    };
  }
  let resolvedRoot: string | null = null;
  if (rawRoot) {
    try {
      resolvedRoot = realpathSync(resolve(rawRoot));
    } catch {
      return { ok: false, reason: "Configured attachment root does not exist." };
    }
  }
  const rootPrefix = resolvedRoot
    ? (resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`)
    : null;

  const resolvedFiles: string[] = [];
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed || !isAbsolute(trimmed)) {
      return { ok: false, reason: `Attachment must be an absolute path: ${rawPath}` };
    }
    if (basename(trimmed).startsWith(".")) {
      return { ok: false, reason: `Dotfile attachments are not allowed: ${rawPath}` };
    }
    let realFile: string;
    try {
      realFile = realpathSync(resolve(trimmed));
    } catch {
      return { ok: false, reason: `Attachment does not exist: ${trimmed}` };
    }
    if (basename(realFile).startsWith(".")) {
      return { ok: false, reason: `Dotfile attachments are not allowed: ${rawPath}` };
    }
    if (resolvedRoot && rootPrefix) {
      if (!realFile.startsWith(rootPrefix)) {
        return {
          ok: false,
          reason: `Attachment escapes configured attachment root: ${rawPath}`,
        };
      }
      const rel = relative(resolvedRoot, realFile);
      if (rel.split(sep).some((seg) => seg.startsWith("."))) {
        return { ok: false, reason: `Hidden path segments are not allowed in attachments: ${rawPath}` };
      }
    }
    try {
      const info = await stat(realFile);
      if (!info.isFile()) return { ok: false, reason: `Attachment is not a regular file: ${realFile}` };
      if (info.size > 10 * 1024 * 1024) return { ok: false, reason: `Attachment exceeds 10 MiB: ${realFile}` };
    } catch {
      return { ok: false, reason: `Attachment does not exist: ${realFile}` };
    }
    resolvedFiles.push(realFile);
  }
  return { ok: true, files: resolvedFiles };
}

function parseDriverStdout(output: string): GmailDriverResponse | null {
  const lines = output.split(/\r?\n/).reverse();
  const localLine = lines.find((line) => line.startsWith(localResultPrefix));
  if (localLine) {
    let parsed: Partial<GmailDriverResponse> | null;
    try {
      parsed = JSON.parse(localLine.slice(localResultPrefix.length)) as Partial<GmailDriverResponse>;
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed.status === "string") {
      const sanitizedAccounts = Array.isArray(parsed.accounts)
        ? parsed.accounts.filter((a): a is string => isGmailMailbox(a)).map((a) => a.trim().toLowerCase())
        : undefined;
      const sanitizedDetected = Array.isArray(parsed.detectedAccounts)
        ? parsed.detectedAccounts.filter((a): a is string => isGmailMailbox(a)).map((a) => a.trim().toLowerCase())
        : sanitizedAccounts;
      return {
        status: parsed.status,
        activeAccount: isGmailMailbox(parsed.activeAccount) ? parsed.activeAccount : null,
        accounts: sanitizedAccounts,
        detectedAccounts: sanitizedDetected,
        slot: typeof parsed.slot === "number" ? parsed.slot : undefined,
        cdpConnected: typeof parsed.cdpConnected === "boolean" ? parsed.cdpConnected : undefined,
        threadId: typeof parsed.threadId === "string" ? parsed.threadId : null,
        toastConfirmed: typeof parsed.toastConfirmed === "boolean" ? parsed.toastConfirmed : undefined,
        reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
        messages: Array.isArray(parsed.messages) ? parsed.messages : undefined,
      };
    }
  }
  const legacyLine = lines.find((line) => line.startsWith(resultPrefix));
  if (legacyLine) {
    return { status: legacyLine.slice(resultPrefix.length).trim() as GmailDriverStatus };
  }
  return null;
}

async function runBrowserUsePython(
  preambleVar: "draft_b64" | "payload_b64",
  payloadObj: unknown,
  opts: {
    env?: Record<string, string | undefined>;
    cdpUrl?: string;
    timeoutMs?: number;
    statusCheck?: boolean;
  } = {},
): Promise<{ code: number; timedOut: boolean; parsed: GmailDriverResponse | null }> {
  const sourceEnv = opts.env ?? process.env;
  const uvx = localUvx(sourceEnv);
  if (!uvx) throw new GmailComposeNotStarted("Install uv so the local Gmail command can run uvx.");
  const script = await readFile(new URL("./gmail-draft.py", import.meta.url), "utf8");
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64");
  const browserEnv = Object.fromEntries(
    ["PATH", "HOME", "USER", "USERPROFILE", "LOCALAPPDATA", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]
      .map((name) => [name, sourceEnv[name] ?? process.env[name]]),
  );
  const cdpUrl = opts.cdpUrl?.trim() || sourceEnv["MARKETING_GMAIL_CDP_URL"]?.trim();
  if (cdpUrl && !isLoopbackHttpUrl(cdpUrl)) throw new GmailComposeNotStarted("Use a loopback Chrome debug URL.");
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "local";
  const session = createHash("sha256")
    .update(JSON.stringify([sourceEnv.HOME ?? homedir(), cdpUrl ?? "default"]))
    .digest("hex")
    .slice(0, 12);
  const browserHome = join(tmpdir(), `ntwrk-gmail-bh-${uid}-${session}`);
  await mkdir(browserHome, { mode: 0o700, recursive: true });
  const dir = await lstat(browserHome);
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0))) {
    throw new Error("The local Chrome driver needs a private runtime directory.");
  }
  const env: Record<string, string | undefined> = {
    ...browserEnv,
    ANONYMIZED_TELEMETRY: "0",
    BH_HOME: browserHome,
    BH_RUNTIME_DIR: browserHome,
    PYTHON_DOTENV_DISABLED: "1",
    BH_RECORD: "0",
    BH_TAB_MARKER: "0",
    BU_NAME: "review",
    ...(cdpUrl ? { BU_CDP_URL: cdpUrl } : {}),
  };
  const tool = [uvx, "--from", harnessPackage];
  let timedOut = false;
  try {
    const child = spawnProcess([...tool, "python", "-"], {
      cwd: browserHome,
      env,
      stdin: new Blob([`${preambleVar} = "${payload}"\n`, script]),
      stderr: "ignore",
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 120_000);
    try {
      const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, timedOut, parsed: parseDriverStdout(output) };
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    if (timedOut) {
      const cleanup = spawnProcess([...tool, "browser-harness", "--reload"], {
        cwd: browserHome,
        env,
        stdout: "ignore",
        stderr: "ignore",
      });
      const deadline = setTimeout(() => cleanup.kill("SIGKILL"), 30_000);
      try {
        await cleanup.exited;
      } finally {
        clearTimeout(deadline);
      }
    }
  }
}

export async function openGmailDraft(draft: GmailDraft): Promise<void> {
  const { code, timedOut, parsed } = await runBrowserUsePython("draft_b64", draft);
  const result = parsed?.status;
  if (!timedOut && code === 0 && result === "open_for_review") return;
  if (
    !timedOut &&
    code === 0 &&
    (result === "local_chrome_required" ||
      result === "account_mismatch" ||
      result === "compose_unavailable" ||
      result === "session_expired" ||
      result === "needs_takeover")
  ) {
    throw new GmailComposeNotStarted(failures.get(result));
  }
  throw new Error(
    failures.get(result ?? "") ??
      "Browser Use did not confirm the draft. Make sure Chrome is open with local debugging allowed, then check the tab before retrying.",
  );
}

export function createBrowserUseGmailDriver(opts: {
  readonly env?: Record<string, string | undefined>;
  readonly cdpUrl?: string;
  readonly timeoutMs?: number;
} = {}): GmailLocalDriver {
  return {
    kind: "browser_use",
    detectDebugEndpoint: () => detectDebugEndpoint(opts.env ?? process.env, opts.cdpUrl),
    async run(request: GmailDriverRequest): Promise<GmailDriverResponse> {
      try {
        const { code, timedOut, parsed } = await runBrowserUsePython("payload_b64", request, {
          env: opts.env,
          cdpUrl: opts.cdpUrl,
          timeoutMs: opts.timeoutMs,
          statusCheck: request.action === "status",
        });
        if (timedOut) {
          return {
            status: request.action === "status" ? "browser_check_failed" : request.action === "send" ? "send_unconfirmed" : "check_open_draft",
            reason: "browser_use_timeout",
          };
        }
        if (code === 0 && parsed) return parsed;
        return {
          status: request.action === "status" ? "browser_check_failed" : parsed?.status ?? (request.action === "send" ? "send_unconfirmed" : "local_chrome_required"),
          reason: parsed?.reason ?? `browser_use_exit_${code}`,
        };
      } catch (err) {
        if (err instanceof GmailComposeNotStarted) {
          return { status: "local_chrome_required", cdpConnected: false, reason: err.message };
        }
        return {
          status: request.action === "status" ? "browser_check_failed" : request.action === "send" ? "send_unconfirmed" : "check_open_draft",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

interface PlaywrightModuleLike {
  chromium: {
    connectOverCDP(endpointUrl: string, options?: { timeout?: number }): Promise<PlaywrightBrowserLike>;
    launch(options?: { headless?: boolean }): Promise<PlaywrightBrowserLike>;
  };
}

interface PlaywrightBrowserLike {
  contexts(): PlaywrightContextLike[];
  newContext(): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightLocatorLike {
  setInputFiles(files: string | string[]): Promise<void>;
}

interface PlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }): Promise<unknown>;
  evaluate<T, A = undefined>(fn: (arg: A) => T, arg?: A): Promise<T>;
  mouse: { click(x: number, y: number): Promise<void> };
  keyboard: { insertText(text: string): Promise<void>; press(key: string): Promise<void> };
  locator(selector: string): PlaywrightLocatorLike;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

function findPlaywrightEntryPath(): string | null {
  let resolved: string | null;
  try {
    resolved = createRequire(import.meta.url).resolve("playwright");
  } catch {
    resolved = null;
  }
  if (resolved) return resolved;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../../packages/ui/node_modules/playwright/index.mjs"),
    resolve(here, "../../../../node_modules/playwright/index.mjs"),
    resolve(process.cwd(), "packages/ui/node_modules/playwright/index.mjs"),
    resolve(process.cwd(), "node_modules/playwright/index.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function loadPlaywrightModule(): Promise<PlaywrightModuleLike | null> {
  const entry = findPlaywrightEntryPath();
  if (!entry) return null;
  try {
    const mod = (await import(pathToFileURL(entry).href)) as unknown as PlaywrightModuleLike;
    return mod?.chromium ? mod : null;
  } catch {
    return null;
  }
}

export function isPlaywrightAvailable(): boolean {
  return findPlaywrightEntryPath() !== null;
}

export function createPlaywrightGmailDriver(opts: {
  readonly cdpUrl?: string;
  readonly env?: Record<string, string | undefined>;
  readonly headless?: boolean;
  readonly stepTimeoutMs?: number;
} = {}): GmailLocalDriver {
  const driverEnv = opts.env ?? process.env;
  const resolveExplicitOrDetectedEndpoint = async (): Promise<string | null> => {
    const explicit = opts.cdpUrl?.trim() || driverEnv["MARKETING_GMAIL_CDP_URL"]?.trim();
    return detectDebugEndpoint(driverEnv, explicit || undefined);
  };
  return {
    kind: "playwright_cdp",
    detectDebugEndpoint: resolveExplicitOrDetectedEndpoint,
    async run(request: GmailDriverRequest): Promise<GmailDriverResponse> {
      const pw = await loadPlaywrightModule();
      if (!pw) {
        return {
          status: "local_chrome_required",
          cdpConnected: false,
          reason: "playwright_not_installed",
        };
      }
      const isLoopback = isLoopbackHttpUrl(request.baseUrl);
      const explicitCdp = opts.cdpUrl?.trim() || driverEnv["MARKETING_GMAIL_CDP_URL"]?.trim();
      let browser: PlaywrightBrowserLike | null = null;
      let launchedOwnBrowser = false;
      let page: PlaywrightPageLike | null = null;
      const stepTimeout = opts.stepTimeoutMs ?? 8_000;

      try {
        if (explicitCdp && !isLoopbackHttpUrl(explicitCdp)) {
          return { status: "local_chrome_required", cdpConnected: false, reason: "loopback_cdp_url_required" };
        }
        if (explicitCdp || !isLoopback) {
          const detected = await detectDebugEndpoint(driverEnv, explicitCdp || undefined);
          if (!detected) {
            return {
              status: "local_chrome_required",
              cdpConnected: false,
              reason: "chrome_debug_endpoint_not_found",
            };
          }
          const wsEndpoint = detected.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
          const connectTimeout = request.action === "status" ? 20_000 : 35_000;
          browser = await pw.chromium.connectOverCDP(wsEndpoint, { timeout: connectTimeout });
          const ctx = browser.contexts()[0] ?? (await browser.newContext());
          page = await ctx.newPage();
        } else {
          browser = await pw.chromium.launch({ headless: opts.headless !== false });
          launchedOwnBrowser = true;
          const ctx = await browser.newContext();
          page = await ctx.newPage();
        }

        const expectedOrigin = new URL(request.baseUrl).origin;
        const targetAccount = (request.account ?? "").trim().toLowerCase();
        const slots: (number | undefined)[] = request.accountIndex === undefined
          ? Array.from({ length: 10 }, (_, slot) => slot) : [request.accountIndex];
        if (request.accountIndex === undefined && request.action === "status" && targetAccount) slots.unshift(undefined);

        const probeState = async () =>
          page!.evaluate(
            ({ origin, account }: { origin: string; account: string }) => {
              const host = location.hostname.toLowerCase();
              const path = location.pathname.toLowerCase();
              const heading = (document.querySelector("h1, #headingText")?.textContent || "").toLowerCase();
              const explicit = document.querySelector("[data-ntwrk-takeover]");
              if (explicit) {
                return {
                  kind: "takeover" as const,
                  status: (explicit.getAttribute("data-ntwrk-takeover") || "needs_takeover") as
                    | "needs_takeover"
                    | "session_expired",
                  reason: explicit.getAttribute("data-ntwrk-reason") || "challenge_or_captcha_required",
                  accounts: [] as string[],
                };
              }
              if (
                path.includes("/challenge") ||
                document.querySelector('iframe[src*="recaptcha"], #captcha, [id*="captcha"], [class*="captcha"]')
              ) {
                return {
                  kind: "takeover" as const,
                  status: "needs_takeover" as const,
                  reason: "captcha_or_2fa_challenge_detected",
                  accounts: [] as string[],
                };
              }
              if (
                host === "accounts.google.com" && (heading.includes("verify it's you") ||
                heading.includes("unusual activity") || heading.includes("2-step verification"))
              ) {
                return {
                  kind: "takeover" as const,
                  status: "needs_takeover" as const,
                  reason: "google_security_challenge_detected",
                  accounts: [] as string[],
                };
              }
              if (
                host === "accounts.google.com" ||
                path.includes("/servicelogin") ||
                path.includes("/signin") ||
                document.querySelector('input[type="password"]')
              ) {
                return {
                  kind: "takeover" as const,
                  status: "session_expired" as const,
                  reason: "gmail_login_required",
                  accounts: [] as string[],
                };
              }
              const accounts = [
                ...document.querySelectorAll(
                  'a[aria-label][href*="SignOutOptions"], a[aria-label^="Google Account:"], [data-ntwrk-gmail-account]',
                ),
              ]
                .filter((el) => {
                  if (el.getClientRects().length === 0) return false;
                  const box = el.getBoundingClientRect();
                  return box.height > 0 && box.width > 0 && getComputedStyle(el).visibility === "visible";
                })
                .flatMap((el) => {
                  const attr = el.getAttribute("data-ntwrk-gmail-account");
                  if (attr) return [attr.trim().toLowerCase()];
                  const label = el.getAttribute("aria-label") || "";
                  const m = /\(([^()\s]+@[^()\s]+)\)(?:\s*,.*)?\s*$/.exec(label);
                  return m?.[1] ? [m[1].toLowerCase()] : [];
                })
                .filter((v, i, arr) => arr.indexOf(v) === i);
              const sameOrigin = location.origin === origin;
              if (sameOrigin && accounts.length > 1) {
                return { kind: "ambiguous" as const, status: "account_unverified" as const, reason: "ambiguous_active_account", accounts: [] };
              }
              const pathSlot = /(?:^|\/gmail)\/mail\/u\/(\d+)\//.exec(location.pathname)?.[1];
              const resolvedSlot = pathSlot === undefined ? undefined : Number(pathSlot);
              const matched = sameOrigin && accounts.length === 1 && (!account || accounts[0] === account);
              if (matched) {
                return { kind: "matched" as const, status: "ready" as const, reason: undefined, accounts, slot: resolvedSlot };
              }
              if (sameOrigin && accounts.length > 0) {
                return { kind: "other" as const, status: "account_mismatch" as const, reason: undefined, accounts, slot: resolvedSlot };
              }
              return null;
            },
            { origin: expectedOrigin, account: targetAccount },
          );

        let matchedSlot: number | null = null;
        let activeAccount: string | null = null;
        let seenAccounts: string[] = [];
        let sawSignIn = false;
        let redirectedBackStreak = 0;

        for (const slot of slots) {
          const view = request.action === "status" ? "settings/general" : "inbox";
          const accountPath = slot === undefined ? `/mail/?authuser=${encodeURIComponent(targetAccount)}` : `/mail/u/${slot}/`;
          await page.goto(`${request.baseUrl}${accountPath}#${view}`, {
            waitUntil: "domcontentloaded",
            timeout: stepTimeout,
          });
          const deadline = performance.now() + Math.min(stepTimeout, 5_000);
          let resolved = false;
          let redirectedBack = false;
          while (performance.now() < deadline) {
            const state = await probeState();
            if (state) {
              if (state.kind === "ambiguous") {
                return { status: state.status, cdpConnected: true, slot, reason: state.reason };
              }
              if (state.kind === "takeover") {
                if (request.accountIndex === undefined && state.status === "session_expired") {
                  sawSignIn = true;
                  break;
                }
                return {
                  status: state.status,
                  cdpConnected: true,
                  slot,
                  reason: state.reason,
                };
              }
              if (state.kind === "matched") {
                matchedSlot = state.slot ?? slot ?? null;
                seenAccounts = state.accounts;
                activeAccount = state.accounts[0] ?? null;
                if (request.action === "status") {
                  return { status: "ready", cdpConnected: true, slot: matchedSlot ?? undefined, activeAccount };
                }
                resolved = true;
                break;
              }
              if (state.kind === "other") {
                for (const acc of state.accounts) {
                  if (!seenAccounts.includes(acc)) seenAccounts.push(acc);
                }
                if (slot !== undefined && slot > 0 && state.slot !== undefined && state.slot < slot) {
                  redirectedBack = true;
                }
                break;
              }
            }
            await page.waitForTimeout(100);
          }
          if (resolved || request.accountIndex !== undefined) break;
          if (redirectedBack) {
            redirectedBackStreak += 1;
            if (redirectedBackStreak >= 2) break;
          } else if (slot !== undefined) {
            redirectedBackStreak = 0;
          }
        }

        if (matchedSlot === null) {
          return {
            status: seenAccounts.length ? "account_mismatch" : sawSignIn ? "session_expired" : "account_unverified",
            cdpConnected: true,
            accounts: seenAccounts,
            detectedAccounts: seenAccounts,
            slot: request.accountIndex,
            reason: "requested_account_not_signed_in",
          };
        }

        if (request.action === "poll") {
          const limit = Math.max(1, Math.min(50, request.limit ?? 25));
          const queries = [
            request.query ?? "in:inbox newer_than:7d",
            "(from:mailer-daemon OR from:postmaster) newer_than:7d",
          ];
          const deduped = new Map<string, GmailDriverRawMessage>();
          for (const q of queries) {
            await page.goto(
              `${request.baseUrl}/mail/u/${matchedSlot}/#search/${encodeURIComponent(q)}`,
              { waitUntil: "domcontentloaded", timeout: stepTimeout },
            );
            const searchDeadline = performance.now() + Math.min(stepTimeout, 4_000);
            while (performance.now() < searchDeadline) {
              const ready = await page.evaluate(() => {
                if (document.querySelector('tr.zA, [role="row"][data-thread-id], [role="row"][data-legacy-thread-id]')) {
                  return true;
                }
                if (document.querySelector("td.TC")) return true;
                return false;
              });
              if (ready) break;
              await page.waitForTimeout(120);
            }
            if (!isLoopback) await page.waitForTimeout(250);
            const state = await probeState();
            if (state?.kind === "takeover") {
              return { status: state.status, cdpConnected: true, slot: matchedSlot, reason: state.reason };
            }
            const rows = await page.evaluate(
              ({ maxRows, selfAccount }: { maxRows: number; selfAccount: string }) => {
                const allEls = [
                  ...document.querySelectorAll(
                    'tr.zA, [role="row"][data-thread-id], [role="row"][data-legacy-thread-id]',
                  ),
                ];
                const visEls = allEls.filter((el) => {
                  const r = el.getBoundingClientRect();
                  return el.getClientRects().length > 0 && r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === "visible";
                });
                const els = visEls.length > 0 ? visEls : allEls;
                return els.slice(0, maxRows).map((row) => {
                  const senderEls = [...row.querySelectorAll("[email], [data-hovercard-id]")];
                  const emails = senderEls
                    .map((el) => (el.getAttribute("email") || el.getAttribute("data-hovercard-id") || "").trim().toLowerCase())
                    .filter(Boolean);
                  const nonSelf = emails.filter((addr) => !selfAccount || addr !== selfAccount);
                  const fromEmail = nonSelf.length > 0 ? (nonSelf[nonSelf.length - 1] ?? "") : (emails[emails.length - 1] ?? "");
                  const threadId =
                    row.getAttribute("data-legacy-thread-id") ||
                    row.getAttribute("data-thread-id") ||
                    row.querySelector("[data-legacy-thread-id]")?.getAttribute("data-legacy-thread-id") ||
                    row.querySelector("[data-thread-id]")?.getAttribute("data-thread-id") ||
                    row.id ||
                    "";
                  const subject = (row.querySelector(".bog, [data-ntwrk-subject]")?.textContent || "").trim();
                  const snippet = (row.querySelector(".y2, [data-ntwrk-snippet]")?.textContent || "")
                    .replace(/^\s*-\s*/, "")
                    .trim();
                  const receivedLabel = (
                    row.querySelector("td.xW span[title], [data-ntwrk-received]")?.getAttribute("title") ||
                    row.querySelector("td.xW, [data-ntwrk-received]")?.textContent ||
                    ""
                  ).trim();
                  const bouncedRecipient =
                    (row.getAttribute("data-ntwrk-bounce-to") || "").trim().toLowerCase() || null;
                  return { threadId, fromEmail, bouncedRecipient, subject, snippet, receivedLabel };
                });
              },
              { maxRows: limit, selfAccount: (activeAccount ?? targetAccount).toLowerCase() },
            );
            for (const row of rows) {
              if (!row.fromEmail && !row.subject && !row.snippet) continue;
              const key = row.threadId || `${row.fromEmail}:${row.subject}`;
              if (!deduped.has(key)) deduped.set(key, row);
            }
          }
          return {
            status: "polled",
            cdpConnected: true,
            slot: matchedSlot,
            activeAccount,
            messages: [...deduped.values()].slice(0, limit),
          };
        }

        const readyDeadline = performance.now() + 8_000;
        while (performance.now() < readyDeadline) {
          const isReady = await page.evaluate(() => document.readyState === "complete");
          if (isReady) break;
          await page.waitForTimeout(100);
        }

        await page.evaluate(() => {
          const dialogs = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
            (el) => el.getBoundingClientRect().height > 200 && el.querySelector('input[name="subjectbox"]'),
          );
          for (const d of dialogs) d.setAttribute("data-ntwrk-preexisting", "1");
        });

        const getComposeCoords = () =>
          page!.evaluate(() => {
            const btn =
              [...document.querySelectorAll('div[gh="cm"], [gh="cm"][role="button"]')].find((el) => {
                const r = el.getBoundingClientRect();
                return el.getClientRects().length > 0 && r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === "visible";
              }) ||
              [...document.querySelectorAll('button, [role="button"]')].find((el) => {
                const r = el.getBoundingClientRect();
                if (!(el.getClientRects().length > 0 && r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === "visible")) return false;
                const t = (el.textContent || "").trim().toLowerCase();
                const a = (el.getAttribute("aria-label") || "").trim().toLowerCase();
                return t === "compose" || a === "compose" || a.startsWith("compose ");
              });
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          });

        const waitForFreshDialog = async (timeoutMs: number): Promise<boolean> => {
          const deadline = performance.now() + timeoutMs;
          while (performance.now() < deadline) {
            const ok = await page!.evaluate(() => {
              const dialogs = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
                (el) =>
                  el.getBoundingClientRect().height > 200 &&
                  el.getAttribute("data-ntwrk-preexisting") !== "1" &&
                  !!el.querySelector('input[name="subjectbox"]'),
              );
              if (dialogs.length === 0) return false;
              const d = dialogs[dialogs.length - 1];
              if (!d) return false;
              return (
                !!d.querySelector(
                  'input[peoplekit-id], input[aria-label="To recipients"], input[aria-label^="To"], div[name="to"] input, [aria-label="To recipients"]',
                ) &&
                !!d.querySelector('div[aria-label="Message Body"], div[role="textbox"]')
              );
            });
            if (ok) return true;
            await page!.waitForTimeout(80);
          }
          return false;
        };

        let dialogReady = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const composeCoords = await getComposeCoords();
          if (composeCoords) {
            await page.mouse.click(composeCoords.x, composeCoords.y);
          } else {
            await page.keyboard.press("c");
          }
          if (await waitForFreshDialog(attempt < 2 ? 3_000 : 4_000)) {
            dialogReady = true;
            break;
          }
          if (attempt === 1) {
            await page.goto(`${request.baseUrl}/mail/u/${matchedSlot}/#inbox?compose=new`, {
              waitUntil: "domcontentloaded",
              timeout: stepTimeout,
            });
            if (await waitForFreshDialog(4_000)) {
              dialogReady = true;
              break;
            }
          }
        }
        if (!dialogReady) {
          await page.keyboard.press("c");
          dialogReady = await waitForFreshDialog(2_000);
        }
        if (!dialogReady) {
          return { status: "compose_unavailable", cdpConnected: true, slot: matchedSlot, activeAccount };
        }

        const getFieldCoords = async (kind: "subject" | "text" | "to" | "send") =>
          page!.evaluate((fieldKind: string) => {
            const dialogs = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
              (el) =>
                el.getBoundingClientRect().height > 200 &&
                el.getAttribute("data-ntwrk-preexisting") !== "1" &&
                !!el.querySelector('input[name="subjectbox"]'),
            );
            const d = dialogs[dialogs.length - 1];
            if (!d) return null;
            const map: Record<string, string> = {
              subject: 'input[name="subjectbox"]',
              text: 'div[aria-label="Message Body"][contenteditable="true"], div[aria-label="Message Body"], div[role="textbox"]',
              to: 'input[peoplekit-id], input[aria-label="To recipients"], input[aria-label^="To"], div[name="to"] input, [aria-label="To recipients"] input, [aria-label="To recipients"]',
              send: '[role="button"][aria-label^="Send"], button[aria-label^="Send"]',
            };
            const el = d.querySelector(map[fieldKind] ?? "");
            if (!el) return null;
            el.scrollIntoView({ block: "center", inline: "center" });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          }, kind);

        const subject = request.subject ?? "";
        const bodyText = request.text ?? "";
        const toAddr = request.to ?? "";

        const subCoords = await getFieldCoords("subject");
        if (!subCoords) {
          return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "subject_missing" };
        }
        await page.mouse.click(subCoords.x, subCoords.y);
        await page.evaluate(() => {
          const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
            (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
          );
          const s = ds[ds.length - 1]?.querySelector<HTMLInputElement>('input[name="subjectbox"]');
          if (s) {
            s.focus();
            s.select();
          }
        });
        await page.keyboard.insertText(subject);

        const bodyCoords = await getFieldCoords("text");
        if (!bodyCoords) {
          return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "body_missing" };
        }
        await page.mouse.click(bodyCoords.x, bodyCoords.y);
        const hasSignature = await page.evaluate(() => {
          const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
            (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
          );
          const el = ds[ds.length - 1]?.querySelector<HTMLElement>(
            'div[aria-label="Message Body"][contenteditable="true"], div[aria-label="Message Body"], div[role="textbox"]',
          );
          if (!el) return false;
          el.focus();
          const sig = el.querySelector('.gmail_signature, [data-smartmail="gmail_signature"], .gmail_signature_prefix');
          const selection = getSelection();
          const range = document.createRange();
          if (sig && selection) {
            range.setStart(el, 0);
            range.setEndBefore(sig);
            range.deleteContents();
            const lead = document.createTextNode("");
            el.insertBefore(lead, sig);
            range.setStart(lead, 0);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          }
          if (selection) {
            range.selectNodeContents(el);
            selection.removeAllRanges();
            selection.addRange(range);
          }
          return false;
        });
        const lines = (hasSignature ? `${bodyText}\n\n` : bodyText).split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? "";
          if (line.length > 0) await page.keyboard.insertText(line);
          if (i < lines.length - 1) await page.keyboard.press("Enter");
        }

        let toCoords = await getFieldCoords("to");
        if (!toCoords) {
          const recCoords = await page.evaluate(() => {
            const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
              (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
            );
            const d = ds[ds.length - 1];
            if (!d) return null;
            const target =
              [...d.querySelectorAll('[aria-label="Recipients"], .aoD.hl, .aH9, [data-tooltip="Add recipients"]')].find((el) => {
                const r = el.getBoundingClientRect();
                return el.getClientRects().length > 0 && r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === "visible";
              }) ||
              [...d.querySelectorAll("div, span")].find((el) => {
                const r = el.getBoundingClientRect();
                return el.getClientRects().length > 0 && r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === "visible" && (el.textContent || "").trim() === "Recipients";
              });
            if (!target) return null;
            target.scrollIntoView({ block: "center", inline: "center" });
            const r = target.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          });
          if (recCoords) {
            await page.mouse.click(recCoords.x, recCoords.y);
            await page.waitForTimeout(250);
            toCoords = await getFieldCoords("to");
          }
        }
        if (!toCoords) {
          return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "to_missing" };
        }
        await page.mouse.click(toCoords.x, toCoords.y);
        await page.keyboard.insertText(toAddr);
        await page.keyboard.press("Enter");
        await page.waitForTimeout(120);
        const blurSubCoords = await getFieldCoords("subject");
        if (blurSubCoords) {
          await page.mouse.click(blurSubCoords.x, blurSubCoords.y);
        }

        const verifyDeadline = performance.now() + 4_000;
        let fieldsVerified = false;
        while (performance.now() < verifyDeadline) {
          fieldsVerified = await page.evaluate(
            ({ expSub, expBody, expTo }: { expSub: string; expBody: string; expTo: string }) => {
              const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
                (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
              );
              const d = ds[ds.length - 1];
              if (!d) return false;
              const subEl = d.querySelector<HTMLInputElement>('input[name="subjectbox"]');
              const bodyEl = d.querySelector<HTMLElement>(
                'div[aria-label="Message Body"], div[role="textbox"]',
              );
              const toEl = d.querySelector<HTMLInputElement>(
                'input[peoplekit-id], input[aria-label="To recipients"], input[aria-label^="To"]',
              );
              if (toEl?.value.includes("\t")) return false;
              const chips = [
                ...new Set(
                  [...d.querySelectorAll("[data-hovercard-id]")]
                    .map((c) => (c.getAttribute("data-hovercard-id") || "").trim().toLowerCase())
                    .filter(Boolean),
                ),
              ];
              const actualBody = (bodyEl?.innerText || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
              const expectedBody = expBody.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
              return (
                subEl?.value === expSub &&
                actualBody.includes(expectedBody) &&
                chips.length === 1 &&
                chips[0] === expTo
              );
            },
            { expSub: subject, expBody: bodyText, expTo: toAddr.toLowerCase() },
          );
          if (fieldsVerified) break;
          await page.waitForTimeout(80);
        }
        if (!fieldsVerified) {
          return {
            status: "check_open_draft",
            cdpConnected: true,
            slot: matchedSlot,
            activeAccount,
            reason: "fields_or_recipient_chip_unverified",
          };
        }

        if (request.attachments && request.attachments.length > 0) {
          const marked = await page.evaluate(() => {
            const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
              (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
            );
            const inp = ds[ds.length - 1]?.querySelector('input[type="file"][name="Filedata"], input[type="file"]');
            if (!inp) return false;
            inp.setAttribute("data-ntwrk-active-file", "1");
            return true;
          });
          if (!marked) {
            return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "file_input_missing" };
          }
          await page.locator('input[data-ntwrk-active-file="1"]').setInputFiles([...request.attachments]);
          const chipDeadline = performance.now() + 4_000;
          let attached = false;
          while (performance.now() < chipDeadline) {
            attached = await page.evaluate(() => {
              const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
                (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
              );
              const d = ds[ds.length - 1];
              if (!d) return false;
              return [...d.querySelectorAll("*")].some((e) => /\.\w+\s*\(\d+[KMG]?B?\)/i.test(e.textContent || ""));
            });
            if (attached) break;
            await page.waitForTimeout(80);
          }
          if (!attached) {
            return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "attachment_chip_missing" };
          }
        }

        if (request.action === "draft" || request.mode === "draft") {
          return {
            status: "open_for_review",
            cdpConnected: true,
            slot: matchedSlot,
            activeAccount,
          };
        }

        const preThreadId = await page.evaluate(() => {
          const ds = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
            (el) => el.getBoundingClientRect().height > 200 && el.getAttribute("data-ntwrk-preexisting") !== "1",
          );
          const d = ds[ds.length - 1];
          const rt = d?.querySelector<HTMLInputElement>('input[name="rt"], input[name="draft"]')?.value || "";
          const m = /^#?(?:msg-a:|thread-[af]:)?([A-Za-z0-9_-]{8,})$/.exec(rt.trim());
          return m?.[1] ?? null;
        });

        const sendCoords = await getFieldCoords("send");
        if (!sendCoords) {
          return { status: "check_open_draft", cdpConnected: true, slot: matchedSlot, reason: "send_button_missing" };
        }
        await page.mouse.click(sendCoords.x, sendCoords.y);

        const sendDeadline = performance.now() + 5_000;
        while (performance.now() < sendDeadline) {
          const state = await probeState();
          if (state?.kind === "takeover") {
            return { status: state.status, cdpConnected: true, slot: matchedSlot, reason: state.reason };
          }
          const sent = await page.evaluate(() => {
            const toast = [
              ...document.querySelectorAll('[role="alert"], span.bAq, [data-ntwrk-sent-toast]'),
            ].find((el) => {
              const r = el.getBoundingClientRect();
              const isVisible = el.getClientRects().length > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible";
              return isVisible && /message\s+sent/i.test(el.textContent || "");
            });
            const openFresh = [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')].filter(
              (el) =>
                el.getBoundingClientRect().height > 200 &&
                el.getAttribute("data-ntwrk-preexisting") !== "1" &&
                !!el.querySelector('input[name="subjectbox"]'),
            );
            const link = document.querySelector('a#link_vsm, a[href*="#sent/"], a[data-ntwrk-thread-id]');
            const href = link?.getAttribute("href") || "";
            const attrId =
              link?.getAttribute("data-ntwrk-thread-id") || toast?.getAttribute("data-ntwrk-thread-id") || "";
            const match = /#(?:sent|all|inbox)\/([A-Za-z0-9_-]+)/.exec(href);
            const threadId = attrId || match?.[1] || null;
            if (toast || openFresh.length === 0) {
              return { ok: true, toast: !!toast, threadId };
            }
            return null;
          });
          if (sent?.ok) {
            let resolvedThreadId = sent.threadId ?? preThreadId;
            if (!resolvedThreadId && !isLoopback) {
              await page.goto(`${request.baseUrl}/mail/u/${matchedSlot}/#sent`, {
                waitUntil: "domcontentloaded",
                timeout: stepTimeout,
              }).catch(() => undefined);
              const sentLookupDeadline = performance.now() + 4_000;
              while (performance.now() < sentLookupDeadline) {
                const foundTid = await page.evaluate((expSub: string) => {
                  const target = expSub.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
                  const rows = [
                    ...document.querySelectorAll('tr.zA, [role="row"][data-thread-id], [role="row"][data-legacy-thread-id]'),
                  ];
                  for (const row of rows.slice(0, 8)) {
                    const sub = (row.querySelector(".bog, [data-ntwrk-subject]")?.textContent || "")
                      .replace(/\u00a0/g, " ")
                      .replace(/\s+/g, " ")
                      .trim()
                      .toLowerCase();
                    if (!target || sub === target || sub.includes(target)) {
                      const tid =
                        row.getAttribute("data-legacy-thread-id") ||
                        row.getAttribute("data-thread-id") ||
                        row.querySelector("[data-legacy-thread-id]")?.getAttribute("data-legacy-thread-id") ||
                        row.querySelector("[data-thread-id]")?.getAttribute("data-thread-id") ||
                        "";
                      if (tid) return tid;
                    }
                  }
                  return null;
                }, subject);
                if (foundTid) {
                  resolvedThreadId = foundTid;
                  break;
                }
                await page.waitForTimeout(150);
              }
            }
            return {
              status: "sent",
              cdpConnected: true,
              slot: matchedSlot,
              activeAccount,
              threadId: resolvedThreadId,
              toastConfirmed: sent.toast,
            };
          }
          await page.waitForTimeout(80);
        }

        return {
          status: "send_unconfirmed",
          cdpConnected: true,
          slot: matchedSlot,
          activeAccount,
          reason: "send_toast_timeout",
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/Timeout\s+\d+ms\s+exceeded/i.test(message) && /connectOverCDP|<ws connecting>/i.test(message)) {
          return {
            status: "chrome_permission_required",
            cdpConnected: false,
            reason: failures.get("chrome_permission_required"),
          };
        }
        if (/ECONNREFUSED|connectOverCDP|Target closed/i.test(message)) {
          return { status: "local_chrome_required", cdpConnected: false, reason: message };
        }
        return {
          status: request.action === "send" ? "send_unconfirmed" : "check_open_draft",
          cdpConnected: false,
          reason: message,
        };
      } finally {
        if (page && request.action !== "draft" && request.mode !== "draft") {
          await page.close().catch(() => {});
        }
        if (browser && launchedOwnBrowser) {
          await browser.close().catch(() => {});
        }
      }
    },
  };
}

const BOUNCE_SENDER_RE = /\b(mailer-daemon|postmaster|mail delivery subsystem)\b/i;
const EMAIL_IN_TEXT_RE = /\b([A-Z0-9_+.'%-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z0-9]{2,})\b/gi;
const BULK_NEWSLETTER_SENDER_RE =
  /^(?:no[-_.]?reply|donotreply|do[-_.]?not[-_.]?reply|newsletter|news|digest|notifications?|updates?|marketing|promo|promotions|mailer|bounce|automated)@|@(?:[\w.-]+\.)?(?:substack\.com|beehiiv\.com|mailchimp\.com|list-manage\.com|sendgrid\.net|constantcontact\.com|klaviyo\.com|convertkit\.com)$/i;
const MAX_PERSISTED_IDEMPOTENCY_RECEIPTS = 500;

export function stripQuotedEmailText(rawText: string): string {
  return stripQuotedInboundText(rawText);
}

export function isBareNoReply(snippet: string): boolean {
  return isBareNoText(snippet);
}

function extractBouncedRecipient(raw: GmailDriverRawMessage, senderAccount: string | null): string | null {
  if (raw.bouncedRecipient && isGmailMailbox(raw.bouncedRecipient)) {
    return raw.bouncedRecipient.toLowerCase();
  }
  const combined = `${raw.subject}\n${raw.snippet}`;
  const matches = [...combined.matchAll(EMAIL_IN_TEXT_RE)].map((m) => m[1]?.toLowerCase() ?? "").filter(Boolean);
  const filtered = matches.filter(
    (email) =>
      email !== senderAccount?.toLowerCase() &&
      !BOUNCE_SENDER_RE.test(email),
  );
  return filtered[0] ?? null;
}

export function classifyPolledGmailMessage(
  raw: GmailDriverRawMessage,
  senderAccount: string | null,
): GmailPolledMessage {
  const fromLower = raw.fromEmail.trim().toLowerCase();
  const selfLower = senderAccount?.trim().toLowerCase() ?? "";
  const base = {
    threadId: raw.threadId,
    fromEmail: fromLower,
    subject: raw.subject,
    snippet: raw.snippet,
    receivedLabel: raw.receivedLabel,
  };

  if (selfLower && fromLower === selfLower) {
    return { ...base, kind: "self", isOptOut: false, isMinorSignal: false };
  }

  const classified = classifyInboundMessage({
    channel: "gmail_local",
    from: fromLower,
    subject: raw.subject,
    text: raw.snippet,
    bouncedRecipient: raw.bouncedRecipient,
    bounceType: raw.bounceType,
    dsnCode: raw.dsnCode,
    headers: raw.headers,
    stripQuoted: true,
  });

  if (classified.isHardBounce) {
    return {
      ...base,
      kind: "bounce",
      bouncedRecipient: extractBouncedRecipient(raw, senderAccount),
      isOptOut: false,
      isMinorSignal: false,
      isSoftBounce: false,
    };
  }
  if (classified.isSoftBounce) {
    return {
      ...base,
      kind: "soft_bounce",
      bouncedRecipient: extractBouncedRecipient(raw, senderAccount),
      isOptOut: false,
      isMinorSignal: false,
      isSoftBounce: true,
    };
  }
  if (fromLower && BULK_NEWSLETTER_SENDER_RE.test(fromLower)) {
    return { ...base, kind: "ignored", isOptOut: false, isMinorSignal: false };
  }
  if (classified.isMinor) {
    return { ...base, kind: "underage", isOptOut: false, isMinorSignal: true };
  }
  if (classified.isOoo) {
    return { ...base, kind: "ooo", isOptOut: false, isMinorSignal: false, isOoo: true };
  }
  if (classified.isHardStop) {
    return { ...base, kind: "stop", isOptOut: true, isMinorSignal: false, isHardStop: true };
  }
  if (classified.isSoftDecline) {
    if (classified.isRefusalDecline) {
      return {
        ...base,
        kind: "soft_decline",
        isOptOut: false,
        isMinorSignal: false,
        isHardStop: false,
        isSoftDecline: true,
      };
    }
    return {
      ...base,
      kind: "reply",
      isOptOut: false,
      isMinorSignal: false,
      isSoftDecline: true,
    };
  }
  if (classified.isObjection) {
    return {
      ...base,
      kind: "objection",
      isOptOut: false,
      isMinorSignal: false,
      isObjection: true,
      objectionKey: classified.objectionKey,
    };
  }
  return {
    ...base,
    kind: "reply",
    isOptOut: false,
    isMinorSignal: false,
    isReadyToJoin: classified.isReadyToJoin,
  };
}

interface PersistedGmailLocalState {
  sentDayKey: string;
  sentTodayCount: number;
  warmupStartedDayKey: string;
  needsTakeover: boolean;
  takeoverReason: string | null;
  lastPollAt: string | null;
  idempotencyReceipts: Array<[string, GmailLocalSendResult]>;
}

function daysBetweenUtcKeys(startDayKey: string, currentDayKey: string): number {
  const startMs = Date.parse(`${startDayKey}T00:00:00.000Z`);
  const curMs = Date.parse(`${currentDayKey}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(curMs) || curMs < startMs) return 1;
  return Math.floor((curMs - startMs) / 86_400_000) + 1;
}

export class GmailLocalAdapter {
  private readonly env: Record<string, string | undefined>;
  private readonly clock: Clock;
  private readonly compliance: MarketingComplianceRuntime;
  private readonly bridge?: NetworkCoreBridge;
  private readonly store?: MarketingStore;
  private readonly runtimeState?: GmailLocalRuntimeStateStore;
  private readonly leakGuard: LeakGuard;
  private readonly driver: GmailLocalDriver;
  private readonly account: string | null;
  private readonly accountIndex?: number;
  private readonly baseUrl: string;
  private readonly explicitWarmupDay?: number;
  private readonly dailyCapOverride?: number;
  private readonly attachmentRoot?: string;
  private readonly requireAttachmentRoot: boolean;
  private readonly idempotencyReceipts = new Map<string, GmailLocalSendResult>();
  private warmupStartedDayKey = "";
  private sentDayKey = "";
  private sentTodayCount = 0;
  private inFlight = false;
  private needsTakeover = false;
  private takeoverReason: string | null = null;
  private lastPollAt: string | null = null;
  private lastCdpConnected = false;
  private lastCheck: { result: GmailDriverResponse; at: string } | null = null;
  private debugEndpoint: string | null | undefined;
  private endpointGeneration = 0;
  private checking: Promise<void> | null = null;

  constructor(opts: GmailLocalAdapterOptions = {}) {
    this.env = opts.env ?? process.env;
    this.clock = opts.clock ?? opts.store?.clock ?? new RealClock();
    this.compliance = opts.compliance ?? new MarketingComplianceRuntime({ env: this.env, clock: this.clock });
    this.bridge = opts.bridge;
    this.store = opts.store;
    this.runtimeState = opts.runtimeState ?? opts.store;
    const rawAccount = opts.account?.trim() || this.env["MARKETING_GMAIL_ACCOUNT"]?.trim() || "";
    this.account = isGmailMailbox(rawAccount) ? rawAccount.toLowerCase() : null;
    const parsedSlot = Number.parseInt(
      opts.accountIndex !== undefined ? String(opts.accountIndex) : (this.env["MARKETING_GMAIL_ACCOUNT_SLOT"] ?? ""),
      10,
    );
    this.accountIndex = Number.isInteger(parsedSlot) && parsedSlot >= 0 && parsedSlot <= 9 ? parsedSlot : undefined;
    this.baseUrl = resolveGmailOrigin(opts.baseUrl, this.env);
    const rawEnvWarmup = this.env["MARKETING_GMAIL_WARMUP_DAY"]?.trim();
    const envWarmup = rawEnvWarmup ? Number.parseInt(rawEnvWarmup, 10) : Number.NaN;
    this.explicitWarmupDay =
      opts.warmupDay ?? (Number.isInteger(envWarmup) && envWarmup >= 1 ? envWarmup : undefined);
    this.warmupStartedDayKey = this.currentUtcDay();
    const envCap = Number.parseInt(this.env["MARKETING_GMAIL_DAILY_CAP"] ?? "", 10);
    this.dailyCapOverride = opts.dailyCap ?? (Number.isInteger(envCap) && envCap > 0 ? envCap : undefined);
    this.attachmentRoot = opts.attachmentRoot;
    this.requireAttachmentRoot = Boolean(opts.requireAttachmentRoot);

    const allowExtra = this.account ? [this.account] : [];
    this.leakGuard =
      opts.leakGuard ??
      createMarketingLeakGuard(this.env, {
        allow: [...marketingLeakAllowlist(allowExtra, this.env)],
      });

    const cdpUrl = opts.cdpUrl?.trim() || this.env["MARKETING_GMAIL_CDP_URL"]?.trim();
    if (opts.driver) {
      this.driver = opts.driver;
    } else if (
      this.env["MARKETING_GMAIL_DRIVER"] === "playwright_cdp" ||
      (isLoopbackHttpUrl(this.baseUrl) && this.env["MARKETING_GMAIL_DRIVER"] !== "browser_use")
    ) {
      this.driver = createPlaywrightGmailDriver({ cdpUrl, env: this.env });
    } else {
      this.driver = createBrowserUseGmailDriver({ env: this.env, cdpUrl });
    }
  }

  private stateKey(): string {
    return `gmail_local:state:${this.account ?? "default"}`;
  }

  private effectiveWarmupDay(): number {
    if (this.explicitWarmupDay !== undefined) return this.explicitWarmupDay;
    const start = this.warmupStartedDayKey || this.currentUtcDay();
    return daysBetweenUtcKeys(start, this.currentUtcDay());
  }

  private recordIdempotencyReceipt(key: string, receipt: GmailLocalSendResult): void {
    this.idempotencyReceipts.delete(key);
    this.idempotencyReceipts.set(key, receipt);
    while (this.idempotencyReceipts.size > MAX_PERSISTED_IDEMPOTENCY_RECEIPTS) {
      const oldest = this.idempotencyReceipts.keys().next().value;
      if (oldest === undefined) break;
      this.idempotencyReceipts.delete(oldest);
    }
  }

  async hydrateFromStore(storeOverride?: GmailLocalRuntimeStateStore): Promise<boolean> {
    const target = storeOverride ?? this.runtimeState;
    if (!target) return false;
    const saved = await target
      .getRuntimeState<Partial<PersistedGmailLocalState>>(this.stateKey())
      .catch(() => null);
    if (!saved || typeof saved !== "object") return false;
    const today = this.currentUtcDay();
    if (typeof saved.warmupStartedDayKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(saved.warmupStartedDayKey)) {
      this.warmupStartedDayKey = saved.warmupStartedDayKey;
    }
    if (saved.sentDayKey === today && typeof saved.sentTodayCount === "number" && Number.isFinite(saved.sentTodayCount)) {
      this.sentDayKey = today;
      this.sentTodayCount = Math.max(0, Math.floor(saved.sentTodayCount));
    } else {
      this.sentDayKey = today;
      this.sentTodayCount = 0;
    }
    if (typeof saved.needsTakeover === "boolean") {
      this.needsTakeover = saved.needsTakeover;
      this.takeoverReason = typeof saved.takeoverReason === "string" ? saved.takeoverReason : null;
    }
    if (typeof saved.lastPollAt === "string") {
      this.lastPollAt = saved.lastPollAt;
    }
    if (Array.isArray(saved.idempotencyReceipts)) {
      this.idempotencyReceipts.clear();
      for (const entry of saved.idempotencyReceipts.slice(-MAX_PERSISTED_IDEMPOTENCY_RECEIPTS)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1] && typeof entry[1] === "object") {
          this.idempotencyReceipts.set(entry[0], entry[1]);
        }
      }
    }
    return true;
  }

  private async persistState(): Promise<void> {
    if (!this.runtimeState) return;
    this.refreshDayCounter();
    const payload: PersistedGmailLocalState = {
      sentDayKey: this.sentDayKey,
      sentTodayCount: this.sentTodayCount,
      warmupStartedDayKey: this.warmupStartedDayKey || this.currentUtcDay(),
      needsTakeover: this.needsTakeover,
      takeoverReason: this.takeoverReason,
      lastPollAt: this.lastPollAt,
      idempotencyReceipts: [...this.idempotencyReceipts.entries()].slice(-MAX_PERSISTED_IDEMPOTENCY_RECEIPTS),
    };
    await this.runtimeState.setRuntimeState(this.stateKey(), payload).catch(() => undefined);
  }

  private currentUtcDay(): string {
    return new Date(this.clock.now()).toISOString().slice(0, 10);
  }

  private refreshDayCounter(): void {
    const today = this.currentUtcDay();
    if (!this.warmupStartedDayKey) {
      this.warmupStartedDayKey = today;
    }
    if (this.sentDayKey !== today) {
      this.sentDayKey = today;
      this.sentTodayCount = 0;
    }
  }

  isConfigured(): boolean {
    return this.account !== null && !isDeployedEnvironment(this.env);
  }

  isSendEnabled(): boolean {
    if (!this.isConfigured()) return false;
    if (isLoopbackHttpUrl(this.baseUrl) && !isDeployedEnvironment(this.env)) {
      return this.env["MARKETING_GMAIL_SEND_ENABLED"] !== "0";
    }
    return (
      this.env["MARKETING_GMAIL_SEND_ENABLED"] === "1" &&
      this.env["MARKETING_LIVE_SEND"] === "1"
    );
  }

  resolveTakeover(): void {
    this.needsTakeover = false;
    this.takeoverReason = null;
    this.lastCheck = null;
    void this.persistState();
  }

  private async refreshDebugEndpoint(): Promise<void> {
    const endpoint = await this.driver.detectDebugEndpoint?.();
    if (endpoint === this.debugEndpoint) return;
    this.debugEndpoint = endpoint;
    this.endpointGeneration++;
    this.lastCheck = null;
    this.lastCdpConnected = false;
  }

  private async checkBrowser(account: string): Promise<void> {
    const generation = this.endpointGeneration;
    this.lastCheck = null;
    this.lastCdpConnected = false;
    let result = await this.driver.run({
      action: "status", account, accountIndex: this.accountIndex, baseUrl: this.baseUrl,
    });
    await this.refreshDebugEndpoint();
    if (generation !== this.endpointGeneration) return;
    if (result.status === "ready" && result.cdpConnected === false) {
      result = { status: "browser_check_failed", cdpConnected: false };
    } else if (result.status === "ready" && result.activeAccount?.toLowerCase() !== account) {
      result = {
        status: result.activeAccount ? "account_mismatch" : "account_unverified",
        cdpConnected: true,
        detectedAccounts: result.activeAccount ? [result.activeAccount.toLowerCase()] : [],
      };
    }
    if (result.status === "ready") this.resolveTakeover();
    if (result.status === "needs_takeover" || result.status === "session_expired") {
      this.needsTakeover = true;
      this.takeoverReason = failures.get(result.status) ?? null;
      await this.persistState();
    }
    this.lastCdpConnected = result.cdpConnected ?? result.status === "ready";
    this.lastCheck = { result, at: new Date(this.clock.now()).toISOString() };
  }

  async getStatus(opts: { readonly probeBrowser?: boolean } = {}): Promise<GmailLocalStatus> {
    this.refreshDayCounter();
    const warmupDay = this.effectiveWarmupDay();
    const dailyCap = gmailWarmupDailyCap(warmupDay, this.dailyCapOverride);
    const uvxAvailable = Boolean(localUvx(this.env));
    const playwrightAvailable = isPlaywrightAvailable();
    const allowlistMode = this.env["LIVE_TEST_CONFIRM_LIVE_SEND"] === "ALLOWLIST_ONLY";

    await this.refreshDebugEndpoint();
    const headlessLoopback =
      this.debugEndpoint === null &&
      resolveMockBaseUrl(this.env) !== null &&
      isLoopbackHttpUrl(this.baseUrl) &&
      !isDeployedEnvironment(this.env) &&
      this.driver.kind === "playwright_cdp" &&
      !this.env["MARKETING_GMAIL_CDP_URL"]?.trim();
    if (opts.probeBrowser && this.account && (this.debugEndpoint !== null || headlessLoopback) &&
      (this.driver.kind !== "browser_use" || uvxAvailable)) {
      this.checking ??= this.checkBrowser(this.account).finally(() => { this.checking = null; });
      await this.checking;
    }
    let status: GmailLocalStatus["status"];
    if (!this.account) status = "unconfigured";
    else if (this.driver.kind === "browser_use" && !uvxAvailable) status = "uvx_missing";
    else if (this.debugEndpoint === null && !headlessLoopback) status = "local_chrome_required";
    else if (headlessLoopback && !this.lastCheck && !this.needsTakeover) status = "ready";
    else status = this.lastCheck?.result.status ?? (this.needsTakeover ? "needs_takeover" : "unchecked");
    const detectedAccounts = [
      ...new Set(
        (this.lastCheck?.result.detectedAccounts ?? this.lastCheck?.result.accounts ?? [])
          .filter((a): a is string => isGmailMailbox(a))
          .map((a) => a.trim().toLowerCase()),
      ),
    ];
    let setupHint = status === "ready" ? null : failures.get(status) ?? CHROME_DEBUG_HINT;
    if (status === "account_mismatch" && detectedAccounts.length > 0 && this.account) {
      setupHint = `Open Gmail in Chrome for ${this.account}, or set MARKETING_GMAIL_ACCOUNT to a signed-in Chrome account: ${detectedAccounts.join(", ")}.`;
    }

    const ok = this.account !== null && !this.needsTakeover && status === "ready";
    return {
      ok,
      enabled: this.account !== null,
      configured: this.account !== null,
      account: this.account,
      accountIndex: this.lastCheck?.result.slot ?? this.accountIndex ?? null,
      detectedAccounts,
      driver: this.driver.kind,
      status,
      checkedAt: this.lastCheck?.at ?? null,
      sendEnabled: this.isSendEnabled(),
      needsTakeover: this.needsTakeover,
      takeoverReason: this.takeoverReason,
      warmupDay,
      warmupStage: warmupStageLabel(warmupDay),
      warmupUsedToday: this.sentTodayCount,
      warmupCapToday: dailyCap,
      dailyCap,
      sentToday: this.sentTodayCount,
      remainingToday: Math.max(0, dailyCap - this.sentTodayCount),
      allowlistMode,
      lastPollAt: this.lastPollAt,
      cdpConnected: this.lastCdpConnected,
      cdpReachable: this.debugEndpoint !== undefined ? this.debugEndpoint !== null : this.lastCdpConnected,
      uvxAvailable,
      playwrightAvailable,
      baseUrl: this.baseUrl,
      setupHint,
      instructions: setupHint,
    };
  }

  openDraft(input: GmailLocalSendInput): Promise<GmailLocalSendResult> {
    return this.dispatch({ ...input, mode: "draft" });
  }

  send(input: GmailLocalSendInput): Promise<GmailLocalSendResult> {
    return this.dispatch({ ...input, mode: "send" });
  }

  async dispatch(input: GmailLocalSendInput): Promise<GmailLocalSendResult> {
    const executedAt = new Date(this.clock.now()).toISOString();
    const account = (input.account?.trim() || this.account || "").toLowerCase() || null;
    const mode: GmailLocalMode = input.mode ?? "draft";
    const scopeKey = "paid:email:gmail_local";

    const fail = (
      resultMode: GmailLocalSendResult["mode"],
      status: GmailLocalSendResult["status"],
      reason: string,
      violations?: readonly string[],
    ): GmailLocalSendResult => ({
      ok: false,
      mode: resultMode,
      status,
      provider: "gmail_local",
      account,
      externalRef: null,
      threadId: null,
      reason,
      ...(violations ? { violations } : {}),
      executedAt,
    });

    if (!input.forceDryRun && input.idempotencyKey) {
      const prior = this.idempotencyReceipts.get(`${mode}:${input.idempotencyKey}`);
      if (prior?.ok && prior.mode === mode) return prior;
    }

    if (this.needsTakeover) {
      return fail(
        "needs_takeover",
        "needs_takeover",
        this.takeoverReason ?? "Gmail requires human takeover before resuming.",
      );
    }

    if (input.lockdown) {
      return fail(
        "blocked_policy",
        "blocked",
        "Campaign is in emergency lockdown; Gmail outbound is halted.",
      );
    }
    if (this.store && input.campaignId) {
      const campaign = await this.store.getCampaign(input.campaignId);
      if (campaign?.riskDial === "lockdown") {
        return fail(
          "blocked_policy",
          "blocked",
          `Campaign '${campaign.id}' is in emergency lockdown; Gmail outbound is halted.`,
        );
      }
    }

    const validated = validateGmailMessageFields({
      account,
      to: input.to,
      subject: input.subject,
      text: input.text,
    });
    if (!validated.ok) {
      return fail("blocked_policy", "blocked", validated.reason);
    }
    const { draft } = validated;
    const attachmentCheck = await validateAttachments(input.attachments, {
      attachmentRoot: input.attachmentRoot ?? this.attachmentRoot,
      requireAttachmentRoot: input.requireAttachmentRoot ?? this.requireAttachmentRoot,
      env: this.env,
    });
    if (!attachmentCheck.ok) {
      return fail("blocked_policy", "blocked", attachmentCheck.reason);
    }

    if (input.targetStopped) {
      return fail("blocked_stop", "blocked", "Blocked by inv_stop_fence_respected: target is marked STOP.");
    }
    const emailHash = keyedContactHash("email", draft.to, this.env);
    const runtimeSup = this.compliance.suppression.check({
      kind: "email",
      value: draft.to,
      scope: "marketing",
    });
    if (runtimeSup.suppressed && !runtimeSup.failClosed) {
      return fail(
        runtimeSup.record?.isMinor ? "blocked_policy" : "blocked_stop",
        "blocked",
        `Recipient suppressed (${runtimeSup.record?.reason ?? "suppression_sync"}).`,
      );
    }
    if (this.store && emailHash) {
      const storedSup = await this.store.isContactSuppressed(emailHash);
      if (storedSup) {
        return fail(
          storedSup.isMinor ? "blocked_policy" : "blocked_stop",
          "blocked",
          `Recipient suppressed in store (${storedSup.reason}).`,
        );
      }
      const human = input.humanId
        ? await this.store.getHuman(input.humanId)
        : await this.store.getHumanByHmac(emailHash);
      if (human?.stopped) {
        return fail("blocked_stop", "blocked", "Human contact is marked STOP.");
      }
      if (human?.banned || (human !== null && human.lowestAge !== null && human.lowestAge < 18)) {
        return fail("blocked_policy", "blocked", "Human contact is banned or underage.");
      }
    }
    if (this.bridge) {
      const fence = this.store && emailHash
        ? await checkContactEmailFence(this.bridge, this.store, emailHash, draft.to)
        : await this.bridge.checkContactFence({ email: draft.to, handleHash: emailHash });
      if (!fence.allowed) {
        return fail(
          fence.globallyStopped ? "blocked_stop" : "blocked_policy",
          "blocked",
          fence.reason ?? "Blocked by platform contact_fence.",
        );
      }
    }

    const allow = checkLiveSendAllowlist("email", draft.to, this.env);
    if (!allow.allowed) {
      return fail("blocked_policy", "blocked", allow.reason ?? "live_allowlist_blocked");
    }

    const isCommercial = input.isCommercial !== false;
    let finalText = draft.text;
    if (isCommercial && input.autoAppendCanSpamFooter !== false) {
      const preLint = this.compliance.lintCopy({
        channel: "email",
        transport: "gmail_local",
        subject: draft.subject,
        text: finalText,
        isCommercial: true,
        isAiGenerated: input.isAiGenerated !== false,
      });
      if (
        preLint.violations.includes("missing_postal_address") ||
        preLint.violations.includes("missing_unsubscribe_copy") ||
        preLint.violations.includes("missing_ai_disclosure")
      ) {
        const footerText = this.compliance.buildGmailLocalCanSpamFooter(draft.to, {
          appId: input.appId,
          brandName: input.brandName,
        });
        finalText = `${draft.text}\n\n${footerText}`;
      }
    }
    if (isCommercial) {
      if (input.recipientCountry) {
        const gate = this.compliance.evaluateGate("us_b2b_commercial_email", {
          hasHitlApproval: true,
          recipientCountry: input.recipientCountry,
          hasRecordedConsent: input.hasRecordedConsent,
        });
        if (!gate.allowed) {
          return fail("blocked_policy", "blocked", gate.reason);
        }
      }
      const lint = this.compliance.lintCopy({
        channel: "email",
        transport: "gmail_local",
        subject: draft.subject,
        text: finalText,
        isCommercial: true,
        isAiGenerated: input.isAiGenerated !== false,
      });
      if (!lint.ok) {
        return fail("blocked_policy", "blocked", `Copy lint failed: ${lint.violations.join(", ")}`, lint.violations);
      }
    }

    const leaks = this.leakGuard.check(`${draft.subject}\n${draft.text}`);
    if (leaks.length > 0) {
      return fail("blocked_policy", "blocked", `LeakGuard blocked outbound email: ${leaks.join(", ")}`, leaks);
    }

    if (isCommercial) {
      const entropyScope = `gmail_local:${input.campaignId ?? "default"}:email`;
      const entropy = this.compliance.checkTemplateEntropy(entropyScope, draft.text);
      if (!entropy.ok) {
        return fail("blocked_policy", "blocked", `Template entropy limit: ${entropy.reason ?? "near_duplicate"}`);
      }
    }

    using breakerCheck = this.compliance.acquireDispatch(scopeKey);
    if (!breakerCheck.allowed) {
      return fail("blocked_policy", "blocked", `Circuit breaker open for ${scopeKey}: ${breakerCheck.reason ?? "open"}`);
    }
    const aimdCheck = this.compliance.getAimd(scopeKey).canDispatch();
    if (!aimdCheck.allowed) {
      return fail("blocked_policy", "blocked", `AIMD backoff active for ${scopeKey} (${aimdCheck.waitMs}ms).`);
    }
    const isSelfSend = draft.to.toLowerCase() === draft.account.toLowerCase();
    const gcra = this.compliance.checkRateBudget({
      provider: scopeKey,
      accountId: draft.account,
      campaignId: input.campaignId,
      recipientKey: mode === "send" && !isSelfSend ? (emailHash ?? undefined) : undefined,
      accountLimit: 20,
      accountWindowMs: 3_600_000,
    });
    if (!gcra.allowed) {
      return fail("blocked_policy", "blocked", `GCRA rate limit exceeded (${gcra.retryAfterMs}ms).`);
    }

    this.refreshDayCounter();
    const warmupDay = this.effectiveWarmupDay();
    const dailyCap = gmailWarmupDailyCap(warmupDay, this.dailyCapOverride);
    const sendEnabled = this.isSendEnabled();
    const allowlistOnly = this.env["LIVE_TEST_CONFIRM_LIVE_SEND"] === "ALLOWLIST_ONLY";
    const policyGateOk = canDispatchLocalGmail(
      mode === "send" && !input.forceDryRun,
      sendEnabled,
      Boolean(draft.account),
      this.needsTakeover,
      allowlistOnly,
      allow.allowed,
      true,
      leaks.length === 0,
      this.sentTodayCount,
      dailyCap,
    );
    if (mode === "send" && this.sentTodayCount >= dailyCap) {
      return fail(
        "blocked_policy",
        "blocked",
        `Gmail daily warmup cap reached (${this.sentTodayCount}/${dailyCap} on warmup day ${warmupDay}).`,
      );
    }

    if (input.forceDryRun) {
      if (!policyGateOk) {
        return fail("blocked_policy", "blocked", "Blocked by local Gmail dispatch policy.");
      }
      const dryReceipt: GmailLocalSendResult = {
        ok: true,
        mode: "dry_run",
        status: "dry_run",
        provider: "gmail_local",
        account: draft.account,
        externalRef: `dryrun:gmail_local:${input.idempotencyKey ?? this.clock.now()}`,
        threadId: null,
        reason: "Dry-run receipt requested (all compliance gates passed; no browser opened).",
        executedAt,
      };
      return dryReceipt;
    }

    if (mode === "send" && !sendEnabled) {
      return fail(
        "blocked_policy",
        "blocked",
        "Local Gmail direct send requires MARKETING_GMAIL_SEND_ENABLED=1 and MARKETING_LIVE_SEND=1 (use mode: 'draft' for safe review).",
      );
    }

    if (!policyGateOk) {
      return fail(
        this.needsTakeover ? "needs_takeover" : "blocked_policy",
        this.needsTakeover ? "needs_takeover" : "blocked",
        "Blocked by local Gmail dispatch policy.",
      );
    }

    if (this.inFlight) {
      return fail("blocked_policy", "compose_unavailable", "Another local Gmail browser action is already running.");
    }

    if (mode === "send" && input.beforeSend) await input.beforeSend();
    if (this.inFlight) {
      return fail("blocked_policy", "compose_unavailable", "Another local Gmail browser action is already running.");
    }
    this.inFlight = true;
    const startMs = this.clock.now();
    try {
      const response = await this.driver.run({
        action: mode,
        mode,
        account: draft.account,
        accountIndex: input.accountIndex ?? this.accountIndex,
        baseUrl: this.baseUrl,
        to: draft.to,
        subject: draft.subject,
        text: finalText,
        attachments: attachmentCheck.files,
      }).catch(error => {
        breakerCheck.recordHttpOutcome({ ok: false, status: 503, latencyMs: Math.max(0, this.clock.now() - startMs) });
        throw error;
      });

      this.lastCdpConnected = Boolean(response.cdpConnected ?? this.lastCdpConnected);
      const latencyMs = Math.max(0, this.clock.now() - startMs);

      if (response.status === "needs_takeover" || response.status === "session_expired") {
        this.lastCheck = null;
        this.needsTakeover = true;
        this.takeoverReason = response.reason ?? failures.get(response.status) ?? "gmail_takeover_required";
        breakerCheck.recordHttpOutcome({ ok: false, status: 403, latencyMs });
        await this.persistState();
        return fail("needs_takeover", response.status, this.takeoverReason);
      }

      if (mode === "draft" && response.status === "open_for_review") {
        breakerCheck.recordHttpOutcome({ ok: true, status: 200, latencyMs });
        const receipt: GmailLocalSendResult = {
          ok: true,
          mode: "draft",
          status: "open_for_review",
          provider: "gmail_local",
          account: response.activeAccount ?? draft.account,
          externalRef: `gmail:draft:${input.idempotencyKey ?? this.clock.now()}`,
          threadId: response.threadId ?? null,
          reason: "Gmail compose draft is open for review in local Chrome.",
          executedAt,
        };
        if (input.idempotencyKey) {
          this.recordIdempotencyReceipt(`${mode}:${input.idempotencyKey}`, receipt);
          await this.persistState();
        }
        return receipt;
      }

      if (mode === "send" && response.status === "sent") {
        this.sentTodayCount += 1;
        breakerCheck.recordHttpOutcome({ ok: true, status: 200, latencyMs });
        const threadId = response.threadId ?? null;
        const externalRef = threadId
          ? `gmail:thread:${threadId}`
          : `gmail:sent:${input.idempotencyKey ?? this.clock.now()}`;
        const receipt: GmailLocalSendResult = {
          ok: true,
          mode: "send",
          status: "sent",
          provider: "gmail_local",
          account: response.activeAccount ?? draft.account,
          externalRef,
          threadId,
          reason: "Email sent locally via Gmail Chrome session.",
          executedAt,
        };
        if (input.idempotencyKey) {
          this.recordIdempotencyReceipt(`${mode}:${input.idempotencyKey}`, receipt);
        }
        await this.persistState();
        return receipt;
      }

      breakerCheck.recordHttpOutcome({ ok: false, status: 503, latencyMs });
      const uncertain = response.status === "check_open_draft" || response.status === "send_unconfirmed";
      return fail(
        uncertain ? "uncertain" : "blocked_policy",
        response.status,
        response.reason ?? failures.get(response.status) ?? `Local Gmail returned ${response.status}.`,
      );
    } finally {
      this.inFlight = false;
    }
  }

  async pollInbox(opts: {
    readonly query?: string;
    readonly limit?: number;
    readonly accountIndex?: number;
    readonly reconcile?: boolean;
  } = {}): Promise<GmailLocalPollResult> {
    const checkedAt = new Date(this.clock.now()).toISOString();
    const scopeKey = "paid:email:gmail_local";

    if (!this.account) {
      return {
        ok: false,
        status: "unconfigured",
        account: null,
        checkedAt,
        scanned: 0,
        messages: [],
        events: [],
        repliesCount: 0,
        bouncesCount: 0,
        stopsCount: 0,
        minorsCount: 0,
        replies: 0,
        bounces: 0,
        stops: 0,
        minors: 0,
        reason: "MARKETING_GMAIL_ACCOUNT is not configured.",
      };
    }

    if (this.needsTakeover) {
      return {
        ok: false,
        status: "needs_takeover",
        account: this.account,
        checkedAt,
        scanned: 0,
        messages: [],
        events: [],
        repliesCount: 0,
        bouncesCount: 0,
        stopsCount: 0,
        minorsCount: 0,
        replies: 0,
        bounces: 0,
        stops: 0,
        minors: 0,
        reason: this.takeoverReason ?? "Gmail requires human takeover before polling.",
      };
    }

    if (this.inFlight) {
      return {
        ok: false,
        status: "compose_unavailable",
        account: this.account,
        checkedAt,
        scanned: 0,
        messages: [],
        events: [],
        repliesCount: 0,
        bouncesCount: 0,
        stopsCount: 0,
        minorsCount: 0,
        replies: 0,
        bounces: 0,
        stops: 0,
        minors: 0,
        reason: "Another local Gmail browser action is already running.",
      };
    }

    this.inFlight = true;
    try {
      const response = await this.driver.run({
        action: "poll",
        account: this.account,
        accountIndex: opts.accountIndex ?? this.accountIndex,
        baseUrl: this.baseUrl,
        query: opts.query,
        limit: opts.limit ?? 25,
      });

      this.lastCdpConnected = Boolean(response.cdpConnected ?? this.lastCdpConnected);
      if (response.status === "needs_takeover" || response.status === "session_expired") {
        this.lastCheck = null;
        this.needsTakeover = true;
        this.takeoverReason = response.reason ?? failures.get(response.status) ?? "gmail_takeover_required";
        await this.persistState();
        return {
          ok: false,
          status: response.status,
          account: this.account,
          checkedAt,
          scanned: 0,
          messages: [],
          events: [],
          repliesCount: 0,
          bouncesCount: 0,
          stopsCount: 0,
          minorsCount: 0,
          replies: 0,
          bounces: 0,
          stops: 0,
          minors: 0,
          reason: this.takeoverReason,
        };
      }

      if (response.status !== "polled") {
        return {
          ok: false,
          status: response.status,
          account: this.account,
          checkedAt,
          scanned: 0,
          messages: [],
          events: [],
          repliesCount: 0,
          bouncesCount: 0,
          stopsCount: 0,
          minorsCount: 0,
          replies: 0,
          bounces: 0,
          stops: 0,
          minors: 0,
          reason: response.reason ?? failures.get(response.status) ?? `Poll failed (${response.status}).`,
        };
      }

      const rawClassified = (response.messages ?? []).map((raw) =>
        classifyPolledGmailMessage(raw, this.account),
      );
      const knownContactEmails = new Set<string>();
      let hasStoreTrackingData = false;
      if (this.store) {
        const candidateEmails = new Set<string>();
        for (const baseMsg of rawClassified) {
          const email =
            baseMsg.kind === "bounce"
              ? (baseMsg.bouncedRecipient ?? "").trim().toLowerCase()
              : baseMsg.fromEmail.trim().toLowerCase();
          if (email && email.includes("@")) candidateEmails.add(email);
        }
        if (typeof this.store.hasKnownContactEmails === "function") {
          const [matchedEmails, recentOutreach] = await Promise.all([
            this.store.hasKnownContactEmails([...candidateEmails]).catch(() => new Set<string>()),
            this.store.listOutreachMessages({ limit: 1 }).catch(() => []),
          ]);
          for (const email of matchedEmails) knownContactEmails.add(email);
          hasStoreTrackingData = knownContactEmails.size > 0 || recentOutreach.length > 0;
        } else {
          const [humans, vips, deals, recentOutreach] = await Promise.all([
            this.store.listHumans({ limit: 500 }).catch(() => []),
            this.store.listVipProspects({ limit: 500 }).catch(() => []),
            this.store.listBdDeals({ limit: 500 }).catch(() => []),
            this.store.listOutreachMessages({ limit: 1 }).catch(() => []),
          ]);
          for (const h of humans) {
            if (h.contactEmail) knownContactEmails.add(h.contactEmail.trim().toLowerCase());
          }
          for (const v of vips) {
            if (v.contactEmail) knownContactEmails.add(v.contactEmail.trim().toLowerCase());
          }
          for (const d of deals) {
            if (d.contactEmail) knownContactEmails.add(d.contactEmail.trim().toLowerCase());
          }
          hasStoreTrackingData = knownContactEmails.size > 0 || recentOutreach.length > 0;
        }
      }

      const classified: GmailPolledMessage[] = [];
      let repliesCount = 0;
      let bouncesCount = 0;
      let softBouncesCount = 0;
      let oooCount = 0;
      let softDeclinesCount = 0;
      let objectionsCount = 0;
      let stopsCount = 0;
      let minorsCount = 0;

      for (const baseMsg of rawClassified) {
        let matchedOutreachId: string | null = null;
        if (this.store && baseMsg.threadId) {
          const byRaw = await this.store.getOutreachMessageByExternalRef(baseMsg.threadId).catch(() => null);
          const byPrefixed = byRaw
            ? byRaw
            : await this.store
                .getOutreachMessageByExternalRef(`gmail:thread:${baseMsg.threadId}`)
                .catch(() => null);
          matchedOutreachId = byPrefixed?.id ?? null;
        }
        const contactToCheck =
          baseMsg.kind === "bounce" || baseMsg.kind === "soft_bounce"
            ? (baseMsg.bouncedRecipient ?? "").trim().toLowerCase()
            : baseMsg.fromEmail.trim().toLowerCase();
        const isKnownContact = Boolean(contactToCheck && knownContactEmails.has(contactToCheck));
        const isTracked = Boolean(matchedOutreachId || isKnownContact);
        const msg: GmailPolledMessage = {
          ...baseMsg,
          isTracked,
          matchedOutreachId,
        };
        classified.push(msg);

        if (msg.kind === "soft_bounce") {
          softBouncesCount += 1;
          continue;
        }
        if (msg.kind === "ooo") {
          oooCount += 1;
          continue;
        }
        if (!canReconcileGmailPollMessage(msg)) continue;

        if (msg.kind === "bounce") bouncesCount += 1;
        else if (msg.kind === "stop") stopsCount += 1;
        else if (msg.kind === "soft_decline") {
          softDeclinesCount += 1;
          stopsCount += 1;
        } else if (msg.kind === "underage") minorsCount += 1;
        else if (msg.kind === "objection") objectionsCount += 1;
        else repliesCount += 1;

        if (opts.reconcile === false) continue;

        if (msg.kind === "bounce" && msg.bouncedRecipient) {
          if (hasStoreTrackingData && !isTracked && msg.bouncedRecipient === this.account) {
            continue;
          }
          this.compliance.suppression.suppress({
            kind: "email",
            value: msg.bouncedRecipient,
            scope: "global",
            reason: "gmail_hard_bounce",
            source: "gmail_local",
          });
          if (isTracked) {
            this.compliance.recordHttpOutcome(scopeKey, { ok: false, status: 550, hardBounce: true });
          }
          if (this.store) {
            const hash = keyedContactHash("email", msg.bouncedRecipient, this.env);
            if (hash) {
              await this.store.recordContactSuppression({
                contactHash: hash,
                reason: "gmail_hard_bounce",
                sourceChannel: "gmail_local",
                isMinor: false,
              });
              await this.store.cancelPendingOutreachForContact({
                contactHash: hash,
                contactEmail: msg.bouncedRecipient,
                reason: "gmail_hard_bounce",
              });
            }
          }
        } else if (msg.kind === "stop" && msg.fromEmail && isGmailMailbox(msg.fromEmail)) {
          this.compliance.suppression.suppress({
            kind: "email",
            value: msg.fromEmail,
            scope: "global",
            reason: "gmail_reply_stop",
            source: "gmail_local",
          });
          this.compliance.recordHttpOutcome(scopeKey, { ok: true, stopped: true });
          if (this.store) {
            const hash = keyedContactHash("email", msg.fromEmail, this.env);
            if (hash) {
              await this.store.recordContactSuppression({
                contactHash: hash,
                reason: "gmail_reply_stop",
                sourceChannel: "gmail_local",
                isMinor: false,
              });
              await this.store.cancelPendingOutreachForContact({
                contactHash: hash,
                contactEmail: msg.fromEmail,
                reason: "gmail_reply_stop",
              });
            }
          }
        } else if (msg.kind === "soft_decline" && msg.fromEmail && isGmailMailbox(msg.fromEmail)) {
          this.compliance.suppression.suppress({
            kind: "email",
            value: msg.fromEmail,
            scope: "global",
            reason: "gmail_reply_soft_decline",
            source: "gmail_local",
          });
          if (this.store) {
            const hash = keyedContactHash("email", msg.fromEmail, this.env);
            if (hash) {
              await this.store.recordContactSuppression({
                contactHash: hash,
                reason: "gmail_reply_soft_decline",
                sourceChannel: "gmail_local",
                isMinor: false,
              });
              await this.store.cancelPendingOutreachForContact({
                contactHash: hash,
                contactEmail: msg.fromEmail,
                reason: "gmail_reply_soft_decline",
              });
            }
          }
        } else if (msg.kind === "underage" && msg.fromEmail && isGmailMailbox(msg.fromEmail)) {
          this.compliance.suppression.suppress({
            kind: "email",
            value: msg.fromEmail,
            scope: "global",
            reason: "gmail_reply_underage",
            source: "gmail_local",
            isMinor: true,
          });
          if (this.store) {
            const hash = keyedContactHash("email", msg.fromEmail, this.env);
            if (hash) {
              await this.store.recordContactSuppression({
                contactHash: hash,
                reason: "gmail_reply_underage",
                sourceChannel: "gmail_local",
                isMinor: true,
              });
              await this.store.cancelPendingOutreachForContact({
                contactHash: hash,
                contactEmail: msg.fromEmail,
                reason: "gmail_reply_underage",
              });
            }
          }
        }
      }

      this.lastPollAt = checkedAt;
      await this.persistState();
      return {
        ok: true,
        status: "polled",
        account: response.activeAccount ?? this.account,
        checkedAt,
        scanned: classified.length,
        messages: classified,
        events: classified,
        repliesCount,
        bouncesCount,
        softBouncesCount,
        oooCount,
        softDeclinesCount,
        objectionsCount,
        stopsCount,
        minorsCount,
        replies: repliesCount,
        bounces: bouncesCount,
        stops: stopsCount,
        minors: minorsCount,
      };
    } finally {
      this.inFlight = false;
    }
  }
}

export function sendViaLocalGmail(
  input: GmailLocalSendInput,
  opts?: GmailLocalAdapterOptions,
): Promise<GmailLocalSendResult> {
  return new GmailLocalAdapter(opts).dispatch(input);
}

export function pollLocalGmailInbox(
  opts?: GmailLocalAdapterOptions & { readonly query?: string; readonly limit?: number; readonly reconcile?: boolean },
): Promise<GmailLocalPollResult> {
  return new GmailLocalAdapter(opts).pollInbox({
    query: opts?.query,
    limit: opts?.limit,
    reconcile: opts?.reconcile,
  });
}

export function getLocalGmailStatus(
  opts?: GmailLocalAdapterOptions & { readonly probeBrowser?: boolean },
): Promise<GmailLocalStatus> {
  return new GmailLocalAdapter(opts).getStatus({ probeBrowser: opts?.probeBrowser });
}
