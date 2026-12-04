import { saveJsonAtomic } from "./server.ts";

// ---------------------------------------------------------------------------
// 1. Strict secret redaction & refusal
// ---------------------------------------------------------------------------

/** Canonical placeholder replacing redacted secrets. */
export const REDACTED = "[REDACTED]";

const RELATIVE_URL_SENTINEL_ORIGIN = "http://vibestack-relative.invalid";

const SECRET_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-refresh-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-secret-key",
  "x-webhook-secret",
  "x-signature",
  "stripe-signature",
  "x-slack-signature",
  "x-hub-signature",
  "x-hub-signature-256",
  "x-goog-api-key",
  "anthropic-api-key",
  "openai-api-key",
  "x-cartesia-api-key",
]);

const SECRET_HEADER_FRAGMENT = /(?:secret|token|key|password|passwd|credential|auth|cookie|signature)/i;

const SECRET_QUERY_EXACT = new Set([
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "secret",
  "password",
  "passwd",
  "auth",
  "signature",
  "sig",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "code",
]);

const SAFE_TELEMETRY_KEYS = new Set([
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "reasoning_tokens",
  "max_tokens",
  "max_completion_tokens",
  "token_count",
  "tokens",
  "token_usage",
  "author",
  "authors",
  "keyboard",
  "key_count",
  "primary_key",
  "sort_key",
]);

const URL_LIKE_KEY = /(?:^|[_-])(?:url|uri|href|location|redirect|endpoint|callback|link|next)(?:$|[_-])/i;

interface SecretPattern {
  readonly name: string;
  readonly regex: RegExp;
}

const SECRET_VALUE_PATTERNS: readonly SecretPattern[] = [
  { name: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "sk-key", regex: /\bsk[-_](?:live|test|proj|ant|svcacct)?[-_A-Za-z0-9]{8,}\b/g },
  { name: "webhook-or-restricted-key", regex: /\b(?:whsec|rk_live|rk_test)_[A-Za-z0-9]{10,}\b/g },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g },
  { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "private-key-pem", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { name: "bearer-token", regex: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi },
  { name: "basic-auth", regex: /\bBasic\s+[A-Za-z0-9+/=]{6,}/gi },
  { name: "url-userinfo", regex: /\b(?:https?|wss?):\/\/[^\s/@"'`<>]+:[^\s/@"'`<>]+@[^\s"'`<>]+/gi },
];

const INLINE_ABSOLUTE_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'`<>()]+/gi;

/** Detected unredacted secret finding produced by {@link findSecrets}. */
export interface SecretMatch {
  readonly path: string;
  readonly reason: string;
}

/** Error raised by {@link assertNoSecrets} whenever an unredacted secret is detected. */
export class SecretLeakError extends Error {
  readonly matches: readonly SecretMatch[];

  constructor(matches: readonly SecretMatch[], context?: string) {
    const summary = matches.map((m) => `${m.path} (${m.reason})`).join(", ");
    super(`Refusing to emit unredacted secret${context ? ` in ${context}` : ""}: ${summary}`);
    this.name = "SecretLeakError";
    this.matches = matches;
  }
}

function splitIdentifierWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Determine whether a JSON/object key name denotes a sensitive credential field (singular or plural). */
export function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_TELEMETRY_KEYS.has(lower)) return false;
  const words = splitIdentifierWords(key);
  if (words.length === 0) return false;
  const normalized = words.join("_");
  if (SAFE_TELEMETRY_KEYS.has(normalized)) return false;
  for (const word of words) {
    if (
      word === "secret" ||
      word === "secrets" ||
      word === "password" ||
      word === "passwords" ||
      word === "passwd" ||
      word === "passwds" ||
      word === "credential" ||
      word === "credentials" ||
      word === "cookie" ||
      word === "cookies" ||
      word === "authorization" ||
      word === "bearer" ||
      word === "jwt" ||
      word === "jwts" ||
      word === "apikey" ||
      word === "apikeys" ||
      word === "privatekey" ||
      word === "privatekeys"
    ) {
      return true;
    }
  }
  const last = words.at(-1);
  if (
    last === "key" ||
    last === "keys" ||
    last === "token" ||
    last === "tokens" ||
    last === "auth" ||
    last === "signature" ||
    last === "signatures"
  ) {
    return true;
  }
  if (words[0] === "auth" || words[0] === "oauth") {
    return true;
  }
  return false;
}

/** Determine whether an HTTP header name is sensitive and must be redacted. */
export function isSecretHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_HEADER_EXACT.has(lower) || SECRET_HEADER_FRAGMENT.test(lower);
}

function isSecretParamName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_QUERY_EXACT.has(lower) || isSecretKeyName(name);
}

function redactParamString(raw: string): string {
  if (!raw) return raw;
  if (!raw.includes("=")) return redactPatternMatches(raw);
  const next = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(raw)) {
    if (isSecretParamName(k)) {
      next.append(k, v === "" ? "" : REDACTED);
    } else {
      next.append(k, redactPatternMatches(v));
    }
  }
  return next.toString();
}

function redactPatternMatches(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.regex.lastIndex = 0;
    out = out.replace(pattern.regex, REDACTED);
  }
  return out;
}

function isRelativeUrlString(value: string): boolean {
  return value.startsWith("/") && (value.includes("?") || value.includes("#"));
}

/** Redact userinfo, secret query parameters, secret `#fragment` parameters, and inline secret patterns from absolute or relative URLs. */
export function redactUrl(rawUrl: string): string {
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl);
  const isRelative = !isAbsolute && (rawUrl.startsWith("/") || rawUrl.startsWith("?") || rawUrl.startsWith("#"));
  if (!isAbsolute && !isRelative) {
    return redactPatternMatches(rawUrl);
  }
  try {
    const parsed = isAbsolute ? new URL(rawUrl) : new URL(rawUrl, RELATIVE_URL_SENTINEL_ORIGIN);
    if (parsed.username) parsed.username = REDACTED;
    if (parsed.password) parsed.password = REDACTED;
    if (parsed.search) {
      const nextParams = new URLSearchParams();
      for (const [key, value] of parsed.searchParams) {
        if (isSecretParamName(key)) {
          nextParams.append(key, value === "" ? "" : REDACTED);
        } else {
          nextParams.append(key, redactPatternMatches(value));
        }
      }
      const serialized = nextParams.toString();
      parsed.search = serialized ? `?${serialized}` : "";
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const frag = parsed.hash.slice(1);
      parsed.hash = `#${redactParamString(frag)}`;
    }
    parsed.pathname = redactPatternMatches(parsed.pathname);
    const full = parsed.toString();
    if (!isAbsolute && full.startsWith(RELATIVE_URL_SENTINEL_ORIGIN)) {
      const stripped = full.slice(RELATIVE_URL_SENTINEL_ORIGIN.length);
      if (rawUrl.startsWith("?") || rawUrl.startsWith("#")) {
        return stripped.replace(/^\//, "");
      }
      return stripped;
    }
    return full;
  } catch {
    return redactPatternMatches(rawUrl);
  }
}

/** Scrub any inline URLs (userinfo/query/fragment secrets) and known token/key patterns in an arbitrary string. */
export function redactStringSecrets(text: string): string {
  if (!text || text === REDACTED) return text;
  if (isRelativeUrlString(text)) {
    return redactUrl(text);
  }
  INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
  const withUrlsRedacted = text.replace(INLINE_ABSOLUTE_URL_RE, (matchedUrl) => redactUrl(matchedUrl));
  return redactPatternMatches(withUrlsRedacted);
}

function matchStringSecretPatterns(text: string): string[] {
  const reasons: string[] = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) reasons.push(pattern.name);
  }
  return reasons;
}

function isRedactedToken(value: string): boolean {
  if (value === REDACTED || value === "") return true;
  try {
    return decodeURIComponent(value) === REDACTED;
  } catch {
    return false;
  }
}

function scanUrlSecrets(rawUrl: string, currentPath: string, out: SecretMatch[]): void {
  const isAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl);
  const isRelative = !isAbsolute && (rawUrl.startsWith("/") || rawUrl.startsWith("?") || rawUrl.startsWith("#"));
  if (!isAbsolute && !isRelative) return;
  try {
    const parsed = isAbsolute ? new URL(rawUrl) : new URL(rawUrl, RELATIVE_URL_SENTINEL_ORIGIN);
    if ((parsed.username && !isRedactedToken(parsed.username)) || (parsed.password && !isRedactedToken(parsed.password))) {
      out.push({ path: currentPath, reason: "unredacted-url-userinfo" });
    }
    for (const [paramKey, paramVal] of parsed.searchParams) {
      if (isRedactedToken(paramVal)) continue;
      if (isSecretParamName(paramKey)) {
        out.push({ path: `${currentPath}?${paramKey}`, reason: `unredacted-secret-query:${paramKey}` });
      } else {
        for (const reason of matchStringSecretPatterns(paramVal)) {
          out.push({ path: `${currentPath}?${paramKey}`, reason });
        }
      }
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const frag = parsed.hash.slice(1);
      if (frag.includes("=")) {
        for (const [fragKey, fragVal] of new URLSearchParams(frag)) {
          if (isRedactedToken(fragVal)) continue;
          if (isSecretParamName(fragKey)) {
            out.push({ path: `${currentPath}#${fragKey}`, reason: `unredacted-secret-fragment:${fragKey}` });
          } else {
            for (const reason of matchStringSecretPatterns(fragVal)) {
              out.push({ path: `${currentPath}#${fragKey}`, reason });
            }
          }
        }
      }
    }
  } catch {
    // Non-URL strings are scanned by value patterns
  }
}

/** Redact sensitive HTTP headers (auth, cookies, API keys, signatures), URL headers (`location`), and inline secret tokens. */
export function redactHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const joined = typeof rawValue === "string" ? rawValue : rawValue.join(", ");
    if (isSecretHeaderName(key)) {
      out[key] = joined === "" ? "" : REDACTED;
    } else if (key === "location" || key === "referer" || key === "referrer" || URL_LIKE_KEY.test(key)) {
      out[key] = redactUrl(joined);
    } else {
      out[key] = redactStringSecrets(joined);
    }
  }
  return out;
}

function redactValueInner(
  value: unknown,
  seen: WeakSet<object>,
  inheritedSecretKey?: string,
  currentKey?: string,
): unknown {
  if (typeof value === "string") {
    if (inheritedSecretKey !== undefined) {
      return value.length === 0 ? "" : REDACTED;
    }
    if (currentKey && URL_LIKE_KEY.test(currentKey)) {
      return redactUrl(value);
    }
    return redactStringSecrets(value);
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueInner(item, seen, inheritedSecretKey, currentKey));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const secretKey = isSecretKeyName(key) ? key : inheritedSecretKey;
    if (secretKey !== undefined) {
      if (typeof entry === "string") {
        out[key] = entry.length === 0 ? "" : REDACTED;
      } else if (entry !== null && typeof entry === "object") {
        out[key] = redactValueInner(entry, seen, secretKey, key);
      } else {
        out[key] = entry;
      }
    } else {
      out[key] = redactValueInner(entry, seen, undefined, key);
    }
  }
  return out;
}

/** Deep-clone and strictly redact any secret keys, secret arrays/objects, URLs, or secret token patterns in a JSON payload. */
export function redactPayload<T>(value: T): T {
  return redactValueInner(value, new WeakSet<object>()) as T;
}

function scanHeaderValue(headerName: string, headerVal: unknown, childPath: string, out: SecretMatch[]): void {
  if (Array.isArray(headerVal)) {
    for (let i = 0; i < headerVal.length; i += 1) {
      scanHeaderValue(headerName, headerVal[i], `${childPath}[${i}]`, out);
    }
    return;
  }
  if (typeof headerVal !== "string" || isRedactedToken(headerVal)) return;
  if (isSecretHeaderName(headerName)) {
    out.push({ path: childPath, reason: `unredacted-secret-header:${headerName}` });
    return;
  }
  if (headerName === "location" || headerName === "referer" || headerName === "referrer" || URL_LIKE_KEY.test(headerName)) {
    scanUrlSecrets(headerVal, childPath, out);
  } else {
    INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
    for (const m of headerVal.matchAll(INLINE_ABSOLUTE_URL_RE)) {
      scanUrlSecrets(m[0]!, childPath, out);
    }
  }
  for (const reason of matchStringSecretPatterns(headerVal)) {
    out.push({ path: childPath, reason });
  }
}

function scanSecretsInner(
  value: unknown,
  currentPath: string,
  out: SecretMatch[],
  seen: WeakSet<object>,
  inheritedSecretKey?: string,
  currentKey?: string,
): void {
  if (typeof value === "string") {
    if (isRedactedToken(value)) return;
    const patterns = matchStringSecretPatterns(value);
    for (const reason of patterns) {
      out.push({ path: currentPath, reason });
    }
    if (currentKey && URL_LIKE_KEY.test(currentKey)) {
      scanUrlSecrets(value, currentPath, out);
    } else if (isRelativeUrlString(value)) {
      scanUrlSecrets(value, currentPath, out);
    } else {
      INLINE_ABSOLUTE_URL_RE.lastIndex = 0;
      for (const m of value.matchAll(INLINE_ABSOLUTE_URL_RE)) {
        scanUrlSecrets(m[0]!, currentPath, out);
      }
    }
    if (patterns.length === 0 && inheritedSecretKey !== undefined) {
      out.push({ path: currentPath, reason: `unredacted-secret-field:${inheritedSecretKey}` });
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanSecretsInner(value[i], `${currentPath}[${i}]`, out, seen, inheritedSecretKey, currentKey);
    }
    return;
  }

  // Validated ShapeNode / ResponseShape descriptors hold only structural type tags, never raw secret values.
  if (isShapeNode(value) || isResponseShape(value)) return;

  const rec = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(rec)) {
    const childPath = currentPath ? `${currentPath}.${key}` : key;
    if (key === "headers" && entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      for (const [headerName, headerVal] of Object.entries(entry as Record<string, unknown>)) {
        scanHeaderValue(headerName.toLowerCase(), headerVal, `${childPath}.${headerName}`, out);
      }
      continue;
    }
    const nextSecretKey = isSecretKeyName(key) ? key : inheritedSecretKey;
    scanSecretsInner(entry, childPath, out, seen, nextSecretKey, key);
  }
}

/** Find all unredacted secrets in a string, header map, URL, or nested JSON structure. */
export function findSecrets(value: unknown, rootPath = "$"): readonly SecretMatch[] {
  const matches: SecretMatch[] = [];
  scanSecretsInner(value, rootPath, matches, new WeakSet<object>());
  return matches;
}

/** Assert that a value contains zero unredacted secrets; throws {@link SecretLeakError} otherwise. */
export function assertNoSecrets(value: unknown, context?: string): void {
  const matches = findSecrets(value);
  if (matches.length > 0) {
    throw new SecretLeakError(matches, context);
  }
}

// ---------------------------------------------------------------------------
// 2. Canonicalized shape extraction & diffing
// ---------------------------------------------------------------------------

/** Volatile value class normalized away during shape comparison. */
export type VolatileKind = "uuid" | "iso-date" | "unix-timestamp" | "request-id" | "nonce" | "signature";

const VALID_VOLATILE_KINDS = new Set<string>(["uuid", "iso-date", "unix-timestamp", "request-id", "nonce", "signature"]);

/** Canonical structural JSON type representation. */
export type ShapeNode =
  | { readonly kind: "null" }
  | { readonly kind: "boolean" }
  | { readonly kind: "number"; readonly volatile?: "unix-timestamp" }
  | { readonly kind: "string"; readonly volatile?: VolatileKind }
  | { readonly kind: "array"; readonly item: ShapeNode; readonly empty?: boolean }
  | { readonly kind: "object"; readonly fields: Readonly<Record<string, ShapeNode>> }
  | { readonly kind: "union"; readonly variants: readonly ShapeNode[] }
  | { readonly kind: "unknown" };

/** Structural HTTP response contract shape. */
export interface ResponseShape {
  readonly status: number;
  readonly contentType: string;
  readonly body: ShapeNode;
}

/** Options controlling {@link extractShape}. */
export interface ExtractShapeOptions {
  readonly ignoreKeys?: readonly string[];
  /** Strip default transport-level volatile keys (`request_id`, `nonce`, `signature`, `trace_id`, etc.). Default: true. */
  readonly stripVolatileKeys?: boolean;
}

/** Options controlling {@link diffShapes}. */
export interface DiffShapesOptions extends ExtractShapeOptions {
  /** Allow actual object to contain extra keys absent in expected. Default: false. */
  readonly allowExtraKeys?: boolean;
  /** Compare only media type (`application/json`) ignoring parameters like `; charset=utf-8`. Default: true. */
  readonly ignoreContentTypeParams?: boolean;
}

/** Single structural contract mismatch reported by {@link diffShapes}. */
export interface ShapeDiffIssue {
  readonly path: string;
  readonly kind:
    | "status"
    | "content-type"
    | "missing-key"
    | "extra-key"
    | "type-mismatch"
    | "nullability-mismatch"
    | "array-item-mismatch";
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
}

/** Outcome returned by {@link diffShapes}. */
export interface ShapeDiffResult {
  readonly ok: boolean;
  readonly issues: readonly ShapeDiffIssue[];
}

const DEFAULT_VOLATILE_KEYS = new Set([
  "request_id",
  "requestid",
  "req_id",
  "reqid",
  "x-request-id",
  "trace_id",
  "traceid",
  "nonce",
  "signature",
  "sig",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const REQUEST_ID_RE = /^(?:req|chatcmpl|cmpl|msg|evt|run|call|resp|tr|trace)[_-][A-Za-z0-9_-]{6,}$/;

function classifyVolatileString(value: string, key?: string): VolatileKind | undefined {
  if (UUID_RE.test(value)) return "uuid";
  if (ISO_DATE_RE.test(value)) return "iso-date";
  if (REQUEST_ID_RE.test(value)) return "request-id";
  const lowerKey = key?.toLowerCase();
  if (lowerKey === "nonce") return "nonce";
  if (lowerKey === "signature" || lowerKey === "sig") return "signature";
  return undefined;
}

function isUnixTimestamp(value: number, key?: string): boolean {
  if (!Number.isInteger(value)) return false;
  const looksLikeSec = value >= 1_000_000_000 && value <= 9_999_999_999;
  const looksLikeMs = value >= 1_000_000_000_000 && value <= 9_999_999_999_999;
  if (!looksLikeSec && !looksLikeMs) return false;
  if (!key) return true;
  const lower = key.toLowerCase();
  return (
    lower.includes("time") ||
    lower.includes("created") ||
    lower.includes("updated") ||
    lower.includes("expir") ||
    lower.includes("at") ||
    lower === "ts" ||
    lower === "iat" ||
    lower === "exp" ||
    lower === "nbf" ||
    looksLikeMs
  );
}

function shapeSignature(node: ShapeNode): string {
  switch (node.kind) {
    case "null":
    case "boolean":
    case "number":
    case "string":
    case "unknown":
      return node.kind;
    case "array":
      return `array<${shapeSignature(node.item)}>`;
    case "object": {
      const entries = Object.keys(node.fields)
        .sort()
        .map((k) => `${k}:${shapeSignature(node.fields[k]!)}`);
      return `{${entries.join(",")}}`;
    }
    case "union":
      return node.variants.map(shapeSignature).sort().join("|");
  }
}

function mergeShapes(a: ShapeNode, b: ShapeNode): ShapeNode {
  if (a.kind === "unknown") return b;
  if (b.kind === "unknown") return a;
  if (a.kind === b.kind) {
    if (a.kind === "null" || a.kind === "boolean") return a;
    if (a.kind === "number" && b.kind === "number") {
      return a.volatile === b.volatile ? a : { kind: "number" };
    }
    if (a.kind === "string" && b.kind === "string") {
      return a.volatile === b.volatile ? a : { kind: "string" };
    }
    if (a.kind === "array" && b.kind === "array") {
      if (a.empty) return b;
      if (b.empty) return a;
      return { kind: "array", item: mergeShapes(a.item, b.item) };
    }
    if (a.kind === "object" && b.kind === "object") {
      const fields: Record<string, ShapeNode> = {};
      const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
      for (const key of [...keys].sort()) {
        const left = a.fields[key];
        const right = b.fields[key];
        if (left && right) fields[key] = mergeShapes(left, right);
        else if (left) fields[key] = mergeShapes(left, { kind: "null" });
        else if (right) fields[key] = mergeShapes({ kind: "null" }, right);
      }
      return { kind: "object", fields };
    }
  }
  const flat: ShapeNode[] = [];
  const push = (node: ShapeNode): void => {
    if (node.kind === "union") {
      for (const v of node.variants) push(v);
      return;
    }
    const sig = shapeSignature(node);
    if (!flat.some((existing) => shapeSignature(existing) === sig)) flat.push(node);
  };
  push(a);
  push(b);
  return flat.length === 1 ? flat[0]! : { kind: "union", variants: flat };
}

/** Extract a canonical structural JSON shape, normalizing volatile values and stripping ignored keys. */
export function extractShape(value: unknown, options?: ExtractShapeOptions): ShapeNode {
  const ignore = new Set((options?.ignoreKeys ?? []).map((k) => k.toLowerCase()));
  const stripVolatileKeys = options?.stripVolatileKeys ?? true;

  const visit = (val: unknown, key?: string): ShapeNode => {
    if (val === null || val === undefined) return { kind: "null" };
    if (typeof val === "boolean") return { kind: "boolean" };
    if (typeof val === "number") {
      return isUnixTimestamp(val, key) ? { kind: "number", volatile: "unix-timestamp" } : { kind: "number" };
    }
    if (typeof val === "string") {
      const volatile = classifyVolatileString(val, key);
      return volatile ? { kind: "string", volatile } : { kind: "string" };
    }
    if (Array.isArray(val)) {
      if (val.length === 0) return { kind: "array", item: { kind: "unknown" }, empty: true };
      let merged: ShapeNode = visit(val[0]);
      for (let i = 1; i < val.length; i += 1) {
        merged = mergeShapes(merged, visit(val[i]));
      }
      return { kind: "array", item: merged };
    }
    if (typeof val === "object") {
      const fields: Record<string, ShapeNode> = {};
      for (const fieldKey of Object.keys(val as Record<string, unknown>).sort()) {
        const lower = fieldKey.toLowerCase();
        if (ignore.has(lower)) continue;
        if (stripVolatileKeys && DEFAULT_VOLATILE_KEYS.has(lower)) continue;
        fields[fieldKey] = visit((val as Record<string, unknown>)[fieldKey], fieldKey);
      }
      return { kind: "object", fields };
    }
    return { kind: "unknown" };
  };

  return visit(value);
}

/** Normalize a `content-type` header to its media type (e.g. `application/json`). */
export function normalizeContentType(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

function hasOnlyKeys(rec: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(rec);
  return keys.every((k) => allowed.includes(k));
}

function isShapeNode(value: unknown): value is ShapeNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const kind = rec.kind;
  if (typeof kind !== "string") return false;

  switch (kind) {
    case "null":
    case "boolean":
    case "unknown":
      return hasOnlyKeys(rec, ["kind"]);
    case "number":
      return (
        hasOnlyKeys(rec, ["kind", "volatile"]) &&
        (rec.volatile === undefined || rec.volatile === "unix-timestamp")
      );
    case "string":
      return (
        hasOnlyKeys(rec, ["kind", "volatile"]) &&
        (rec.volatile === undefined || (typeof rec.volatile === "string" && VALID_VOLATILE_KINDS.has(rec.volatile)))
      );
    case "array":
      return (
        hasOnlyKeys(rec, ["kind", "item", "empty"]) &&
        isShapeNode(rec.item) &&
        (rec.empty === undefined || typeof rec.empty === "boolean")
      );
    case "object": {
      if (!hasOnlyKeys(rec, ["kind", "fields"])) return false;
      if (typeof rec.fields !== "object" || rec.fields === null || Array.isArray(rec.fields)) return false;
      return Object.values(rec.fields as Record<string, unknown>).every((v) => isShapeNode(v));
    }
    case "union":
      return (
        hasOnlyKeys(rec, ["kind", "variants"]) &&
        Array.isArray(rec.variants) &&
        rec.variants.every((v) => isShapeNode(v))
      );
    default:
      return false;
  }
}

function isResponseShape(value: unknown): value is ResponseShape {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    hasOnlyKeys(rec, ["status", "contentType", "body"]) &&
    typeof rec.status === "number" &&
    typeof rec.contentType === "string" &&
    isShapeNode(rec.body)
  );
}

function describeShape(node: ShapeNode): string {
  switch (node.kind) {
    case "null":
    case "boolean":
    case "number":
    case "string":
    case "unknown":
      return node.kind;
    case "array":
      return node.empty ? "array<empty>" : `array<${describeShape(node.item)}>`;
    case "object":
      return `object{${Object.keys(node.fields).sort().join(", ")}}`;
    case "union":
      return node.variants.map(describeShape).join(" | ");
  }
}

function stripIgnoredFromNode(node: ShapeNode, ignore: ReadonlySet<string>, stripVolatileKeys: boolean): ShapeNode {
  if (node.kind === "object") {
    const fields: Record<string, ShapeNode> = {};
    for (const [k, v] of Object.entries(node.fields)) {
      const lower = k.toLowerCase();
      if (ignore.has(lower)) continue;
      if (stripVolatileKeys && DEFAULT_VOLATILE_KEYS.has(lower)) continue;
      fields[k] = stripIgnoredFromNode(v, ignore, stripVolatileKeys);
    }
    return { kind: "object", fields };
  }
  if (node.kind === "array") {
    return { ...node, item: stripIgnoredFromNode(node.item, ignore, stripVolatileKeys) };
  }
  if (node.kind === "union") {
    return { kind: "union", variants: node.variants.map((v) => stripIgnoredFromNode(v, ignore, stripVolatileKeys)) };
  }
  return node;
}

function diffNodes(
  expected: ShapeNode,
  actual: ShapeNode,
  path: string,
  issues: ShapeDiffIssue[],
  allowExtraKeys: boolean,
): void {
  if (expected.kind === "unknown" || actual.kind === "unknown") return;

  if (expected.kind === "union") {
    const actualVariants = actual.kind === "union" ? actual.variants : [actual];
    const allSatisfied = actualVariants.every((av) =>
      expected.variants.some((ev) => {
        const probe: ShapeDiffIssue[] = [];
        diffNodes(ev, av, path, probe, allowExtraKeys);
        return probe.length === 0;
      }),
    );
    if (!allSatisfied) {
      const isNullability = actual.kind === "null" || expected.variants.some((v) => v.kind === "null");
      issues.push({
        path,
        kind: isNullability ? "nullability-mismatch" : "type-mismatch",
        expected: describeShape(expected),
        actual: describeShape(actual),
        message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
      });
    }
    return;
  }

  if (actual.kind === "union") {
    const hasNull = actual.variants.some((v) => v.kind === "null");
    issues.push({
      path,
      kind: hasNull ? "nullability-mismatch" : "type-mismatch",
      expected: describeShape(expected),
      actual: describeShape(actual),
      message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
    });
    return;
  }

  if (expected.kind !== actual.kind) {
    const isNullability = expected.kind === "null" || actual.kind === "null";
    issues.push({
      path,
      kind: isNullability ? "nullability-mismatch" : "type-mismatch",
      expected: describeShape(expected),
      actual: describeShape(actual),
      message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
    });
    return;
  }

  if (expected.kind === "array" && actual.kind === "array") {
    if (expected.empty) return;
    if (actual.empty) {
      issues.push({
        path,
        kind: "type-mismatch",
        expected: describeShape(expected),
        actual: describeShape(actual),
        message: `${path}: expected non-empty ${describeShape(expected)}, got ${describeShape(actual)}`,
      });
      return;
    }
    const itemIssues: ShapeDiffIssue[] = [];
    diffNodes(expected.item, actual.item, `${path}[]`, itemIssues, allowExtraKeys);
    for (const issue of itemIssues) {
      issues.push(issue);
    }
    return;
  }

  if (expected.kind === "object" && actual.kind === "object") {
    for (const key of Object.keys(expected.fields).sort()) {
      const childPath = `${path}.${key}`;
      if (!Object.hasOwn(actual.fields, key)) {
        issues.push({
          path: childPath,
          kind: "missing-key",
          expected: describeShape(expected.fields[key]!),
          actual: "<missing>",
          message: `${childPath}: missing required key (expected ${describeShape(expected.fields[key]!)})`,
        });
        continue;
      }
      diffNodes(expected.fields[key]!, actual.fields[key]!, childPath, issues, allowExtraKeys);
    }
    if (!allowExtraKeys) {
      for (const key of Object.keys(actual.fields).sort()) {
        if (!Object.hasOwn(expected.fields, key)) {
          const childPath = `${path}.${key}`;
          issues.push({
            path: childPath,
            kind: "extra-key",
            expected: "<absent>",
            actual: describeShape(actual.fields[key]!),
            message: `${childPath}: unexpected extra key (${describeShape(actual.fields[key]!)})`,
          });
        }
      }
    }
  }
}

/**
 * Compare two HTTP {@link ResponseShape} envelopes, two {@link ShapeNode} trees, or two raw JSON payloads.
 * Strips volatile fields and reports status, content-type, missing/extra keys, nullability, and array item mismatches.
 */
export function diffShapes(
  expected: ResponseShape | ShapeNode | unknown,
  actual: ResponseShape | ShapeNode | unknown,
  options?: DiffShapesOptions,
): ShapeDiffResult {
  const issues: ShapeDiffIssue[] = [];
  const allowExtraKeys = options?.allowExtraKeys ?? false;
  const ignore = new Set((options?.ignoreKeys ?? []).map((k) => k.toLowerCase()));
  const stripVolatileKeys = options?.stripVolatileKeys ?? true;
  const ignoreContentTypeParams = options?.ignoreContentTypeParams ?? true;

  if (isResponseShape(expected) && isResponseShape(actual)) {
    if (expected.status !== actual.status) {
      issues.push({
        path: "$.status",
        kind: "status",
        expected: String(expected.status),
        actual: String(actual.status),
        message: `$.status: expected HTTP ${expected.status}, got HTTP ${actual.status}`,
      });
    }
    const expCt = ignoreContentTypeParams ? normalizeContentType(expected.contentType) : expected.contentType.trim().toLowerCase();
    const actCt = ignoreContentTypeParams ? normalizeContentType(actual.contentType) : actual.contentType.trim().toLowerCase();
    if (expCt !== actCt) {
      issues.push({
        path: "$.contentType",
        kind: "content-type",
        expected: expCt,
        actual: actCt,
        message: `$.contentType: expected "${expCt}", got "${actCt}"`,
      });
    }
    const expBody = stripIgnoredFromNode(expected.body, ignore, stripVolatileKeys);
    const actBody = stripIgnoredFromNode(actual.body, ignore, stripVolatileKeys);
    diffNodes(expBody, actBody, "$.body", issues, allowExtraKeys);
    return { ok: issues.length === 0, issues };
  }

  const expNode = isShapeNode(expected)
    ? stripIgnoredFromNode(expected, ignore, stripVolatileKeys)
    : extractShape(expected, options);
  const actNode = isShapeNode(actual)
    ? stripIgnoredFromNode(actual, ignore, stripVolatileKeys)
    : extractShape(actual, options);
  diffNodes(expNode, actNode, "$", issues, allowExtraKeys);
  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// 3. Opt-in real-API HTTP capture & emulator parity verification
// ---------------------------------------------------------------------------

/** Options for {@link captureExchange}. */
export interface CaptureExchangeOptions {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly extractOptions?: ExtractShapeOptions;
  readonly fetchImpl?: typeof fetch;
}

/** Redacted HTTP request/response contract artifact produced by {@link captureExchange}. */
export interface CapturedExchange {
  readonly version: 1;
  readonly capturedAt: string;
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body?: unknown;
  };
  readonly response: {
    readonly status: number;
    readonly contentType: string;
    readonly headers: Record<string, string>;
    readonly body?: unknown;
  };
  readonly shape: ResponseShape;
}

function serializeRequestBody(body: unknown, headers: Record<string, string>): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
  if (!hasContentType) headers["content-type"] = "application/json";
  return JSON.stringify(body);
}

async function parseFetchBody(res: Response): Promise<{ readonly contentType: string; readonly body: unknown }> {
  const contentType = res.headers.get("content-type") ?? "";
  const media = normalizeContentType(contentType);
  const text = await res.text();
  if (text.trim() === "") return { contentType, body: null };
  if (media.includes("json") || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
    try {
      return { contentType, body: JSON.parse(text) as unknown };
    } catch {
      return { contentType, body: text };
    }
  }
  return { contentType, body: text };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** Perform an opt-in live HTTP request, redact all secrets, verify zero leaks, and return the captured exchange + shape. */
export async function captureExchange(options: CaptureExchangeOptions): Promise<CapturedExchange> {
  const method = (options.method ?? "GET").toUpperCase();
  const outboundHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  const wireBody = method === "GET" || method === "HEAD" ? undefined : serializeRequestBody(options.body, outboundHeaders);
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const res = await doFetch(options.url, {
    method,
    headers: outboundHeaders,
    body: wireBody,
  });

  const { contentType, body: rawResponseBody } = await parseFetchBody(res);
  const redactedResponseBody = redactPayload(rawResponseBody);
  const shape: ResponseShape = {
    status: res.status,
    contentType: normalizeContentType(contentType),
    body: extractShape(redactedResponseBody, options.extractOptions),
  };

  const exchange: CapturedExchange = {
    version: 1,
    capturedAt: new Date().toISOString(),
    request: {
      method,
      url: redactUrl(options.url),
      headers: redactHeaders(outboundHeaders),
      ...(options.body !== undefined ? { body: redactPayload(options.body) } : {}),
    },
    response: {
      status: res.status,
      contentType,
      headers: redactHeaders(headersToRecord(res.headers)),
      body: redactedResponseBody,
    },
    shape,
  };

  assertNoSecrets(exchange, "captureExchange");
  return exchange;
}

/** Persist a {@link CapturedExchange} atomically after verifying zero unredacted secrets exist. */
export function saveCapture(filePath: string, capture: CapturedExchange): void {
  assertNoSecrets(capture, filePath);
  saveJsonAtomic(filePath, capture);
}

/** Options for {@link verifyEmulatorParity}. */
export interface VerifyEmulatorParityOptions {
  readonly realCapture: CapturedExchange;
  readonly emulatorOrigin: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly diffOptions?: DiffShapesOptions;
  readonly fetchImpl?: typeof fetch;
}

/** Result of comparing a local emulator response against a captured real-API exchange. */
export interface ParityVerificationResult {
  readonly ok: boolean;
  readonly verifiedAt: string;
  readonly emulatorUrl: string;
  readonly method: string;
  readonly expectedShape: ResponseShape;
  readonly actualShape: ResponseShape;
  readonly issues: readonly ShapeDiffIssue[];
}

/** Hit a local emulator endpoint and diff its response shape against a redacted real-API capture. */
export async function verifyEmulatorParity(
  options: VerifyEmulatorParityOptions,
): Promise<ParityVerificationResult> {
  const method = (options.method ?? options.realCapture.request.method ?? "GET").toUpperCase();
  const normalizedOrigin = options.emulatorOrigin.replace(/\/+$/, "");
  const normalizedPath = options.path.startsWith("/") ? options.path : `/${options.path}`;
  const emulatorUrl = `${normalizedOrigin}${normalizedPath}`;
  const outboundHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  const payload = options.body !== undefined ? options.body : options.realCapture.request.body;
  const wireBody = method === "GET" || method === "HEAD" ? undefined : serializeRequestBody(payload, outboundHeaders);
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const res = await doFetch(emulatorUrl, {
    method,
    headers: outboundHeaders,
    body: wireBody,
  });

  const { contentType, body: parsedBody } = await parseFetchBody(res);
  const actualShape: ResponseShape = {
    status: res.status,
    contentType: normalizeContentType(contentType),
    body: extractShape(parsedBody, options.diffOptions),
  };

  const diff = diffShapes(options.realCapture.shape, actualShape, options.diffOptions);
  return {
    ok: diff.ok,
    verifiedAt: new Date().toISOString(),
    emulatorUrl,
    method,
    expectedShape: options.realCapture.shape,
    actualShape,
    issues: diff.issues,
  };
}
