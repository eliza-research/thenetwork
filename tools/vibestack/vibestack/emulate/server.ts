import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

/** Header checked first for request-scoped namespace isolation. */
export const NAMESPACE_HEADER = "x-vibestack-namespace";

/** Cookie checked as fallback for request-scoped namespace isolation. */
export const NAMESPACE_COOKIE = "vibestack-ns";

/** Default namespace used when neither header nor cookie is present. */
export const DEFAULT_NAMESPACE = "default";

/** Startup configuration shared by stateful loopback HTTP+SSE emulator servers. */
export interface EmulatorOptions {
  readonly port?: number;
  readonly host?: string;
  readonly stateFile?: string;
  readonly defaultNamespace?: string;
  readonly maxBodyBytes?: number;
  readonly maxRequestLog?: number;
}

/** Running loopback HTTP+SSE emulator server handle with namespace-aware state access. */
export interface RunningEmulator<S> {
  readonly origin: string;
  readonly port: number;
  readonly defaultNamespace: string;
  getState(ns?: string): S;
  setState(next: S, ns?: string): void;
  reset(ns?: string): void;
  listNamespaces(): readonly string[];
  readonly sse: SseHub;
  readonly faults: FaultArmory;
  readonly requests: RequestLog;
  stop(): Promise<void>;
}

/** Armed fault rule returned by `/__control/fault` and matched against non-control requests. */
export interface FaultRule {
  readonly method?: string;
  readonly path: string;
  readonly namespace?: string;
  readonly status?: number;
  readonly retryAfter?: number;
  readonly body?: unknown;
  remaining: number;
  readonly delayMs?: number;
  readonly stall?: boolean;
}

/** Input accepted by {@link FaultArmory.arm}. */
export type FaultRuleInput = Omit<FaultRule, "remaining"> & { readonly remaining?: number };

/** Recorded wire request held in the emulator's ring buffer for `/__control/requests`. */
export interface RecordedRequest {
  readonly seq: number;
  readonly at: number;
  readonly namespace: string;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** Filter accepted by {@link RequestLog.list}. */
export interface RequestLogFilter {
  readonly path?: string;
  readonly method?: string;
  readonly namespace?: string;
}

/** Parsed incoming HTTP request with unified query + body parameter map. */
export interface ParsedRequest {
  readonly method: string;
  readonly url: URL;
  readonly pathname: string;
  readonly namespace: string;
  readonly explicitNamespace?: string;
  readonly cookies: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly body: unknown;
  readonly params: Readonly<Record<string, unknown>>;
}

/** Single Server-Sent Event frame dispatched through {@link SseHub}. */
export interface SseEnvelope {
  readonly id?: string;
  readonly event?: string;
  readonly data: unknown;
  readonly channel?: string;
  readonly namespace?: string;
}

interface SseClient {
  readonly res: ServerResponse;
  readonly filter?: (envelope: SseEnvelope) => boolean;
  readonly meta?: Readonly<Record<string, string>>;
}

/** Shared context passed into emulator route and control handlers. */
export interface EmulatorContext<S> {
  readonly namespace: string;
  getState(ns?: string): S;
  setState(next: S, ns?: string): void;
  reset(ns?: string): void;
  listNamespaces(): readonly string[];
  save(): void;
  readonly sse: SseHub;
  readonly faults: FaultArmory;
  readonly requests: RequestLog;
}

/** Emulator server specification consumed by {@link createEmulatorServer}. */
export interface EmulatorServerConfig<S> {
  readonly options?: EmulatorOptions;
  readonly createInitial: (namespace: string) => S;
  readonly serializeState?: (state: S) => unknown;
  readonly deserializeState?: (raw: unknown, namespace: string) => S;
  readonly defaultFaultBody?: (fault: FaultRule) => unknown;
  /** Optional per-route override for CORS `access-control-allow-headers` on `OPTIONS` preflight requests. */
  readonly preflightHeaders?: (pathname: string) => string | undefined;
  readonly onReset?: (
    params: Readonly<Record<string, unknown>>,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
  readonly onControl?: (
    req: ParsedRequest,
    res: ServerResponse,
    ctx: EmulatorContext<S>,
  ) => Promise<boolean> | boolean;
  readonly onRequest: (
    req: ParsedRequest,
    res: ServerResponse,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
  /** Optional HTTP `upgrade` handler (e.g. WebSocket voice/realtime emulators sharing the HTTP/control/fault plane). */
  readonly onUpgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
}

/** Permissive CORS headers allowing browser/Playwright/workerd clients to reach loopback emulators directly. */
export const CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Idempotency-Key, X-Vibestack-Namespace, X-Api-Key, b3, traceparent, tracestate",
  "access-control-expose-headers": "Retry-After, Content-Type, X-Vibestack-Namespace",
};

const DEFAULT_MAX_REQUEST_LOG = 500;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeNamespace(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function safeNamespaceOrDefault(candidate: string | undefined, defaultNamespace: string): string {
  return sanitizeNamespace(candidate) ?? defaultNamespace;
}

/** Error raised when an incoming HTTP body exceeds the emulator size limit. */
export class PayloadTooLargeError extends Error {
  constructor(limitBytes = DEFAULT_MAX_BODY_BYTES) {
    super(`Request body exceeds maximum size (${limitBytes} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

/** Safe own-property lookup on plain object dictionaries, preventing prototype chain reads. */
export function ownGet<T>(record: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined {
  if (record === undefined || key === undefined) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Evict the oldest keys from a mutable record once its size exceeds `max`. */
export function pruneRecordCap(record: Record<string, unknown>, max: number): void {
  const keys = Object.keys(record);
  if (keys.length <= max) return;
  for (const key of keys.slice(0, keys.length - max)) {
    delete record[key];
  }
}

/** Safe narrow to plain record. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Safe narrow to string. */
export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Safe narrow to finite number (parsing numeric strings from query/form payloads). */
export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Safe narrow to boolean (parsing `"true"`/`"false"`/`"1"`/`"0"` from query/form payloads). */
export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

/** Safe narrow to string array. */
export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

/** Safe narrow to finite number array (also accepting a single number). */
export function asNumberArray(value: unknown): number[] | undefined {
  const single = asNumber(value);
  if (single !== undefined) return [single];
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value) {
    const num = asNumber(item);
    if (num !== undefined) out.push(num);
  }
  return out;
}

/** Generate a URL-safe random token with a caller-specified prefix. */
export function randomToken(prefix: string, bytes = 18): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

/** Extract a Bearer token from normalized request headers. */
export function bearerToken(headers: Readonly<Record<string, string>>): string | undefined {
  const auth = ownGet(headers, "authorization");
  if (!auth) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1];
}

/** Verify an OAuth2 PKCE S256 verifier against its base64url challenge using timing-safe comparison. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const digest = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"), "utf8");
  const expected = Buffer.from(challenge, "utf8");
  if (digest.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(digest, expected);
}

/** Escape special HTML characters for safe rendering in OAuth consent or status pages. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Paginate an array using an opaque base64url offset cursor. */
export function paginateSlice<T>(
  items: readonly T[],
  cursor: string | undefined,
  limit: number,
): { readonly items: readonly T[]; readonly nextCursor: string; readonly hasMore: boolean } {
  const safeLimit = Math.max(1, Math.min(limit, 200));
  let offset = 0;
  if (cursor && cursor.length > 0) {
    const decoded = Number(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Number.isInteger(decoded) && decoded >= 0) offset = decoded;
  }
  const page = items.slice(offset, offset + safeLimit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < items.length;
  const nextCursor = hasMore ? Buffer.from(String(nextOffset), "utf8").toString("base64url") : "";
  return { items: page, nextCursor, hasMore };
}

/** Parse a `Cookie` header into a safe key-value map. */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const rawValue = part.slice(eq + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

/** Resolve request namespace from `x-vibestack-namespace` header, then `vibestack-ns` cookie, else default. Rejects prototype-polluting keys. */
export function resolveNamespace(
  headers: Readonly<Record<string, string>>,
  cookies: Readonly<Record<string, string>>,
  defaultNamespace = DEFAULT_NAMESPACE,
): { readonly namespace: string; readonly explicit?: string } {
  const safeDefault = sanitizeNamespace(defaultNamespace) ?? DEFAULT_NAMESPACE;
  const fromHeader = sanitizeNamespace(ownGet(headers, NAMESPACE_HEADER));
  if (fromHeader) return { namespace: fromHeader, explicit: fromHeader };
  const fromCookie = sanitizeNamespace(ownGet(cookies, NAMESPACE_COOKIE));
  if (fromCookie) return { namespace: fromCookie, explicit: fromCookie };
  return { namespace: safeDefault };
}

/** Write a JSON response with CORS headers. */
export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

/** Write an HTML response with CORS headers. */
export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "text/html; charset=utf-8",
    ...extraHeaders,
  });
  res.end(html);
}

/** Write an HTTP redirect response (302 by default) with CORS headers. */
export function sendRedirect(
  res: ServerResponse,
  location: string,
  extraHeaders?: Readonly<Record<string, string>>,
  status = 302,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...CORS_HEADERS, location, ...extraHeaders });
  res.end();
}

/** Write raw binary bytes (e.g. PNG, WAV, protobuf) with CORS headers and exact `content-length`. */
export function sendBytes(
  res: ServerResponse,
  status: number,
  data: Uint8Array | Buffer,
  contentType: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": contentType,
    "content-length": String(buf.byteLength),
    ...extraHeaders,
  });
  res.end(buf);
}

/** Format a single SSE envelope into wire frames. */
export function formatSseFrame(envelope: SseEnvelope): string {
  let frame = "";
  if (envelope.id !== undefined) frame += `id: ${envelope.id}\n`;
  if (envelope.event !== undefined) frame += `event: ${envelope.event}\n`;
  const payload = typeof envelope.data === "string" ? envelope.data : JSON.stringify(envelope.data);
  for (const line of payload.split(/\r?\n/)) {
    frame += `data: ${line}\n`;
  }
  frame += "\n";
  return frame;
}

/** Fan-out Server-Sent Events hub with optional per-client filters and reconnect replay. */
export class SseHub {
  readonly #clients = new Set<SseClient>();

  get size(): number {
    return this.#clients.size;
  }

  connect(
    res: ServerResponse,
    options?: {
      readonly filter?: (envelope: SseEnvelope) => boolean;
      readonly replay?: readonly SseEnvelope[];
      readonly meta?: Readonly<Record<string, string>>;
      readonly extraHeaders?: Readonly<Record<string, string>>;
    },
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const client: SseClient = { res, filter: options?.filter, meta: options?.meta };
    const cleanup = (): void => {
      this.#clients.delete(client);
    };
    res.on("error", () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
    res.on("close", cleanup);

    try {
      res.writeHead(200, {
        ...CORS_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        ...options?.extraHeaders,
      });
      res.flushHeaders();
      res.write(": connected\n\n");
      if (options?.replay) {
        for (const item of options.replay) {
          if (res.writableEnded || res.destroyed) break;
          if (!options.filter || options.filter(item)) {
            res.write(formatSseFrame(item));
          }
        }
      }
    } catch {
      cleanup();
      if (!res.destroyed) res.destroy();
      return;
    }

    if (res.writableEnded || res.destroyed) return;
    this.#clients.add(client);
  }

  broadcast(envelope: SseEnvelope): void {
    const wire = formatSseFrame(envelope);
    for (const client of [...this.#clients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.#clients.delete(client);
        continue;
      }
      if (!client.filter || client.filter(envelope)) {
        try {
          client.res.write(wire);
        } catch {
          this.#clients.delete(client);
          client.res.destroy();
        }
      }
    }
  }

  closeWhere(predicate: (meta: Readonly<Record<string, string>> | undefined) => boolean): void {
    for (const client of [...this.#clients]) {
      if (!predicate(client.meta)) continue;
      this.#clients.delete(client);
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.end();
        } catch {
          client.res.destroy();
        }
      }
    }
  }

  closeAll(): void {
    for (const client of [...this.#clients]) {
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.end();
        } catch {
          client.res.destroy();
        }
      }
    }
    this.#clients.clear();
  }
}

/** Fixed-capacity ring buffer capturing non-control wire requests. */
export class RequestLog {
  #seq = 0;
  readonly #items: RecordedRequest[] = [];
  readonly #capacity: number;

  constructor(capacity = DEFAULT_MAX_REQUEST_LOG) {
    this.#capacity = Math.max(1, capacity);
  }

  get size(): number {
    return this.#items.length;
  }

  record(req: ParsedRequest): RecordedRequest {
    const entry: RecordedRequest = {
      seq: ++this.#seq,
      at: Date.now(),
      namespace: req.namespace,
      method: req.method,
      path: req.pathname,
      query: req.query,
      headers: req.headers,
      body: req.body,
    };
    this.#items.push(entry);
    if (this.#items.length > this.#capacity) {
      this.#items.splice(0, this.#items.length - this.#capacity);
    }
    return entry;
  }

  list(filter?: string | RequestLogFilter): readonly RecordedRequest[] {
    if (!filter) return [...this.#items];
    const normalized: RequestLogFilter = typeof filter === "string" ? { path: filter } : filter;
    const upperMethod = normalized.method?.toUpperCase();
    return this.#items.filter((item) => {
      if (normalized.namespace && item.namespace !== normalized.namespace) return false;
      if (upperMethod && item.method !== upperMethod) return false;
      if (normalized.path && item.path !== normalized.path && !item.path.startsWith(normalized.path)) return false;
      return true;
    });
  }

  clear(namespace?: string): void {
    if (!namespace) {
      this.#items.length = 0;
      return;
    }
    for (let i = this.#items.length - 1; i >= 0; i -= 1) {
      if (this.#items[i]!.namespace === namespace) this.#items.splice(i, 1);
    }
  }
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += ".*";
      }
    } else if (ch === "?") {
      out += ".";
    } else if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

/** Match a request pathname against an exact path or glob pattern (`*`, `**`, `?`). */
export function matchesPathGlob(pattern: string, pathname: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return pathname === pattern;
  return globToRegExp(pattern).test(pathname);
}

/** Armed HTTP fault rule registry supporting `429 Retry-After`, `503`, custom bodies, latency `delayMs`, and stalls. */
export class FaultArmory {
  readonly #rules: FaultRule[] = [];

  arm(rule: FaultRuleInput): FaultRule {
    const remaining = rule.remaining ?? 1;
    const normalized: FaultRule = {
      method: rule.method?.toUpperCase(),
      path: rule.path,
      namespace: rule.namespace ? sanitizeNamespace(rule.namespace) : undefined,
      status: rule.status,
      retryAfter: rule.retryAfter,
      body: rule.body,
      remaining: Math.max(0, remaining),
      delayMs: rule.delayMs !== undefined && rule.delayMs > 0 ? rule.delayMs : undefined,
      stall: rule.stall,
    };
    if (normalized.remaining > 0) this.#rules.push(normalized);
    return normalized;
  }

  consume(method: string, pathname: string, namespace?: string): FaultRule | undefined {
    const upper = method.toUpperCase();
    for (let index = 0; index < this.#rules.length; index += 1) {
      const rule = this.#rules[index]!;
      if (rule.remaining <= 0) {
        this.#rules.splice(index, 1);
        index -= 1;
        continue;
      }
      const methodOk = !rule.method || rule.method === upper;
      const namespaceOk = !rule.namespace || rule.namespace === namespace;
      if (methodOk && namespaceOk && matchesPathGlob(rule.path, pathname)) {
        rule.remaining -= 1;
        if (rule.remaining <= 0) this.#rules.splice(index, 1);
        return rule;
      }
    }
    return undefined;
  }

  list(namespace?: string): readonly FaultRule[] {
    const matching = namespace ? this.#rules.filter((rule) => !rule.namespace || rule.namespace === namespace) : this.#rules;
    return matching.map((rule) => ({ ...rule }));
  }

  clear(namespace?: string, options?: { readonly includeUnscoped?: boolean }): void {
    if (!namespace) {
      this.#rules.length = 0;
      return;
    }
    const includeUnscoped = options?.includeUnscoped ?? false;
    for (let i = this.#rules.length - 1; i >= 0; i -= 1) {
      const ruleNs = this.#rules[i]!.namespace;
      if (ruleNs === namespace || (includeUnscoped && ruleNs === undefined)) {
        this.#rules.splice(i, 1);
      }
    }
  }
}

function normalizeHeaders(raw: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_KEYS.has(lower)) continue;
    if (typeof value === "string") out[lower] = value;
    else if (Array.isArray(value)) out[lower] = value.join(", ");
  }
  return out;
}

function stripForbiddenKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripForbiddenKeys(item));
  if (typeof value !== "object" || value === null) return value;
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = stripForbiddenKeys(entry);
  }
  return clean;
}

function parseRawBody(rawBody: string, contentType: string): unknown {
  if (rawBody.trim() === "") return undefined;
  const lower = contentType.toLowerCase();
  if (lower.includes("application/x-www-form-urlencoded")) {
    const form: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(rawBody)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      form[key] = value;
    }
    return form;
  }
  if (lower.includes("application/json") || rawBody.trimStart().startsWith("{") || rawBody.trimStart().startsWith("[")) {
    try {
      return stripForbiddenKeys(JSON.parse(rawBody) as unknown);
    } catch {
      return rawBody;
    }
  }
  return rawBody;
}

/** Read and parse an incoming Node HTTP request into query, body, namespace, cookies, and merged params. */
export async function parseRequest(
  req: IncomingMessage,
  options?: { readonly maxBodyBytes?: number; readonly defaultNamespace?: string },
): Promise<ParsedRequest> {
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const defaultNamespace = options?.defaultNamespace ?? DEFAULT_NAMESPACE;
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    query[key] = value;
  }
  const headers = normalizeHeaders(req.headers);
  const declaredLength = ownGet(headers, "content-length");
  if (declaredLength !== undefined) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
      throw new PayloadTooLargeError(maxBodyBytes);
    }
  }
  const cookies = parseCookies(ownGet(headers, "cookie"));
  const { namespace, explicit } = resolveNamespace(headers, cookies, defaultNamespace);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBodyBytes) throw new PayloadTooLargeError(maxBodyBytes);
    chunks.push(buffer);
  }
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const body = parseRawBody(rawBody, ownGet(headers, "content-type") ?? "");
  const bodyRecord = asRecord(body);
  const params: Record<string, unknown> = { ...query };
  if (bodyRecord !== undefined) {
    for (const [key, value] of Object.entries(bodyRecord)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      params[key] = value;
    }
  }
  return {
    method: (req.method ?? "GET").toUpperCase(),
    url,
    pathname: url.pathname,
    namespace,
    explicitNamespace: explicit,
    cookies,
    query,
    headers,
    rawBody,
    body,
    params,
  };
}

/** Atomically write JSON to disk using a `0o600` temp file + rename. */
export function saveJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, filePath);
  } catch (cause) {
    fs.rmSync(temp, { force: true });
    throw cause;
  }
}

interface PersistedNamespacesEnvelope {
  readonly __vibestackEmulatorState: 1;
  readonly namespaces: Record<string, unknown>;
}

function isPersistedEnvelope(value: unknown): value is PersistedNamespacesEnvelope {
  const rec = asRecord(value);
  return rec !== undefined && rec.__vibestackEmulatorState === 1 && asRecord(rec.namespaces) !== undefined;
}

function loadNamespacesFromFile<S>(
  stateFile: string | undefined,
  defaultNamespace: string,
  config: EmulatorServerConfig<S>,
): Map<string, S> {
  const map = new Map<string, S>();
  if (!stateFile) {
    map.set(defaultNamespace, config.createInitial(defaultNamespace));
    return map;
  }
  if (fs.existsSync(stateFile)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (isPersistedEnvelope(parsed)) {
      for (const [ns, raw] of Object.entries(parsed.namespaces)) {
        if (FORBIDDEN_KEYS.has(ns)) continue;
        map.set(ns, config.deserializeState ? config.deserializeState(raw, ns) : (raw as S));
      }
      if (!map.has(defaultNamespace)) {
        map.set(defaultNamespace, config.createInitial(defaultNamespace));
      }
      return map;
    }
    if (asRecord(parsed) === undefined) throw new Error(`Invalid emulator state file: ${stateFile}`);
    map.set(
      defaultNamespace,
      config.deserializeState ? config.deserializeState(parsed, defaultNamespace) : (parsed as S),
    );
    return map;
  }
  map.set(defaultNamespace, config.createInitial(defaultNamespace));
  saveNamespacesToFile(stateFile, map, config.serializeState);
  return map;
}

function saveNamespacesToFile<S>(
  stateFile: string | undefined,
  states: ReadonlyMap<string, S>,
  serializeState?: (state: S) => unknown,
): void {
  if (!stateFile) return;
  const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [ns, value] of states) {
    if (FORBIDDEN_KEYS.has(ns)) continue;
    namespaces[ns] = serializeState ? serializeState(value) : value;
  }
  const envelope: PersistedNamespacesEnvelope = {
    __vibestackEmulatorState: 1,
    namespaces,
  };
  saveJsonAtomic(stateFile, envelope);
}

function armFaultsFromParams(
  params: Readonly<Record<string, unknown>>,
  faults: FaultArmory,
  explicitNamespace?: string,
): void {
  if (asBoolean(params.clear) === true) {
    faults.clear(sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace);
    return;
  }
  const rulesRaw = Array.isArray(params.rules) ? params.rules : [params];
  for (const item of rulesRaw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const faultPath = asString(rec.path) ?? "*";
    const delayMs = asNumber(rec.delayMs ?? rec.delay_ms);
    const stall = asBoolean(rec.stall);
    const rawStatus = asNumber(rec.status);
    const status = rawStatus ?? (delayMs === undefined && !stall ? 503 : undefined);
    faults.arm({
      method: asString(rec.method),
      path: faultPath,
      namespace: sanitizeNamespace(asString(rec.namespace)) ?? explicitNamespace,
      status,
      retryAfter: asNumber(rec.retryAfter ?? rec.retry_after),
      body: rec.body,
      remaining: asNumber(rec.remaining ?? rec.count) ?? 1,
      delayMs,
      stall,
    });
  }
}

async function handleSharedControl<S>(
  parsed: ParsedRequest,
  res: ServerResponse,
  config: EmulatorServerConfig<S>,
  ctx: EmulatorContext<S>,
  resetAll: () => void,
  snapshotAll: () => Record<string, unknown>,
): Promise<boolean> {
  if (parsed.pathname === "/__control/reset" && parsed.method === "POST") {
    const targetNs = sanitizeNamespace(asString(parsed.params.namespace)) ?? parsed.explicitNamespace;
    if (asBoolean(parsed.params.all) === true) {
      resetAll();
    } else {
      const scopeNs = targetNs ?? ctx.namespace;
      ctx.reset(scopeNs);
    }
    await config.onReset?.(parsed.params, ctx);
    ctx.save();
    sendJson(res, 200, {
      ok: true,
      reset: true,
      namespace: asBoolean(parsed.params.all) ? "*" : (targetNs ?? ctx.namespace),
    });
    return true;
  }
  if (parsed.pathname === "/__control/requests" && parsed.method === "GET") {
    const queryNs = parsed.query.namespace;
    const namespaceFilter =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    const requests = ctx.requests.list({
      path: parsed.query.path,
      method: parsed.query.method,
      namespace: namespaceFilter,
    });
    sendJson(res, 200, { ok: true, requests });
    return true;
  }
  if (parsed.pathname === "/__control/state" && parsed.method === "GET") {
    if (asBoolean(parsed.query.all) === true) {
      sendJson(res, 200, { ok: true, namespaces: snapshotAll() });
      return true;
    }
    const targetNs = sanitizeNamespace(parsed.query.namespace) ?? ctx.namespace;
    const state = ctx.getState(targetNs);
    const snapshot = config.serializeState ? config.serializeState(state) : state;
    sendJson(res, 200, { ok: true, namespace: targetNs, state: snapshot });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "GET") {
    const queryNs = parsed.query.namespace;
    const targetNs =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    sendJson(res, 200, { ok: true, armed: ctx.faults.list(targetNs) });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "POST") {
    armFaultsFromParams(parsed.params, ctx.faults, parsed.explicitNamespace);
    sendJson(res, 200, { ok: true, armed: ctx.faults.list() });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "DELETE") {
    const queryNs = parsed.query.namespace ?? asString(parsed.params.namespace);
    const targetNs =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    ctx.faults.clear(targetNs);
    sendJson(res, 200, { ok: true, cleared: true, armed: ctx.faults.list() });
    return true;
  }
  if (config.onControl) {
    return await config.onControl(parsed, res, ctx);
  }
  return false;
}

/** Create and start a zero-dep stateful loopback HTTP+SSE emulator server with namespace isolation, fault injection, request log, and `/__control/*` plane. */
export async function createEmulatorServer<S>(config: EmulatorServerConfig<S>): Promise<RunningEmulator<S>> {
  const defaultNamespace = safeNamespaceOrDefault(config.options?.defaultNamespace, DEFAULT_NAMESPACE);
  const stateFile = config.options?.stateFile;
  const maxBodyBytes = config.options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const states = loadNamespacesFromFile(stateFile, defaultNamespace, config);
  const sse = new SseHub();
  const faults = new FaultArmory();
  const requests = new RequestLog(config.options?.maxRequestLog ?? DEFAULT_MAX_REQUEST_LOG);
  const pendingTimers = new Set<() => void>();
  let stopped = false;

  const sleepCancellable = (ms: number, res: ServerResponse): Promise<boolean> =>
    new Promise((resolve) => {
      if (stopped || res.destroyed || res.writableEnded) {
        resolve(false);
        return;
      }
      const cancel = (): void => {
        clearTimeout(timer);
        pendingTimers.delete(cancel);
        res.off("close", onClose);
        resolve(false);
      };
      const onClose = (): void => {
        cancel();
      };
      const timer = setTimeout(() => {
        pendingTimers.delete(cancel);
        res.off("close", onClose);
        resolve(!stopped && !res.destroyed && !res.writableEnded);
      }, ms);
      timer.unref();
      pendingTimers.add(cancel);
      res.once("close", onClose);
    });

  const getState = (ns?: string): S => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    const existing = states.get(safeNs);
    if (existing !== undefined) return existing;
    const fresh = config.createInitial(safeNs);
    states.set(safeNs, fresh);
    return fresh;
  };

  const setState = (next: S, ns?: string): void => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    states.set(safeNs, next);
  };

  const save = (): void => {
    saveNamespacesToFile(stateFile, states, config.serializeState);
  };

  const reset = (ns?: string): void => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    states.set(safeNs, config.createInitial(safeNs));
    faults.clear(safeNs, { includeUnscoped: true });
    requests.clear(safeNs);
    save();
  };

  const resetAll = (): void => {
    states.clear();
    states.set(defaultNamespace, config.createInitial(defaultNamespace));
    faults.clear();
    requests.clear();
    save();
  };

  const listNamespaces = (): readonly string[] => [...states.keys()].sort();

  const snapshotAll = (): Record<string, unknown> => {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [ns, value] of states) {
      if (FORBIDDEN_KEYS.has(ns)) continue;
      out[ns] = config.serializeState ? config.serializeState(value) : value;
    }
    return out;
  };

  const makeContext = (namespace: string): EmulatorContext<S> => ({
    namespace,
    getState: (ns = namespace) => getState(ns),
    setState: (next, ns = namespace) => setState(next, ns),
    reset: (ns = namespace) => reset(ns),
    listNamespaces,
    save,
    sse,
    faults,
    requests,
  });

  const upgradeSockets = new Set<Duplex>();

  const server = http.createServer((incoming, outgoing) => {
    void (async () => {
      if ((incoming.method ?? "GET").toUpperCase() === "OPTIONS") {
        const pathname = new URL(incoming.url ?? "/", "http://127.0.0.1").pathname;
        const customAllowed = config.preflightHeaders?.(pathname);
        const requested = incoming.headers["access-control-request-headers"];
        const allowHeaders =
          typeof customAllowed === "string" && customAllowed.trim() !== ""
            ? customAllowed
            : typeof requested === "string" && requested.trim() !== ""
              ? requested
              : undefined;
        const headers = allowHeaders ? { ...CORS_HEADERS, "access-control-allow-headers": allowHeaders } : CORS_HEADERS;
        outgoing.writeHead(204, headers);
        outgoing.end();
        return;
      }
      const parsed = await parseRequest(incoming, { maxBodyBytes, defaultNamespace });
      const ctx = makeContext(parsed.namespace);
      if (parsed.pathname.startsWith("/__control/")) {
        const handled = await handleSharedControl(parsed, outgoing, config, ctx, resetAll, snapshotAll);
        if (!handled) sendJson(outgoing, 404, { ok: false, error: "unknown_control_route" });
        return;
      }
      requests.record(parsed);
      const fault = faults.consume(parsed.method, parsed.pathname, parsed.namespace);
      if (fault) {
        if (fault.delayMs !== undefined && fault.delayMs > 0) {
          const stillAlive = await sleepCancellable(fault.delayMs, outgoing);
          if (!stillAlive) return;
        }
        if (fault.stall) return;
        if (fault.status !== undefined) {
          const extra = fault.retryAfter !== undefined ? { "retry-after": String(fault.retryAfter) } : undefined;
          const body = fault.body ?? config.defaultFaultBody?.(fault) ?? { ok: false, error: `http_${fault.status}` };
          sendJson(outgoing, fault.status, body, extra);
          return;
        }
      }
      if (stopped || outgoing.destroyed || outgoing.writableEnded) return;
      await config.onRequest(parsed, outgoing, ctx);
    })().catch((cause: unknown) => {
      if (cause instanceof PayloadTooLargeError) {
        sendJson(outgoing, 413, { ok: false, error: "payload_too_large" }, { connection: "close" });
        incoming.resume();
        return;
      }
      sendJson(outgoing, 500, { ok: false, error: "internal_error", detail: String(cause) });
    });
  });

  if (config.onUpgrade) {
    const handleUpgrade = config.onUpgrade;
    server.on("upgrade", (incoming, socket, head) => {
      if (stopped || socket.destroyed) {
        socket.destroy();
        return;
      }
      upgradeSockets.add(socket);
      const cleanup = (): void => {
        upgradeSockets.delete(socket);
      };
      socket.once("close", cleanup);
      socket.once("error", cleanup);
      const headers = normalizeHeaders(incoming.headers);
      const cookies = parseCookies(ownGet(headers, "cookie"));
      const { namespace } = resolveNamespace(headers, cookies, defaultNamespace);
      const ctx = makeContext(namespace);
      void Promise.resolve(handleUpgrade(incoming, socket, head, ctx)).catch(() => {
        cleanup();
        if (!socket.destroyed) socket.destroy();
      });
    });
  }

  const requestedPort = config.options?.port ?? 0;
  const host = config.options?.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://${host}:${port}`;
  return {
    origin,
    port,
    defaultNamespace,
    getState,
    setState,
    reset,
    listNamespaces,
    sse,
    faults,
    requests,
    stop: async () => {
      stopped = true;
      for (const cancel of [...pendingTimers]) cancel();
      pendingTimers.clear();
      sse.closeAll();
      for (const socket of [...upgradeSockets]) {
        if (!socket.destroyed) socket.destroy();
      }
      upgradeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
