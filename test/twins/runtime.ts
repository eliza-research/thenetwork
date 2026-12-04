import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { SimClock, type Clock } from "../../packages/core/src/clock.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { nodeReadable } from "../../packages/core/src/runtime/streams.ts";
import type { LoopbackTlsBundle } from "./tls.ts";

export interface TrafficRecord {
  readonly id: number;
  readonly service: string;
  readonly namespace?: string;
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly requestHeaders: Record<string, string>;
  readonly requestBodyText: string;
  readonly requestBodyBytes: number;
  readonly status: number;
  readonly responseHeaders: Record<string, string>;
  readonly responseBodyText: string;
  readonly latencyMs: number;
  readonly timestampMs: number;
  readonly faultApplied?: string;
}

export interface FaultRule {
  id?: string;
  method?: string;
  path?: string | RegExp;
  namespace?: string;
  after?: number;
  times?: number;
  predicate?: (req: Request, body: Uint8Array) => boolean;
  delayMs?: number;
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  retryAfterSec?: number;
  retryAfterDateMs?: number;
  malformedJson?: boolean | string;
  tcpDrop?: boolean;
  timeout?: boolean;
}

export interface ControlFaultView {
  readonly method?: string;
  readonly path: string;
  readonly namespace?: string;
  readonly status?: number;
  readonly retryAfter?: number;
  readonly body?: unknown;
  readonly remaining: number;
  readonly delayMs?: number;
  readonly stall?: boolean;
}

interface ActiveFault {
  readonly rule: FaultRule;
  seen: number;
  applied: number;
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

function matchesFaultPath(pattern: string | RegExp, pathname: string): boolean {
  if (typeof pattern !== "string") return pattern.test(pathname);
  if (pattern === "*" || pattern === "**") return true;
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(pathname);
  }
  return pathname === pattern;
}

export class FaultInjector {
  private readonly rules: ActiveFault[] = [];

  add(rule: FaultRule): void {
    if (rule.times !== undefined && Math.floor(rule.times) <= 0) return;
    this.rules.push({ rule, seen: 0, applied: 0 });
  }

  list(namespace?: string): readonly ControlFaultView[] {
    const filtered = namespace
      ? this.rules.filter((e) => !e.rule.namespace || e.rule.namespace === namespace)
      : this.rules;
    return filtered.map((e) => {
      const { rule } = e;
      const remaining = rule.times !== undefined ? Math.max(0, rule.times - e.applied) : Number.POSITIVE_INFINITY;
      return {
        ...(rule.method ? { method: rule.method.toUpperCase() } : {}),
        path: typeof rule.path === "string" ? rule.path : rule.path ? rule.path.source : "*",
        ...(rule.namespace ? { namespace: rule.namespace } : {}),
        ...(rule.status !== undefined ? { status: rule.status } : {}),
        ...(rule.retryAfterSec !== undefined ? { retryAfter: rule.retryAfterSec } : {}),
        ...(rule.body !== undefined ? { body: rule.body } : {}),
        remaining: Number.isFinite(remaining) ? remaining : 999_999,
        ...(rule.delayMs !== undefined ? { delayMs: rule.delayMs } : {}),
        ...(rule.timeout ? { stall: true } : {}),
      };
    });
  }

  clear(namespace?: string, options?: { readonly includeUnscoped?: boolean }): void {
    if (!namespace) {
      this.rules.length = 0;
      return;
    }
    const includeUnscoped = options?.includeUnscoped ?? false;
    for (let i = this.rules.length - 1; i >= 0; i -= 1) {
      const ruleNs = this.rules[i]!.rule.namespace;
      if (ruleNs === namespace || (includeUnscoped && ruleNs === undefined)) {
        this.rules.splice(i, 1);
      }
    }
  }

  match(req: Request, body: Uint8Array, pathname: string, namespace?: string): FaultRule | undefined {
    for (let i = 0; i < this.rules.length; i++) {
      const entry = this.rules[i]!;
      const { rule } = entry;
      if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) continue;
      if (rule.namespace && rule.namespace !== namespace) continue;
      if (rule.path !== undefined && !matchesFaultPath(rule.path, pathname)) continue;
      if (rule.predicate && !rule.predicate(req, body)) continue;

      entry.seen++;
      if (rule.after !== undefined && entry.seen <= rule.after) continue;
      if (rule.times !== undefined && entry.applied >= rule.times) continue;

      entry.applied++;
      if (rule.times !== undefined && entry.applied >= rule.times) {
        this.rules.splice(i, 1);
      }
      return rule;
    }
    return undefined;
  }
}

export class TrafficRecorder {
  private readonly records: TrafficRecord[] = [];
  private readonly maxRecords: number;
  private nextId = 1;

  constructor(maxRecords = 10_000) {
    this.maxRecords = Math.max(1, Math.floor(maxRecords));
  }

  record(entry: Omit<TrafficRecord, "id">): TrafficRecord {
    const full: TrafficRecord = { id: this.nextId++, ...entry };
    if (this.records.length >= this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords + 1);
    }
    this.records.push(full);
    return full;
  }

  list(service?: string): readonly TrafficRecord[] {
    return service ? this.records.filter((r) => r.service === service) : [...this.records];
  }

  clear(service?: string, namespace?: string): void {
    if (!service && !namespace) {
      this.records.length = 0;
      return;
    }
    for (let i = this.records.length - 1; i >= 0; i--) {
      const rec = this.records[i]!;
      const serviceMatch = !service || rec.service === service;
      const nsMatch = !namespace || (rec.namespace ?? "default") === namespace;
      if (serviceMatch && nsMatch) this.records.splice(i, 1);
    }
  }
}

export interface TwinHandlerContext {
  readonly req: Request;
  readonly url: URL;
  readonly bodyBytes: Uint8Array;
  readonly bodyText: string;
  readonly clock: Clock;
  readonly service: string;
  readonly namespace: string;
}

export type TwinHandler = (ctx: TwinHandlerContext) => Response | Promise<Response>;

export interface TwinServerOptions {
  readonly service: string;
  readonly clock?: Clock;
  readonly traffic?: TrafficRecorder;
  readonly tls?: LoopbackTlsBundle;
  readonly transport?: "serveHttp" | "rawHttp";
  readonly handler: TwinHandler;
  readonly onReset?: (namespace: string, all: boolean) => void | Promise<void>;
  readonly getState?: (namespace: string) => unknown | Promise<unknown>;
}

export interface TwinServer {
  readonly service: string;
  readonly port: number;
  readonly url: string;
  readonly origin: string;
  readonly protocol: "http" | "https";
  readonly faults: FaultInjector;
  readonly traffic: TrafficRecorder;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  records(): readonly TrafficRecord[];
  clearTraffic(): void;
  stop(): Promise<void>;
}

const MAX_RECORDED_BODY_CHARS = 32 * 1024;
const PRE_HEADER_TCP_DROP = Symbol("twin-pre-header-tcp-drop");
const FORBIDDEN_NAMESPACE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Idempotency-Key, X-Vibestack-Namespace, X-Api-Key, b3, traceparent, tracestate",
  "access-control-expose-headers": "Retry-After, Content-Type, X-Vibestack-Namespace",
};

function sanitizeNamespace(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_NAMESPACE_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function parseCookieValue(cookieHeader: string | null | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function resolveTwinNamespace(headers: Headers): { namespace: string; explicit?: string } {
  const fromHeader = sanitizeNamespace(headers.get("x-vibestack-namespace"));
  if (fromHeader) return { namespace: fromHeader, explicit: fromHeader };
  const fromCookie = sanitizeNamespace(parseCookieValue(headers.get("cookie"), "vibestack-ns"));
  if (fromCookie) return { namespace: fromCookie, explicit: fromCookie };
  return { namespace: "default" };
}

function queryStringToRecord(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!query) return out;
  for (const [key, value] of new URLSearchParams(query.startsWith("?") ? query.slice(1) : query)) {
    if (FORBIDDEN_NAMESPACE_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function tryParseJsonBody(bodyText: string): unknown {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return bodyText;
    }
  }
  return bodyText;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function safeUtf8Preview(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const slice = bytes.byteLength > MAX_RECORDED_BODY_CHARS ? bytes.subarray(0, MAX_RECORDED_BODY_CHARS) : bytes;
  return new TextDecoder("utf-8", { fatal: false }).decode(slice);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function faultLabel(rule: FaultRule): string {
  if (rule.id) return rule.id;
  if (rule.tcpDrop) return "tcp_drop";
  if (rule.timeout) return "timeout";
  if (rule.malformedJson) return "malformed_json";
  if (rule.status !== undefined) return `status_${rule.status}`;
  if (rule.delayMs !== undefined) return `delay_${rule.delayMs}ms`;
  return "fault";
}

function buildFaultResponse(rule: FaultRule): Response {
  const headers = new Headers(rule.headers);
  if (rule.retryAfterSec !== undefined) {
    headers.set("retry-after", String(rule.retryAfterSec));
  } else if (rule.retryAfterDateMs !== undefined) {
    headers.set("retry-after", new Date(rule.retryAfterDateMs).toUTCString());
  }

  if (rule.malformedJson) {
    const raw = typeof rule.malformedJson === "string" ? rule.malformedJson : "<html><body>502 Bad Gateway</body></html>";
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new Response(raw, { status: rule.status ?? 200, headers });
  }

  const status = rule.status ?? 500;
  if (rule.body === undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new Response(JSON.stringify({ error: "injected_fault", status }), { status, headers });
  }
  if (typeof rule.body === "string") {
    return new Response(rule.body, { status, headers });
  }
  if (rule.body instanceof Uint8Array) {
    return new Response(new Uint8Array(rule.body), { status, headers });
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(JSON.stringify(rule.body), { status, headers });
}

function makeTcpDropStreamResponse(): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        // Flush headers + 1 byte so serveHttp enters headersSent=true and destroys the socket on error.
        controller.enqueue(new Uint8Array([0x20]));
      } else {
        controller.error(new Error("twin tcp_drop"));
      }
    },
  });
  return new Response(stream, {
    status: 502,
    headers: { "content-type": "application/octet-stream" },
  });
}

async function readNodeRequestBody(incoming: IncomingMessage): Promise<Uint8Array> {
  const method = (incoming.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return new Uint8Array(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    total += buf.byteLength;
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

async function writeNodeResponse(response: Response, out: ServerResponse, head: boolean): Promise<void> {
  out.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key !== "set-cookie") out.setHeader(key, value);
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out.setHeader("set-cookie", cookies);
  if (head || !response.body) {
    out.end();
  } else {
    await pipeline(nodeReadable(response.body), out);
  }
}

export async function createTwinServer(options: TwinServerOptions): Promise<TwinServer> {
  const clock = options.clock ?? new SimClock();
  const traffic = options.traffic ?? new TrafficRecorder();
  const faults = new FaultInjector();
  const shutdown = new AbortController();

  const processRequest = async (
    req: Request,
    rawBodyBytes?: Uint8Array,
    preHeaderSocket?: { destroy(): void },
  ): Promise<Response | typeof PRE_HEADER_TCP_DROP> => {
    const t0 = performance.now();
    const url = new URL(req.url);
    const bodyBytes =
      rawBodyBytes !== undefined
        ? rawBodyBytes
        : req.method === "GET" || req.method === "HEAD"
          ? new Uint8Array(0)
          : new Uint8Array(await req.arrayBuffer());
    const bodyText = safeUtf8Preview(bodyBytes);
    const reqHeaders = headersToRecord(req.headers);
    const { namespace, explicit: explicitNs } = resolveTwinNamespace(req.headers);

    if (url.pathname.startsWith("/__control/")) {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CONTROL_CORS_HEADERS });
      }
      const parsedBody = asPlainRecord(tryParseJsonBody(bodyText));
      if (url.pathname === "/__control/reset" && req.method === "POST") {
        const all = asBool(parsedBody.all) === true || asBool(url.searchParams.get("all")) === true;
        const targetNs =
          sanitizeNamespace(typeof parsedBody.namespace === "string" ? parsedBody.namespace : undefined) ??
          sanitizeNamespace(url.searchParams.get("namespace")) ??
          explicitNs;
        const scopeNs = targetNs ?? "default";
        if (all) {
          faults.clear();
          traffic.clear(options.service);
        } else {
          faults.clear(scopeNs, { includeUnscoped: true });
          traffic.clear(options.service, scopeNs);
        }
        await options.onReset?.(scopeNs, all);
        return jsonResponse(
          { ok: true, reset: true, namespace: all ? "*" : scopeNs },
          200,
          CONTROL_CORS_HEADERS,
        );
      }
      if (url.pathname === "/__control/requests" && req.method === "GET") {
        const queryNs = url.searchParams.get("namespace");
        const namespaceFilter =
          queryNs === "*" ? undefined : (sanitizeNamespace(queryNs) ?? explicitNs);
        const pathFilter = url.searchParams.get("path") ?? undefined;
        const methodFilter = url.searchParams.get("method")?.toUpperCase();
        const requests = traffic
          .list(options.service)
          .filter((rec) => {
            if (namespaceFilter && (rec.namespace ?? "default") !== namespaceFilter) return false;
            if (methodFilter && rec.method.toUpperCase() !== methodFilter) return false;
            if (pathFilter && rec.path !== pathFilter && !rec.path.startsWith(pathFilter)) return false;
            return true;
          })
          .map((rec) => ({
            seq: rec.id,
            at: rec.timestampMs,
            namespace: rec.namespace ?? "default",
            method: rec.method,
            path: rec.path,
            query: queryStringToRecord(rec.query),
            headers: rec.requestHeaders,
            body: tryParseJsonBody(rec.requestBodyText),
            service: rec.service,
            status: rec.status,
            latencyMs: rec.latencyMs,
            ...(rec.faultApplied ? { faultApplied: rec.faultApplied } : {}),
          }));
        return jsonResponse({ ok: true, requests }, 200, CONTROL_CORS_HEADERS);
      }
      if (url.pathname === "/__control/state" && req.method === "GET") {
        if (asBool(url.searchParams.get("all")) === true) {
          const known = new Set<string>(["default"]);
          for (const rec of traffic.list(options.service)) {
            known.add(rec.namespace ?? "default");
          }
          for (const rule of faults.list()) {
            if (rule.namespace) known.add(rule.namespace);
          }
          const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          for (const ns of [...known].sort()) {
            if (FORBIDDEN_NAMESPACE_KEYS.has(ns)) continue;
            namespaces[ns] = options.getState
              ? await options.getState(ns)
              : {
                  service: options.service,
                  recordedRequests: traffic.list(options.service).filter((r) => (r.namespace ?? "default") === ns).length,
                  armedFaults: faults.list(ns).length,
                };
          }
          return jsonResponse({ ok: true, namespaces }, 200, CONTROL_CORS_HEADERS);
        }
        const targetNs = sanitizeNamespace(url.searchParams.get("namespace")) ?? namespace;
        const state = options.getState
          ? await options.getState(targetNs)
          : {
              service: options.service,
              recordedRequests: traffic.list(options.service).length,
              armedFaults: faults.list().length,
            };
        return jsonResponse({ ok: true, namespace: targetNs, state }, 200, CONTROL_CORS_HEADERS);
      }
      if (url.pathname === "/__control/fault" && req.method === "GET") {
        const queryNs = url.searchParams.get("namespace");
        const targetNs = queryNs === "*" ? undefined : (sanitizeNamespace(queryNs) ?? explicitNs);
        return jsonResponse({ ok: true, armed: faults.list(targetNs) }, 200, CONTROL_CORS_HEADERS);
      }
      if (url.pathname === "/__control/fault" && req.method === "POST") {
        if (asBool(parsedBody.clear) === true) {
          const targetNs =
            sanitizeNamespace(typeof parsedBody.namespace === "string" ? parsedBody.namespace : undefined) ??
            explicitNs;
          faults.clear(targetNs);
        } else {
          const rulesRaw = Array.isArray(parsedBody.rules) ? parsedBody.rules : [parsedBody];
          for (const item of rulesRaw) {
            const rec = asPlainRecord(item);
            const delayMs = asFiniteNumber(rec.delayMs ?? rec.delay_ms);
            const stall = asBool(rec.stall) === true;
            const rawStatus = asFiniteNumber(rec.status);
            const status = rawStatus ?? (delayMs === undefined && !stall ? 503 : undefined);
            const retryAfterSec = asFiniteNumber(rec.retryAfter ?? rec.retry_after ?? rec.retryAfterSec);
            const rawTimes = asFiniteNumber(rec.remaining ?? rec.count ?? rec.times) ?? 1;
            const times = Math.floor(rawTimes);
            if (times <= 0) continue;
            const ruleNs = sanitizeNamespace(typeof rec.namespace === "string" ? rec.namespace : undefined) ?? explicitNs;
            faults.add({
              method: typeof rec.method === "string" ? rec.method : undefined,
              path: typeof rec.path === "string" ? rec.path : "*",
              namespace: ruleNs,
              status,
              retryAfterSec,
              body: rec.body,
              times,
              delayMs,
              timeout: stall || undefined,
            });
          }
        }
        return jsonResponse({ ok: true, armed: faults.list() }, 200, CONTROL_CORS_HEADERS);
      }
      if (url.pathname === "/__control/fault" && req.method === "DELETE") {
        const queryNs =
          url.searchParams.get("namespace") ??
          (typeof parsedBody.namespace === "string" ? parsedBody.namespace : undefined);
        const targetNs = queryNs === "*" ? undefined : (sanitizeNamespace(queryNs) ?? explicitNs);
        faults.clear(targetNs);
        return jsonResponse({ ok: true, cleared: true, armed: faults.list() }, 200, CONTROL_CORS_HEADERS);
      }
      return jsonResponse({ ok: false, error: "unknown_control_route" }, 404, CONTROL_CORS_HEADERS);
    }

    const matchedFault = faults.match(req, bodyBytes, url.pathname, namespace);
    let response: Response;
    let applied: string | undefined;

    if (matchedFault) {
      applied = faultLabel(matchedFault);
      if (matchedFault.delayMs && matchedFault.delayMs > 0) {
        await sleep(matchedFault.delayMs, AbortSignal.any([shutdown.signal, req.signal]));
      }
      if (matchedFault.timeout) {
        await new Promise<void>((resolve) => {
          if (shutdown.signal.aborted || req.signal.aborted) {
            resolve();
            return;
          }
          const done = () => {
            shutdown.signal.removeEventListener("abort", done);
            req.signal.removeEventListener("abort", done);
            resolve();
          };
          shutdown.signal.addEventListener("abort", done, { once: true });
          req.signal.addEventListener("abort", done, { once: true });
        });
        traffic.record({
          service: options.service,
          namespace,
          method: req.method,
          url: req.url,
          path: url.pathname,
          query: url.search,
          requestHeaders: reqHeaders,
          requestBodyText: bodyText,
          requestBodyBytes: bodyBytes.byteLength,
          status: 0,
          responseHeaders: {},
          responseBodyText: "",
          latencyMs: performance.now() - t0,
          timestampMs: clock.now(),
          faultApplied: applied,
        });
        if (preHeaderSocket) {
          preHeaderSocket.destroy();
          return PRE_HEADER_TCP_DROP;
        }
        return makeTcpDropStreamResponse();
      }
      if (matchedFault.tcpDrop) {
        traffic.record({
          service: options.service,
          namespace,
          method: req.method,
          url: req.url,
          path: url.pathname,
          query: url.search,
          requestHeaders: reqHeaders,
          requestBodyText: bodyText,
          requestBodyBytes: bodyBytes.byteLength,
          status: 0,
          responseHeaders: {},
          responseBodyText: "",
          latencyMs: performance.now() - t0,
          timestampMs: clock.now(),
          faultApplied: applied,
        });
        if (preHeaderSocket) {
          preHeaderSocket.destroy();
          return PRE_HEADER_TCP_DROP;
        }
        return makeTcpDropStreamResponse();
      }
      if (matchedFault.status !== undefined || matchedFault.malformedJson) {
        response = buildFaultResponse(matchedFault);
      } else {
        response = await options.handler({ req, url, bodyBytes, bodyText, clock, service: options.service, namespace });
      }
    } else {
      response = await options.handler({ req, url, bodyBytes, bodyText, clock, service: options.service, namespace });
    }

    let responseBodyText = "";
    try {
      const cloned = response.clone();
      const buf = new Uint8Array(await cloned.arrayBuffer());
      responseBodyText = safeUtf8Preview(buf);
    } catch {
      responseBodyText = "";
    }

    traffic.record({
      service: options.service,
      namespace,
      method: req.method,
      url: req.url,
      path: url.pathname,
      query: url.search,
      requestHeaders: reqHeaders,
      requestBodyText: bodyText,
      requestBodyBytes: bodyBytes.byteLength,
      status: response.status,
      responseHeaders: headersToRecord(response.headers),
      responseBodyText,
      latencyMs: performance.now() - t0,
      timestampMs: clock.now(),
      ...(applied ? { faultApplied: applied } : {}),
    });

    return response;
  };

  if (options.tls || options.transport === "rawHttp") {
    const protocol: "http" | "https" = options.tls ? "https" : "http";
    const handleNode = (incoming: IncomingMessage, out: ServerResponse) => {
      void (async () => {
        const abortController = new AbortController();
        const onClose = () => {
          if (!out.writableEnded) abortController.abort();
        };
        const onIncomingClose = () => {
          if (!incoming.complete && !out.writableEnded) abortController.abort();
        };
        incoming.once("close", onIncomingClose);
        incoming.once("aborted", onClose);
        out.once("close", onClose);
        try {
          const bodyBytes = await readNodeRequestBody(incoming);
          if (abortController.signal.aborted) return;
          const path = incoming.url?.startsWith("/") ? incoming.url : "/";
          const addr = rawServer.address() as AddressInfo;
          const host = incoming.headers.host ?? `127.0.0.1:${addr.port}`;
          const headers = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (Array.isArray(v)) for (const item of v) headers.append(k, item);
            else if (v !== undefined) headers.set(k, v);
          }
          const method = (incoming.method ?? "GET").toUpperCase();
          const req = new Request(`${protocol}://${host}${path}`, {
            method,
            headers,
            signal: abortController.signal,
            ...(bodyBytes.byteLength > 0 && method !== "GET" && method !== "HEAD" ? { body: new Uint8Array(bodyBytes) } : {}),
          });
          const res = await processRequest(req, bodyBytes, incoming.socket);
          if (res === PRE_HEADER_TCP_DROP) return;
          await writeNodeResponse(res, out, method === "HEAD");
        } finally {
          incoming.off("close", onIncomingClose);
          incoming.off("aborted", onClose);
          out.off("close", onClose);
        }
      })().catch(() => {
        if (out.headersSent) out.destroy();
        else {
          out.statusCode = 500;
          out.end("Internal Server Error");
        }
      });
    };

    const rawServer: http.Server | https.Server = options.tls
      ? https.createServer({ key: options.tls.keyPem, cert: options.tls.certPem }, handleNode)
      : http.createServer(handleNode);

    await new Promise<void>((resolve, reject) => {
      rawServer.once("error", reject);
      rawServer.listen(0, "127.0.0.1", () => {
        rawServer.removeListener("error", reject);
        resolve();
      });
    });

    const port = (rawServer.address() as AddressInfo).port;
    const origin = `${protocol}://127.0.0.1:${port}`;
    let stopped = false;

    return {
      service: options.service,
      port,
      url: `${origin}/`,
      origin,
      protocol,
      faults,
      traffic,
      fault: (rule) => faults.add(rule),
      clearFaults: () => faults.clear(),
      records: () => traffic.list(options.service),
      clearTraffic: () => traffic.clear(options.service),
      async stop() {
        if (stopped) return;
        stopped = true;
        shutdown.abort();
        rawServer.closeAllConnections();
        await new Promise<void>((resolve) => rawServer.close(() => resolve()));
      },
    };
  }

  // Default HTTP path: built directly on packages/core/src/runtime/http.ts (serveHttp).
  const httpServer: HttpServer = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 5,
    fetch: async (req) => {
      const res = await processRequest(req);
      return res === PRE_HEADER_TCP_DROP ? makeTcpDropStreamResponse() : res;
    },
  });

  const origin = httpServer.url.origin;
  let stopped = false;

  return {
    service: options.service,
    port: httpServer.port,
    url: httpServer.url.toString(),
    origin,
    protocol: "http",
    faults,
    traffic,
    fault: (rule) => faults.add(rule),
    clearFaults: () => faults.clear(),
    records: () => traffic.list(options.service),
    clearTraffic: () => traffic.clear(options.service),
    async stop() {
      if (stopped) return;
      stopped = true;
      shutdown.abort();
      await httpServer.stop(true);
    },
  };
}

/** Convenience JSON response builder for twin handlers. */
export function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
