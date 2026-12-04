import type { Clock } from "@thenetwork/core";

export const VIBESTACK_NAMESPACE_HEADER = "x-vibestack-namespace";
export const VIBESTACK_NAMESPACE_COOKIE = "vibestack-ns";
export const MOCK_SESSION_HEADER = "x-mock-session";
export const DEFAULT_NAMESPACE = "default";

export const VIBESTACK_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Idempotency-Key, X-Vibestack-Namespace, X-Mock-Session, X-Api-Key, b3, traceparent, tracestate",
  "access-control-expose-headers": "Retry-After, Content-Type, X-Vibestack-Namespace, X-Mock-Session",
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_MAX_CONTROL_REQUESTS = 500;

export interface ControlFaultRule {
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

export type ControlFaultRuleInput = Omit<ControlFaultRule, "remaining"> & { readonly remaining?: number };

export interface ControlRecordedRequest {
  readonly seq: number;
  readonly at: number;
  readonly namespace: string;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface ControlRequestFilter {
  readonly path?: string;
  readonly method?: string;
  readonly namespace?: string;
}

export function sanitizeNamespace(candidate: string | null | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

export function parseCookieHeader(cookieHeader: string | null | undefined): Record<string, string> {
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

export function resolveRequestNamespace(
  headers: Headers,
  defaultNamespace = DEFAULT_NAMESPACE,
): { readonly namespace: string; readonly explicit?: string } {
  const safeDefault = sanitizeNamespace(defaultNamespace) ?? DEFAULT_NAMESPACE;
  const fromMockSession = sanitizeNamespace(headers.get(MOCK_SESSION_HEADER));
  if (fromMockSession) return { namespace: fromMockSession, explicit: fromMockSession };
  const fromVibestackHeader = sanitizeNamespace(headers.get(VIBESTACK_NAMESPACE_HEADER));
  if (fromVibestackHeader) return { namespace: fromVibestackHeader, explicit: fromVibestackHeader };
  const cookies = parseCookieHeader(headers.get("cookie"));
  const fromCookie = Object.hasOwn(cookies, VIBESTACK_NAMESPACE_COOKIE)
    ? sanitizeNamespace(cookies[VIBESTACK_NAMESPACE_COOKIE])
    : undefined;
  if (fromCookie) return { namespace: fromCookie, explicit: fromCookie };
  return { namespace: safeDefault };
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

export function matchesControlPathGlob(pattern: string, pathname: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return pathname === pattern;
  return globToRegExp(pattern).test(pathname);
}

export class ControlRequestLog {
  private seq = 0;
  private readonly items: ControlRecordedRequest[] = [];
  private readonly capacity: number;
  private readonly clock: Clock;

  constructor(clock: Clock, capacity = DEFAULT_MAX_CONTROL_REQUESTS) {
    this.clock = clock;
    this.capacity = Math.max(1, capacity);
  }

  get size(): number {
    return this.items.length;
  }

  record(input: {
    readonly namespace: string;
    readonly method: string;
    readonly path: string;
    readonly query: Readonly<Record<string, string>>;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  }): ControlRecordedRequest {
    const entry: ControlRecordedRequest = {
      seq: ++this.seq,
      at: this.clock.now(),
      namespace: input.namespace,
      method: input.method.toUpperCase(),
      path: input.path,
      query: input.query,
      headers: input.headers,
      body: input.body,
    };
    this.items.push(entry);
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity);
    }
    return entry;
  }

  list(filter?: string | ControlRequestFilter): readonly ControlRecordedRequest[] {
    if (!filter) return [...this.items];
    const normalized: ControlRequestFilter = typeof filter === "string" ? { path: filter } : filter;
    const upperMethod = normalized.method?.toUpperCase();
    return this.items.filter((item) => {
      if (normalized.namespace && item.namespace !== normalized.namespace) return false;
      if (upperMethod && item.method !== upperMethod) return false;
      if (normalized.path && item.path !== normalized.path && !item.path.startsWith(normalized.path)) return false;
      return true;
    });
  }

  clear(namespace?: string): void {
    if (!namespace) {
      this.items.length = 0;
      return;
    }
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      if (this.items[i]!.namespace === namespace) this.items.splice(i, 1);
    }
  }
}

export class ControlFaultArmory {
  private readonly rules: ControlFaultRule[] = [];

  arm(rule: ControlFaultRuleInput): ControlFaultRule {
    const remaining = rule.remaining ?? 1;
    const normalized: ControlFaultRule = {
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
    if (normalized.remaining > 0) this.rules.push(normalized);
    return normalized;
  }

  consume(method: string, pathname: string, namespace?: string): ControlFaultRule | undefined {
    const upper = method.toUpperCase();
    for (let index = 0; index < this.rules.length; index += 1) {
      const rule = this.rules[index]!;
      if (rule.remaining <= 0) {
        this.rules.splice(index, 1);
        index -= 1;
        continue;
      }
      const methodOk = !rule.method || rule.method === upper;
      const namespaceOk = !rule.namespace || rule.namespace === namespace;
      if (methodOk && namespaceOk && matchesControlPathGlob(rule.path, pathname)) {
        rule.remaining -= 1;
        if (rule.remaining <= 0) this.rules.splice(index, 1);
        return rule;
      }
    }
    return undefined;
  }

  list(namespace?: string): readonly ControlFaultRule[] {
    const matching = namespace
      ? this.rules.filter((rule) => !rule.namespace || rule.namespace === namespace)
      : this.rules;
    return matching.map((rule) => ({ ...rule }));
  }

  clear(namespace?: string, options?: { readonly includeUnscoped?: boolean }): void {
    if (!namespace) {
      this.rules.length = 0;
      return;
    }
    const includeUnscoped = options?.includeUnscoped ?? false;
    for (let i = this.rules.length - 1; i >= 0; i -= 1) {
      const ruleNs = this.rules[i]!.namespace;
      if (ruleNs === namespace || (includeUnscoped && ruleNs === undefined)) {
        this.rules.splice(i, 1);
      }
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function asControlBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

export function armControlFaultsFromParams(
  params: Readonly<Record<string, unknown>>,
  faults: ControlFaultArmory,
  explicitNamespace?: string,
): void {
  if (asControlBoolean(params.clear) === true) {
    faults.clear(sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace);
    return;
  }
  const rulesRaw = Array.isArray(params.rules) ? params.rules : [params];
  for (const item of rulesRaw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const faultPath = asString(rec.path) ?? "*";
    const delayMs = asNumber(rec.delayMs ?? rec.delay_ms);
    const stall = asControlBoolean(rec.stall);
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

export function queryParamsToRecord(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}
