import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import {
  CORS_HEADERS,
  createEmulatorServer,
  type EmulatorOptions,
  type ParsedRequest,
  type RunningEmulator,
  saveJsonAtomic,
} from "./server.ts";

// ---------------------------------------------------------------------------
// 1. Emulator verification manifest schema & contract hashing
// ---------------------------------------------------------------------------

/** Default manifest location relative to project root. */
export const DEFAULT_MANIFEST_PATH = "emulators/manifest.json";

export type EmulatorKind = "http" | "ws" | "llm" | "voice" | "image" | "maps" | "custom";
export type EmulatorProvider = "emulate-builtin" | "vibestack-custom" | "local-model" | "canned-fixture";
export type EmulatorVerificationStatus = "verified" | "unverified" | "stale";

/** Single emulated external service entry recorded in `emulators/manifest.json`. */
export interface EmulatorEntry {
  readonly service: string;
  readonly kind: EmulatorKind;
  readonly provider: EmulatorProvider;
  readonly baseUrlEnv: string;
  readonly docsUrl?: string;
  readonly files: readonly string[];
  readonly status: EmulatorVerificationStatus;
  readonly contractHash: string;
  readonly verifiedAt?: string;
  readonly verifiedEndpoints?: readonly string[];
  readonly capturesDir?: string;
  readonly notes?: string;
}

/** Root manifest schema persisted at `emulators/manifest.json`. */
export interface EmulatorManifest {
  readonly version: 1;
  readonly entries: readonly EmulatorEntry[];
}

/** Entry decorated with live hash resolution and staleness diagnostics. */
export interface ResolvedEmulatorEntry extends EmulatorEntry {
  readonly currentContractHash: string;
  readonly effectiveStatus: EmulatorVerificationStatus;
  readonly missingFiles: readonly string[];
  readonly reason?: string;
}

/** Summary of resolved verification statuses across all manifest entries. */
export interface ResolvedManifestStatus {
  readonly manifestPath: string;
  readonly exists: boolean;
  readonly entries: readonly ResolvedEmulatorEntry[];
  readonly summary: {
    readonly total: number;
    readonly verified: number;
    readonly unverified: number;
    readonly stale: number;
  };
}

const VALID_KINDS = new Set<string>(["http", "ws", "llm", "voice", "image", "maps", "custom"]);
const VALID_PROVIDERS = new Set<string>(["emulate-builtin", "vibestack-custom", "local-model", "canned-fixture"]);
const VALID_STATUSES = new Set<string>(["verified", "unverified", "stale"]);

function normalizeRelPosix(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function validateEntry(raw: unknown, index: number, source: string): EmulatorEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source}: entries[${index}] must be an object`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.service !== "string" || !rec.service.trim()) {
    throw new Error(`${source}: entries[${index}].service must be a non-empty string`);
  }
  if (typeof rec.kind !== "string" || !VALID_KINDS.has(rec.kind)) {
    throw new Error(`${source}: entries[${index}].kind must be one of ${[...VALID_KINDS].join(", ")}`);
  }
  if (typeof rec.provider !== "string" || !VALID_PROVIDERS.has(rec.provider)) {
    throw new Error(`${source}: entries[${index}].provider must be one of ${[...VALID_PROVIDERS].join(", ")}`);
  }
  if (typeof rec.baseUrlEnv !== "string") {
    throw new Error(`${source}: entries[${index}].baseUrlEnv must be a string`);
  }
  if (!Array.isArray(rec.files) || rec.files.some((f) => typeof f !== "string")) {
    throw new Error(`${source}: entries[${index}].files must be a string array`);
  }
  if (typeof rec.status !== "string" || !VALID_STATUSES.has(rec.status)) {
    throw new Error(`${source}: entries[${index}].status must be one of ${[...VALID_STATUSES].join(", ")}`);
  }
  if (typeof rec.contractHash !== "string") {
    throw new Error(`${source}: entries[${index}].contractHash must be a string`);
  }
  const verifiedEndpoints = Array.isArray(rec.verifiedEndpoints)
    ? rec.verifiedEndpoints.filter((ep): ep is string => typeof ep === "string")
    : undefined;

  return {
    service: rec.service.trim(),
    kind: rec.kind as EmulatorKind,
    provider: rec.provider as EmulatorProvider,
    baseUrlEnv: rec.baseUrlEnv,
    ...(typeof rec.docsUrl === "string" ? { docsUrl: rec.docsUrl } : {}),
    files: rec.files.map(normalizeRelPosix),
    status: rec.status as EmulatorVerificationStatus,
    contractHash: rec.contractHash,
    ...(typeof rec.verifiedAt === "string" ? { verifiedAt: rec.verifiedAt } : {}),
    ...(verifiedEndpoints ? { verifiedEndpoints } : {}),
    ...(typeof rec.capturesDir === "string" ? { capturesDir: normalizeRelPosix(rec.capturesDir) } : {}),
    ...(typeof rec.notes === "string" ? { notes: rec.notes } : {}),
  };
}

/** Load and validate `emulators/manifest.json` (returning an empty manifest if absent). */
export function loadManifest(root: string, manifestPath = DEFAULT_MANIFEST_PATH): EmulatorManifest {
  const fullPath = path.resolve(root, manifestPath);
  if (!fs.existsSync(fullPath)) {
    return { version: 1, entries: [] };
  }
  const raw: unknown = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${manifestPath}: manifest must be a JSON object`);
  }
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) {
    throw new Error(`${manifestPath}: unsupported manifest version ${String(rec.version)}`);
  }
  if (!Array.isArray(rec.entries)) {
    throw new Error(`${manifestPath}: entries must be an array`);
  }
  return {
    version: 1,
    entries: rec.entries.map((entry, idx) => validateEntry(entry, idx, manifestPath)),
  };
}

/** Atomically write `emulators/manifest.json` with deterministically sorted entries. */
export function saveManifest(root: string, manifest: EmulatorManifest, manifestPath = DEFAULT_MANIFEST_PATH): string {
  const fullPath = path.resolve(root, manifestPath);
  const sorted: EmulatorManifest = {
    version: 1,
    entries: [...manifest.entries].sort((a, b) => a.service.localeCompare(b.service)),
  };
  saveJsonAtomic(fullPath, sorted);
  return fullPath;
}

/** Return a new manifest with `entry` inserted or replacing the existing entry for `entry.service`. */
export function upsertManifestEntry(manifest: EmulatorManifest, entry: EmulatorEntry): EmulatorManifest {
  const filtered = manifest.entries.filter((e) => e.service !== entry.service);
  filtered.push(entry);
  filtered.sort((a, b) => a.service.localeCompare(b.service));
  return { version: 1, entries: filtered };
}

/** Compute deterministic SHA-256 hash over an emulator's source/fixture files relative to `root`. */
export function computeContractHash(root: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update("vibestack-emulator-contract-v1\0");
  const normalized = [...new Set(files.map(normalizeRelPosix))].sort();
  for (const rel of normalized) {
    const abs = path.resolve(root, rel);
    hash.update(`F:${rel}\0`);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      hash.update(fs.readFileSync(abs));
    } else {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Resolve every manifest entry against current files on disk.
 * Any `"verified"` entry whose current `contractHash` differs from its stored `contractHash`
 * (or whose referenced files are missing) automatically resolves to `"stale"`.
 */
export function resolveManifestStatus(
  root: string,
  manifest: EmulatorManifest,
  manifestPath = DEFAULT_MANIFEST_PATH,
): ResolvedManifestStatus {
  const fullPath = path.resolve(root, manifestPath);
  const exists = fs.existsSync(fullPath);

  let verified = 0;
  let unverified = 0;
  let stale = 0;

  const entries: ResolvedEmulatorEntry[] = manifest.entries.map((entry) => {
    const currentContractHash = computeContractHash(root, entry.files);
    const missingFiles = entry.files.filter((rel) => {
      const abs = path.resolve(root, rel);
      return !fs.existsSync(abs) || !fs.statSync(abs).isFile();
    });

    let effectiveStatus: EmulatorVerificationStatus = entry.status;
    let reason: string | undefined;

    if (entry.status === "verified") {
      if (missingFiles.length > 0) {
        effectiveStatus = "stale";
        reason = `missing emulator files: ${missingFiles.join(", ")}`;
      } else if (entry.contractHash !== currentContractHash) {
        effectiveStatus = "stale";
        reason = "contractHash changed since last verification";
      }
    } else if (entry.status === "unverified") {
      reason = "unverified against real API";
    } else if (entry.status === "stale") {
      reason = "marked stale; re-verify against real API";
    }

    if (effectiveStatus === "verified") verified += 1;
    else if (effectiveStatus === "unverified") unverified += 1;
    else stale += 1;

    return {
      ...entry,
      currentContractHash,
      effectiveStatus,
      missingFiles,
      ...(reason ? { reason } : {}),
    };
  });

  return {
    manifestPath: normalizeRelPosix(manifestPath),
    exists,
    entries,
    summary: {
      total: entries.length,
      verified,
      unverified,
      stale,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. External service codebase auditor
// ---------------------------------------------------------------------------

/** Single external-service reference discovered in source code. */
export interface ExternalServiceReference {
  readonly kind: "url" | "env" | "sdk";
  readonly service: string;
  readonly value: string;
  readonly file: string;
  readonly line: number;
}

/** Aggregated external service finding cross-referenced against `emulators/manifest.json`. */
export interface AuditedExternalService {
  readonly service: string;
  readonly covered: boolean;
  readonly manifestEntry?: ResolvedEmulatorEntry;
  readonly references: readonly ExternalServiceReference[];
}

/** Full result returned by {@link auditExternalServices}. */
export interface ExternalServiceAudit {
  readonly ok: boolean;
  readonly root: string;
  readonly scannedFiles: number;
  readonly manifest: ResolvedManifestStatus;
  readonly services: readonly AuditedExternalService[];
  readonly covered: readonly AuditedExternalService[];
  readonly uncovered: readonly AuditedExternalService[];
}

/** Options for {@link auditExternalServices}. */
export interface AuditExternalServicesOptions {
  readonly manifestPath?: string;
  /** Override directories to scan (relative to `root`). Defaults to workspace `src/` directories. */
  readonly scanDirs?: readonly string[];
}

const KNOWN_SDK_TO_SERVICE: Readonly<Record<string, string>> = {
  openai: "openai",
  "@anthropic-ai/sdk": "anthropic",
  "@google/genai": "google-ai",
  "@google/generative-ai": "google-ai",
  stripe: "stripe",
  "@slack/web-api": "slack",
  "@slack/bolt": "slack",
  cartesia: "cartesia",
  "@cartesia/cartesia-js": "cartesia",
  "google-maps": "google-maps",
  "@googlemaps/google-maps-services-js": "google-maps",
  googleapis: "google",
  twilio: "twilio",
  resend: "resend",
  "@sendgrid/mail": "sendgrid",
  elevenlabs: "elevenlabs",
  "@elevenlabs/elevenlabs-js": "elevenlabs",
  "@deepgram/sdk": "deepgram",
  "livekit-server-sdk": "livekit",
  "livekit-client": "livekit",
  cloudflare: "cloudflare",
  "@linear/sdk": "linear",
  octokit: "github",
  grammy: "telegram",
  telegraf: "telegram",
  "node-telegram-bot-api": "telegram",
  "@clerk/backend": "clerk",
  "posthog-node": "posthog",
  "@sentry/node": "sentry",
  algoliasearch: "algolia",
  "@upstash/redis": "upstash",
  "firebase-admin": "firebase",
};

const KNOWN_HOST_TO_SERVICE: readonly [RegExp, string][] = [
  [/openai\.com$/i, "openai"],
  [/anthropic\.com$/i, "anthropic"],
  [/cerebras\.ai$/i, "cerebras"],
  [/stripe\.com$/i, "stripe"],
  [/slack\.com$/i, "slack"],
  [/telegram\.org$/i, "telegram"],
  [/cartesia\.ai$/i, "cartesia"],
  [/maps\.googleapis\.com$/i, "google-maps"],
  [/maps\.google\.com$/i, "google-maps"],
  [/googleapis\.com$/i, "google"],
  [/twilio\.com$/i, "twilio"],
  [/resend\.com$/i, "resend"],
  [/elevenlabs\.io$/i, "elevenlabs"],
  [/deepgram\.com$/i, "deepgram"],
  [/cloudflare\.com$/i, "cloudflare"],
  [/github\.com$/i, "github"],
  [/linear\.app$/i, "linear"],
];

const IGNORED_URL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "example.com",
  "example.org",
  "example.net",
  "www.w3.org",
  "w3.org",
  "json-schema.org",
  "spdx.org",
  "developer.mozilla.org",
  "schemas.xmlsoap.org",
]);

const SKIP_DIR_NAMES = new Set(["node_modules", "dist", "gen", ".git", ".cache", ".spec-cache", ".studio", "coverage"]);
const SOURCE_FILE_RE = /\.(?:[mc]?ts|tsx|[mc]?jsx?|vibex?)$/;
const IMPORT_SPECIFIER_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
const URL_LITERAL_RE = /["'`]((?:https|wss):\/\/[^\s"'`<>)]+)["'`]/g;
const ENV_PATTERN_RE = /\b([A-Z][A-Z0-9_]{1,40}_(?:API_KEY|BASE_URL|API_URL|SECRET_KEY|WEBHOOK_SECRET|ACCESS_TOKEN|BOT_TOKEN))\b/g;

function normalizeServiceSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll("_", "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function inferServiceFromSdk(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return undefined;
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
  if (Object.hasOwn(KNOWN_SDK_TO_SERVICE, pkgName)) return KNOWN_SDK_TO_SERVICE[pkgName];
  if (pkgName.startsWith("@aws-sdk/")) return "aws";
  if (pkgName.startsWith("@octokit/")) return "github";
  return undefined;
}

const SKIP_FIXTURE_FILE_RE = /\.(?:meta|stories)\.[mc]?[tj]sx?$/i;

function isReservedRfc2606Host(lowerHost: string): boolean {
  return (
    lowerHost === "invalid" ||
    lowerHost.endsWith(".invalid") ||
    lowerHost === "example" ||
    lowerHost.endsWith(".example") ||
    lowerHost === "test" ||
    lowerHost.endsWith(".test") ||
    lowerHost === "localhost" ||
    lowerHost.endsWith(".localhost") ||
    lowerHost.endsWith(".local")
  );
}

function inferServiceFromHost(hostname: string, pathname: string): string | undefined {
  const lower = hostname.toLowerCase();
  if (IGNORED_URL_HOSTS.has(lower) || isReservedRfc2606Host(lower)) return undefined;
  if (lower === "maps.googleapis.com" || (lower.endsWith("googleapis.com") && pathname.includes("/maps"))) {
    return "google-maps";
  }
  for (const [regex, service] of KNOWN_HOST_TO_SERVICE) {
    if (regex.test(lower)) return service;
  }
  const labels = lower.split(".").filter(Boolean);
  if (labels.length >= 2) {
    const core = labels[labels.length - 2]!;
    if (core && core !== "co" && core !== "com") return normalizeServiceSlug(core);
  }
  return normalizeServiceSlug(lower);
}

function inferServiceFromEnv(envVar: string): string {
  const stripped = envVar.replace(
    /_(?:API_KEY|BASE_URL|API_URL|SECRET_KEY|WEBHOOK_SECRET|ACCESS_TOKEN|BOT_TOKEN)$/,
    "",
  );
  return normalizeServiceSlug(stripped);
}

function discoverSrcDirs(root: string): string[] {
  const dirs: string[] = [];
  const candidate = (rel: string): void => {
    const full = path.join(root, rel);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) dirs.push(rel);
  };
  candidate("src");
  for (const group of ["apps", "packages"]) {
    const groupPath = path.join(root, group);
    if (!fs.existsSync(groupPath) || !fs.statSync(groupPath).isDirectory()) continue;
    for (const entry of fs.readdirSync(groupPath, { withFileTypes: true })) {
      if (entry.isDirectory()) candidate(`${group}/${entry.name}/src`);
    }
  }
  return dirs.sort();
}

function walkSourceFiles(root: string, relDir: string, out: string[]): void {
  const fullDir = path.resolve(root, relDir);
  if (!fs.existsSync(fullDir)) return;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const childRel = normalizeRelPosix(path.posix.join(normalizeRelPosix(relDir), entry.name));
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "tests" || entry.name === "__tests__") continue;
      walkSourceFiles(root, childRel, out);
    } else if (
      entry.isFile() &&
      SOURCE_FILE_RE.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !SKIP_FIXTURE_FILE_RE.test(entry.name)
    ) {
      out.push(childRel);
    }
  }
}

function entryCoversService(entry: ResolvedEmulatorEntry, service: string, refs: readonly ExternalServiceReference[]): boolean {
  const entrySlug = normalizeServiceSlug(entry.service);
  if (entrySlug === service) return true;
  if (entry.baseUrlEnv) {
    if (inferServiceFromEnv(entry.baseUrlEnv) === service) return true;
    for (const ref of refs) {
      if (ref.kind === "env" && ref.value === entry.baseUrlEnv) return true;
    }
  }
  return false;
}

/**
 * Scan workspace `src/` files for external URLs, `*_API_KEY`/`*_BASE_URL` env patterns, and external SDK imports,
 * cross-referencing against `emulators/manifest.json` to flag uncovered external services.
 */
export function auditExternalServices(root: string, options?: AuditExternalServicesOptions): ExternalServiceAudit {
  const resolvedRoot = path.resolve(root);
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const manifestData = loadManifest(resolvedRoot, manifestPath);
  const resolvedManifest = resolveManifestStatus(resolvedRoot, manifestData, manifestPath);

  const scanDirs = options?.scanDirs ? [...options.scanDirs] : discoverSrcDirs(resolvedRoot);
  const files: string[] = [];
  for (const dir of scanDirs) walkSourceFiles(resolvedRoot, dir, files);
  files.sort();

  const byService = new Map<string, ExternalServiceReference[]>();
  const record = (ref: ExternalServiceReference): void => {
    const list = byService.get(ref.service) ?? [];
    if (!list.some((item) => item.kind === ref.kind && item.value === ref.value && item.file === ref.file && item.line === ref.line)) {
      list.push(ref);
      byService.set(ref.service, list);
    }
  };

  const stripInlineComment = (line: string): string => {
    let quote: string | undefined;
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quote) {
        if (ch === "\\") escaped = true;
        else if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") {
        return line.slice(0, i);
      }
    }
    return line;
  };

  for (const relFile of files) {
    const content = fs.readFileSync(path.join(resolvedRoot, relFile), "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]!;
      const trimmed = rawLine.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      const line = stripInlineComment(rawLine);
      if (!line.trim()) continue;
      const lineNo = i + 1;

      IMPORT_SPECIFIER_RE.lastIndex = 0;
      for (const match of line.matchAll(IMPORT_SPECIFIER_RE)) {
        const specifier = match[1]!;
        const service = inferServiceFromSdk(specifier);
        if (service) {
          record({ kind: "sdk", service, value: specifier, file: relFile, line: lineNo });
        }
      }

      URL_LITERAL_RE.lastIndex = 0;
      for (const match of line.matchAll(URL_LITERAL_RE)) {
        const rawUrl = match[1]!;
        // Ignore template strings with bare variables before hostname
        if (rawUrl.includes("${")) {
          const prefix = rawUrl.split("${")[0]!;
          if (!/^https?:\/\/[^/]+/.test(prefix) && !/^wss?:\/\/[^/]+/.test(prefix)) continue;
        }
        try {
          const parsed = new URL(rawUrl.replace(/\$\{[^}]+\}/g, "placeholder"));
          const service = inferServiceFromHost(parsed.hostname, parsed.pathname);
          if (service) {
            record({ kind: "url", service, value: rawUrl, file: relFile, line: lineNo });
          }
        } catch {
          // Skip invalid URL literals
        }
      }

      ENV_PATTERN_RE.lastIndex = 0;
      for (const match of line.matchAll(ENV_PATTERN_RE)) {
        const envName = match[1]!;
        const service = inferServiceFromEnv(envName);
        if (service && service !== "app" && service !== "vite" && service !== "public" && service !== "node") {
          record({ kind: "env", service, value: envName, file: relFile, line: lineNo });
        }
      }
    }
  }

  const services: AuditedExternalService[] = [];
  for (const service of [...byService.keys()].sort()) {
    const references = byService.get(service)!;
    const manifestEntry = resolvedManifest.entries.find((entry) => entryCoversService(entry, service, references));
    services.push({
      service,
      covered: manifestEntry !== undefined,
      ...(manifestEntry ? { manifestEntry } : {}),
      references,
    });
  }

  const covered = services.filter((s) => s.covered);
  const uncovered = services.filter((s) => !s.covered);

  return {
    ok: uncovered.length === 0,
    root: resolvedRoot,
    scannedFiles: files.length,
    manifest: resolvedManifest,
    services,
    covered,
    uncovered,
  };
}

// ---------------------------------------------------------------------------
// 3. Interop adapter for `vercel-labs/emulate` (`emulate` / `@emulators/core`)
// ---------------------------------------------------------------------------

/** Minimal Fetch-compatible handler interface matching `@emulators/core` and Web Fetch emulators. */
export interface FetchEmulatorLike {
  readonly name?: string;
  fetch(request: Request): Response | Promise<Response>;
  reset?(): void | Promise<void>;
  snapshot?(): unknown | Promise<unknown>;
  restore?(snapshot: unknown): void | Promise<void>;
}

/** Function or object accepted by {@link wrapEmulateService}. */
export type EmulateServiceInput = ((request: Request) => Response | Promise<Response>) | FetchEmulatorLike;

/** Options for {@link wrapEmulateService}. */
export interface WrapEmulateServiceOptions {
  readonly service: string;
  readonly target: EmulateServiceInput;
  readonly options?: EmulatorOptions;
}

/** Running Vibestack-wrapped server over an external Fetch/`vercel-labs/emulate` handler. */
export interface WrappedEmulateService extends RunningEmulator<{ readonly service: string; readonly requests: number }> {
  readonly service: string;
}

function toFetchHandler(target: EmulateServiceInput): FetchEmulatorLike {
  if (typeof target === "function") {
    return { fetch: target };
  }
  return target;
}

async function writeFetchResponse(fetchRes: Response, outgoing: ServerResponse): Promise<void> {
  if (outgoing.writableEnded || outgoing.destroyed) return;
  const headers: Record<string, string | string[]> = { ...CORS_HEADERS };
  const setCookies = typeof fetchRes.headers.getSetCookie === "function" ? fetchRes.headers.getSetCookie() : [];
  fetchRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "set-cookie") return;
    headers[lower] = value;
  });
  if (setCookies.length > 0) {
    headers["set-cookie"] = setCookies;
  }
  const arrayBuf = await fetchRes.arrayBuffer();
  const body = Buffer.from(arrayBuf);
  headers["content-length"] = String(body.byteLength);
  outgoing.writeHead(fetchRes.status, headers);
  outgoing.end(body);
}

function toWebRequest(parsed: ParsedRequest, origin: string): Request {
  const effectiveOrigin = parsed.headers.host ? `http://${parsed.headers.host}` : origin;
  const url = new URL(parsed.url.pathname + parsed.url.search, effectiveOrigin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(parsed.headers)) {
    if (k === "host" || k === "content-length") continue;
    headers.set(k, v);
  }
  headers.set("x-vibestack-namespace", parsed.namespace);
  const hasBody = parsed.method !== "GET" && parsed.method !== "HEAD" && parsed.rawBody.length > 0;
  return new Request(url.toString(), {
    method: parsed.method,
    headers,
    ...(hasBody ? { body: parsed.rawBody } : {}),
  });
}

/**
 * Wrap a `vercel-labs/emulate` (`@emulators/core`) or standard Web Fetch emulator handler inside
 * Vibestack's loopback HTTP server, adding `/__control/*`, `FaultArmory`, `RequestLog`, and namespace headers.
 */
export async function wrapEmulateService(config: WrapEmulateServiceOptions): Promise<WrappedEmulateService> {
  const handler = toFetchHandler(config.target);
  const serviceName = config.service || handler.name || "emulate-service";
  let boundOrigin = `http://${config.options?.host ?? "127.0.0.1"}:${config.options?.port ?? 0}`;

  const running = await createEmulatorServer<{ readonly service: string; readonly requests: number }>({
    options: config.options,
    createInitial: () => ({ service: serviceName, requests: 0 }),
    onReset: async () => {
      if (handler.reset) await handler.reset();
    },
    onRequest: async (req, res, ctx) => {
      const current = ctx.getState();
      ctx.setState({ service: current.service, requests: current.requests + 1 });
      const webReq = toWebRequest(req, boundOrigin);
      const webRes = await handler.fetch(webReq);
      await writeFetchResponse(webRes, res);
    },
  });
  boundOrigin = running.origin;

  return {
    ...running,
    service: serviceName,
  };
}
