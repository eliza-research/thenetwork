import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { SimClock, type Clock } from "../../packages/core/src/clock.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { nodeReadable } from "../../packages/core/src/runtime/streams.ts";
import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  CORS_HEADERS,
  FaultArmory,
  parseCookies,
  RequestLog,
  resolveNamespace,
  type ParsedRequest,
} from "../../tools/vibestack/vibestack/emulate/server.ts";
import {
  redactHeaders,
  redactPayload,
  redactStringSecrets,
} from "../../tools/vibestack/vibestack/emulate/verify.ts";
import type { LoopbackTlsBundle } from "./tls.ts";

export interface TrafficRecord {
  readonly id: number;
  readonly service: string;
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
  /** Optional identifier for diagnostics/traffic logging. */
  id?: string;
  /** Match HTTP method (case-insensitive). */
  method?: string;
  /** Match pathname by exact/prefix string or RegExp. */
  path?: string | RegExp;
  /** Skip this many matching requests before applying the fault. */
  after?: number;
  /** Apply to this many matching requests (undefined = persistent until cleared). */
  times?: number;
  /** Custom match predicate. */
  predicate?: (req: Request, body: Uint8Array) => boolean;
  /** Delay in ms before executing or returning the response. */
  delayMs?: number;
  /** Synthetic HTTP status code to return. */
  status?: number;
  /** Synthetic body (string, Uint8Array, or JSON-serializable value). */
  body?: unknown;
  /** Extra synthetic response headers. */
  headers?: Record<string, string>;
  /** Sets `Retry-After` header in integer seconds. */
  retryAfterSec?: number;
  /** Sets `Retry-After` header as an HTTP-date from epoch ms. */
  retryAfterDateMs?: number;
  /** Return HTTP 200 (or `status`) with invalid JSON body. */
  malformedJson?: boolean | string;
  /** Abruptly drop/reset the TCP connection. */
  tcpDrop?: boolean;
  /** Hang until request abort or server shutdown. */
  timeout?: boolean;
}

interface ActiveFault {
  readonly rule: FaultRule;
  seen: number;
  applied: number;
}

export class FaultInjector {
  private readonly rules: ActiveFault[] = [];

  add(rule: FaultRule): void {
    this.rules.push({ rule, seen: 0, applied: 0 });
  }

  clear(): void {
    this.rules.length = 0;
  }

  list(): readonly FaultRule[] {
    return this.rules.map((entry) => entry.rule);
  }

  match(req: Request, body: Uint8Array, pathname: string): FaultRule | undefined {
    for (let i = 0; i < this.rules.length; i++) {
      const entry = this.rules[i]!;
      const { rule } = entry;
      if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) continue;
      if (rule.path !== undefined) {
        if (typeof rule.path === "string") {
          if (pathname !== rule.path && !pathname.startsWith(rule.path)) continue;
        } else if (!rule.path.test(pathname)) {
          continue;
        }
      }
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
  private nextId = 1;

  constructor(private readonly maxRecords?: number) {}

  record(entry: Omit<TrafficRecord, "id">): TrafficRecord {
    const full: TrafficRecord = { id: this.nextId++, ...entry };
    this.records.push(full);
    if (this.maxRecords !== undefined && this.maxRecords > 0 && this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
    return full;
  }

  list(service?: string): readonly TrafficRecord[] {
    return service ? this.records.filter((r) => r.service === service) : [...this.records];
  }

  clear(service?: string): void {
    if (!service) {
      this.records.length = 0;
      return;
    }
    for (let i = this.records.length - 1; i >= 0; i--) {
      if (this.records[i]!.service === service) this.records.splice(i, 1);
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
  readonly onReset?: (namespace?: string) => void | Promise<void>;
  readonly getState?: (namespace?: string) => unknown;
  readonly listNamespaces?: () => Iterable<string>;
}

export interface TwinServer {
  readonly service: string;
  readonly port: number;
  readonly url: string;
  readonly origin: string;
  readonly protocol: "http" | "https";
  readonly faults: FaultInjector;
  readonly traffic: TrafficRecorder;
  readonly controlFaults: FaultArmory;
  readonly controlRequests: RequestLog;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  records(): readonly TrafficRecord[];
  clearTraffic(): void;
  stop(): Promise<void>;
}

const MAX_RECORDED_BODY_CHARS = 32 * 1024;
const PRE_HEADER_TCP_DROP = Symbol("twin-pre-header-tcp-drop");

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

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeNs(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function resolveTwinNamespace(
  reqHeaders: Record<string, string>,
  cookies: Record<string, string>,
  url: URL,
): { namespace: string; explicit?: string } {
  const base = resolveNamespace(reqHeaders, cookies, "default");
  if (base.explicit) return base;
  const twinHeader = sanitizeNs(reqHeaders["x-twin-namespace"]);
  if (twinHeader) return { namespace: twinHeader, explicit: twinHeader };
  const queryNs = sanitizeNs(url.searchParams.get("namespace") ?? undefined);
  if (queryNs) return { namespace: queryNs, explicit: queryNs };
  return base;
}

export class NamespaceStore<T> {
  private readonly states = new Map<string, T>();
  private readonly factory: () => T;
  private readonly resetDefault?: (state: T) => void;

  constructor(factory: () => T, resetDefault?: (state: T) => void) {
    this.factory = factory;
    this.resetDefault = resetDefault;
    this.states.set("default", factory());
  }

  get defaultState(): T {
    return this.states.get("default")!;
  }

  get(namespace?: string): T {
    const ns = sanitizeNs(namespace) ?? "default";
    let st = this.states.get(ns);
    if (!st) {
      st = this.factory();
      this.states.set(ns, st);
    }
    return st;
  }

  reset(namespace?: string): void {
    const ns = sanitizeNs(namespace);
    if (!ns) {
      for (const key of [...this.states.keys()]) {
        if (key !== "default") this.states.delete(key);
      }
      if (this.resetDefault) {
        this.resetDefault(this.defaultState);
      } else {
        this.states.set("default", this.factory());
      }
      return;
    }
    if (ns === "default") {
      if (this.resetDefault) {
        this.resetDefault(this.defaultState);
      } else {
        this.states.set("default", this.factory());
      }
      return;
    }
    this.states.delete(ns);
  }

  namespaces(): string[] {
    return [...this.states.keys()];
  }
}

function queryToMap(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function parseControlJson(bodyText: string): Record<string, unknown> {
  if (!bodyText.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseBodyForLog(bodyText: string): unknown {
  if (!bodyText.trim()) return undefined;
  if (bodyText.trimStart().startsWith("{") || bodyText.trimStart().startsWith("[")) {
    try {
      return redactPayload(JSON.parse(bodyText) as unknown);
    } catch {
      return redactStringSecrets(bodyText);
    }
  }
  return redactStringSecrets(bodyText);
}

export async function createTwinServer(options: TwinServerOptions): Promise<TwinServer> {
  const clock = options.clock ?? new SimClock();
  const traffic = options.traffic ?? new TrafficRecorder();
  const faults = new FaultInjector();
  const controlFaults = new FaultArmory();
  const controlRequests = new RequestLog(500);
  const shutdown = new AbortController();

  const handleControlRoute = async (
    req: Request,
    url: URL,
    bodyText: string,
    reqHeaders: Record<string, string>,
  ): Promise<Response | null> => {
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (!pathname.startsWith("/__control/")) return null;
    const cookies = parseCookies(reqHeaders.cookie);
    const { namespace, explicit: explicitNamespace } = resolveTwinNamespace(reqHeaders, cookies, url);
    const query = queryToMap(url);
    const body = req.method === "GET" || req.method === "HEAD" ? {} : parseControlJson(bodyText);
    const params: Record<string, unknown> = { ...query, ...body };

    if (pathname === "/__control/reset" && req.method === "POST") {
      const targetNs = sanitizeNs(asString(params.namespace)) ?? explicitNamespace;
      if (asBoolean(params.all) === true) {
        faults.clear();
        controlFaults.clear();
        controlRequests.clear();
        traffic.clear(options.service);
        await options.onReset?.();
        return jsonResponse({ ok: true, reset: true, namespace: "*" }, 200, CORS_HEADERS);
      }
      const scopeNs = targetNs ?? namespace;
      controlFaults.clear(scopeNs, { includeUnscoped: true });
      controlRequests.clear(scopeNs);
      if (scopeNs === "default") {
        faults.clear();
        traffic.clear(options.service);
        await options.onReset?.(scopeNs);
      } else {
        await options.onReset?.(scopeNs);
      }
      return jsonResponse({ ok: true, reset: true, namespace: scopeNs }, 200, CORS_HEADERS);
    }

    if (pathname === "/__control/requests" && req.method === "GET") {
      const queryNs = query.namespace;
      const namespaceFilter =
        queryNs === "*"
          ? undefined
          : (sanitizeNs(queryNs) ?? explicitNamespace);
      let list = controlRequests.list({
        path: query.path,
        method: query.method,
        namespace: namespaceFilter,
      });
      const rawLimit = query.limit !== undefined ? Number(query.limit) : undefined;
      if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0) {
        list = list.slice(-Math.floor(rawLimit));
      }
      return jsonResponse({ ok: true, requests: list }, 200, CORS_HEADERS);
    }

    if (pathname === "/__control/state" && req.method === "GET") {
      const targetNs = sanitizeNs(query.namespace) ?? namespace;
      const stateFor = (ns: string) =>
        options.getState
          ? options.getState(ns)
          : {
              service: options.service,
              trafficCount: traffic.list(options.service).length,
              armedFaults: controlFaults.list().length,
            };
      if (asBoolean(query.all) === true) {
        const seen = new Set<string>(["default", targetNs]);
        if (options.listNamespaces) {
          for (const ns of options.listNamespaces()) {
            if (ns && !FORBIDDEN_KEYS.has(ns)) seen.add(ns);
          }
        }
        for (const r of controlRequests.list()) {
          if (r.namespace && !FORBIDDEN_KEYS.has(r.namespace)) seen.add(r.namespace);
        }
        for (const f of controlFaults.list()) {
          if (f.namespace && !FORBIDDEN_KEYS.has(f.namespace)) seen.add(f.namespace);
        }
        const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const ns of seen) {
          namespaces[ns] = stateFor(ns);
        }
        return jsonResponse({ ok: true, namespaces }, 200, CORS_HEADERS);
      }
      return jsonResponse({ ok: true, namespace: targetNs, state: stateFor(targetNs) }, 200, CORS_HEADERS);
    }

    if (pathname === "/__control/fault" && req.method === "GET") {
      const queryNs = query.namespace;
      const targetNs = queryNs === "*" ? undefined : (sanitizeNs(queryNs) ?? explicitNamespace);
      return jsonResponse({ ok: true, armed: controlFaults.list(targetNs) }, 200, CORS_HEADERS);
    }

    if (pathname === "/__control/fault" && req.method === "POST") {
      if (asBoolean(params.clear) === true) {
        controlFaults.clear(sanitizeNs(asString(params.namespace)) ?? explicitNamespace);
      } else {
        const rulesRaw = Array.isArray(params.rules) ? params.rules : [params];
        for (const item of rulesRaw) {
          const rec = asRecord(item);
          if (!rec) continue;
          const faultPath = asString(rec.path) ?? "*";
          const delayMs = asNumber(rec.delayMs ?? rec.delay_ms);
          const stall = asBoolean(rec.stall);
          const rawStatus = asNumber(rec.status);
          const status = rawStatus ?? (delayMs === undefined && !stall ? 503 : undefined);
          controlFaults.arm({
            method: asString(rec.method),
            path: faultPath,
            namespace: sanitizeNs(asString(rec.namespace)) ?? explicitNamespace,
            status,
            retryAfter: asNumber(rec.retryAfter ?? rec.retry_after),
            body: rec.body,
            remaining: asNumber(rec.remaining ?? rec.count) ?? 1,
            delayMs,
            stall,
          });
        }
      }
      return jsonResponse({ ok: true, armed: controlFaults.list() }, 200, CORS_HEADERS);
    }

    if (pathname === "/__control/fault" && req.method === "DELETE") {
      const queryNs = query.namespace ?? asString(params.namespace);
      const targetNs = queryNs === "*" ? undefined : (sanitizeNs(queryNs) ?? explicitNamespace);
      controlFaults.clear(targetNs);
      return jsonResponse({ ok: true, cleared: true, armed: controlFaults.list() }, 200, CORS_HEADERS);
    }

    return jsonResponse({ ok: false, error: "unknown_control_route" }, 404, CORS_HEADERS);
  };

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

    if (req.method.toUpperCase() === "OPTIONS" && url.pathname.startsWith("/__control/")) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const controlRes = await handleControlRoute(req, url, bodyText, reqHeaders);
    if (controlRes) return controlRes;

    const cookies = parseCookies(reqHeaders.cookie);
    const { namespace, explicit: explicitNamespace } = resolveTwinNamespace(reqHeaders, cookies, url);
    const redactedRawBody = bodyText ? redactStringSecrets(bodyText) : "";
    const parsedForLog: ParsedRequest = {
      method: req.method.toUpperCase(),
      url,
      pathname: url.pathname,
      namespace,
      explicitNamespace,
      cookies: {},
      query: queryToMap(url),
      headers: redactHeaders(reqHeaders),
      rawBody: redactedRawBody,
      rawBytes: Buffer.from(redactedRawBody, "utf8"),
      body: parseBodyForLog(bodyText),
      params: {},
    };
    const recorded = controlRequests.record(parsedForLog) as ReturnType<RequestLog["record"]> & {
      status?: number;
      faultApplied?: string;
    };

    const armedControlFault = controlFaults.consume(req.method, url.pathname, namespace);
    if (armedControlFault) {
      const appliedLabel = `control_fault:${armedControlFault.path}`;
      if (armedControlFault.delayMs !== undefined && armedControlFault.delayMs > 0) {
        await sleep(armedControlFault.delayMs, shutdown.signal);
      }
      if (armedControlFault.stall) {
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
        recorded.status = 499;
        recorded.faultApplied = "timeout";
        if (preHeaderSocket) {
          preHeaderSocket.destroy();
          return PRE_HEADER_TCP_DROP;
        }
        return makeTcpDropStreamResponse();
      }
      if (armedControlFault.status !== undefined) {
        recorded.status = armedControlFault.status;
        recorded.faultApplied = appliedLabel;
        const extraHeaders: Record<string, string> = { ...CORS_HEADERS };
        if (armedControlFault.retryAfter !== undefined) {
          extraHeaders["retry-after"] = String(armedControlFault.retryAfter);
        }
        const faultBody = armedControlFault.body ?? { ok: false, error: `http_${armedControlFault.status}` };
        const faultRes = jsonResponse(faultBody, armedControlFault.status, extraHeaders);
        traffic.record({
          service: options.service,
          method: req.method,
          url: req.url,
          path: url.pathname,
          query: url.search,
          requestHeaders: reqHeaders,
          requestBodyText: bodyText,
          requestBodyBytes: bodyBytes.byteLength,
          status: faultRes.status,
          responseHeaders: headersToRecord(faultRes.headers),
          responseBodyText: JSON.stringify(faultBody),
          latencyMs: performance.now() - t0,
          timestampMs: clock.now(),
          faultApplied: appliedLabel,
        });
        return faultRes;
      }
    }

    const matchedFault = faults.match(req, bodyBytes, url.pathname);
    let response: Response;
    let applied: string | undefined;

    if (matchedFault) {
      applied = faultLabel(matchedFault);
      if (matchedFault.delayMs && matchedFault.delayMs > 0) {
        await sleep(matchedFault.delayMs, shutdown.signal);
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
        const bodyBytes = await readNodeRequestBody(incoming);
        const path = incoming.url?.startsWith("/") ? incoming.url : "/";
        const addr = rawServer.address() as AddressInfo;
        const host = incoming.headers.host ?? `127.0.0.1:${addr.port}`;
        const headers = new Headers();
        for (const [k, v] of Object.entries(incoming.headers)) {
          if (Array.isArray(v)) for (const item of v) headers.append(k, item);
          else if (v !== undefined) headers.set(k, v);
        }
        const method = (incoming.method ?? "GET").toUpperCase();
        const reqAbort = new AbortController();
        const onClose = () => {
          if (!out.writableEnded) reqAbort.abort();
        };
        incoming.on("close", onClose);
        out.on("close", onClose);
        try {
          const req = new Request(`${protocol}://${host}${path}`, {
            method,
            headers,
            signal: reqAbort.signal,
            ...(bodyBytes.byteLength > 0 && method !== "GET" && method !== "HEAD" ? { body: new Uint8Array(bodyBytes) } : {}),
          });
          const res = await processRequest(req, bodyBytes, incoming.socket);
          if (res === PRE_HEADER_TCP_DROP) return;
          await writeNodeResponse(res, out, method === "HEAD");
        } finally {
          incoming.removeListener("close", onClose);
          out.removeListener("close", onClose);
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
      controlFaults,
      controlRequests,
      fault: (rule) => faults.add(rule),
      clearFaults: () => {
        faults.clear();
        controlFaults.clear();
      },
      records: () => traffic.list(options.service),
      clearTraffic: () => {
        traffic.clear(options.service);
        controlRequests.clear();
      },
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
    controlFaults,
    controlRequests,
    fault: (rule) => faults.add(rule),
    clearFaults: () => {
      faults.clear();
      controlFaults.clear();
    },
    records: () => traffic.list(options.service),
    clearTraffic: () => {
      traffic.clear(options.service);
      controlRequests.clear();
    },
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
