import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface SigV4VerifyOptions {
  /** Expected region or accepted region aliases (e.g. "auto" or ["auto", "us-east-1"]). If omitted, any region in the credential scope is accepted. */
  region?: string | readonly string[];
  /** Expected AWS service (default "s3"). */
  service?: string;
  /** Optional clock time in ms to enforce X-Amz-Expires on query-presigned URLs. */
  nowMs?: number;
}

export type SigV4VerifyResult =
  | {
      ok: true;
      mode: "header" | "query";
      accessKeyId: string;
      region: string;
      service: string;
      date: string;
      signedHeaders: string[];
    }
  | {
      ok: false;
      reason:
        | "missing_auth"
        | "malformed_auth"
        | "unknown_access_key"
        | "region_mismatch"
        | "service_mismatch"
        | "payload_hash_mismatch"
        | "missing_amz_date"
        | "expired_presign"
        | "signature_mismatch";
    };

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

const hmacBytes = (key: Uint8Array | string, text: string): Buffer =>
  createHmac("sha256", key).update(text).digest();

export const rfc3986Encode = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function canonicalUri(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => {
      if (!segment) return "";
      try {
        return rfc3986Encode(decodeURIComponent(segment));
      } catch {
        return rfc3986Encode(segment);
      }
    })
    .join("/");
}

function canonicalQuery(searchParams: URLSearchParams, excludeKeys?: ReadonlySet<string>): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    if (excludeKeys?.has(k)) continue;
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function deriveSigningKey(secretAccessKey: string, date: string, region: string, service: string): Buffer {
  return [date, region, service, "aws4_request"].reduce<Buffer | string>(
    (key, part) => hmacBytes(key, part),
    `AWS4${secretAccessKey}`,
  ) as Buffer;
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a.toLowerCase(), "hex"), Buffer.from(b.toLowerCase(), "hex"));
}

function parseAmzDateMs(amzDate: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  const ms = Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!, parts[3]!, parts[4]!, parts[5]!);
  const d = new Date(ms);
  // Date.UTC rolls impossible fields over (30 Feb becomes 2 Mar, 24:00 the
  // next day), which would move a presign's expiry window; reject them.
  const roundTrips =
    d.getUTCFullYear() === parts[0] && d.getUTCMonth() === parts[1]! - 1 && d.getUTCDate() === parts[2] &&
    d.getUTCHours() === parts[3] && d.getUTCMinutes() === parts[4] && d.getUTCSeconds() === parts[5];
  return roundTrips ? ms : undefined;
}

const STREAMING_PAYLOAD_MARKERS = new Set([
  "UNSIGNED-PAYLOAD",
  "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
  "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER",
  "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
]);

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Real AWS SigV4 validator supporting:
 * - Authorization header signing (AWS4-HMAC-SHA256)
 * - Query-string presigned URLs (X-Amz-Algorithm=AWS4-HMAC-SHA256)
 * - UNSIGNED-PAYLOAD, streaming payload markers, and exact x-amz-content-sha256 verification
 */
export function verifySigV4(
  req: Request,
  body: Uint8Array,
  credentials: SigV4Credentials | readonly SigV4Credentials[],
  opts: SigV4VerifyOptions = {},
): SigV4VerifyResult {
  const credList = Array.isArray(credentials) ? credentials : [credentials];
  const expectedService = opts.service ?? "s3";
  const url = new URL(req.url);
  const authHeader = req.headers.get("authorization");

  if (authHeader) {
    return verifyHeaderSigV4(req, url, body, authHeader, credList, expectedService, opts.region);
  }

  if (url.searchParams.has("X-Amz-Algorithm") || url.searchParams.has("X-Amz-Signature")) {
    return verifyQuerySigV4(req, url, credList, expectedService, opts.region, opts.nowMs);
  }

  return { ok: false, reason: "missing_auth" };
}

function regionMatches(actual: string, expected: string | readonly string[] | undefined): boolean {
  if (expected === undefined) return true;
  if (typeof expected === "string") {
    return actual === expected || (expected === "auto" && (actual === "us-east-1" || actual === ""));
  }
  return expected.includes(actual);
}

function verifyHeaderSigV4(
  req: Request,
  url: URL,
  body: Uint8Array,
  authHeader: string,
  credList: readonly SigV4Credentials[],
  expectedService: string,
  expectedRegion: string | readonly string[] | undefined,
): SigV4VerifyResult {
  const m =
    /^AWS4-HMAC-SHA256\s+Credential=([^/\s,]+)\/(\d{8})\/([^/\s,]*)\/([^/\s,]+)\/aws4_request,\s*SignedHeaders=([a-z0-9;-]+),\s*Signature=([0-9a-fA-F]{64})$/.exec(
      authHeader.trim(),
    );
  if (!m) return { ok: false, reason: "malformed_auth" };

  const [, accessKeyId, date, region, service, signedHeadersRaw, signature] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];

  const cred = credList.find((c) => c.accessKeyId === accessKeyId);
  if (!cred) return { ok: false, reason: "unknown_access_key" };
  if (!regionMatches(region, expectedRegion)) return { ok: false, reason: "region_mismatch" };
  if (service !== expectedService) return { ok: false, reason: "service_mismatch" };

  const amzDate = req.headers.get("x-amz-date");
  if (!amzDate) return { ok: false, reason: "missing_amz_date" };

  const payloadHeader = req.headers.get("x-amz-content-sha256") ?? "";
  if (!payloadHeader) return { ok: false, reason: "payload_hash_mismatch" };
  if (!STREAMING_PAYLOAD_MARKERS.has(payloadHeader)) {
    const actualHash = sha256Hex(body);
    if (!safeHexEqual(payloadHeader, actualHash)) {
      return { ok: false, reason: "payload_hash_mismatch" };
    }
  }

  const signedHeaders = signedHeadersRaw.split(";").filter(Boolean);
  const canonicalHeaders = signedHeaders
    .map((name) => {
      const value = name === "host" ? req.headers.get("host") ?? url.host : req.headers.get(name) ?? "";
      return `${name}:${normalizeHeaderValue(value)}\n`;
    })
    .join("");

  const canonicalRequest = [
    req.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeadersRaw,
    payloadHeader,
  ].join("\n");

  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigningKey(cred.secretAccessKey, date, region, service);
  const expectedSig = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  if (!safeHexEqual(signature, expectedSig)) {
    return { ok: false, reason: "signature_mismatch" };
  }

  return {
    ok: true,
    mode: "header",
    accessKeyId,
    region,
    service,
    date,
    signedHeaders,
  };
}

function verifyQuerySigV4(
  req: Request,
  url: URL,
  credList: readonly SigV4Credentials[],
  expectedService: string,
  expectedRegion: string | readonly string[] | undefined,
  nowMs: number | undefined,
): SigV4VerifyResult {
  const alg = url.searchParams.get("X-Amz-Algorithm");
  const credential = url.searchParams.get("X-Amz-Credential");
  const amzDate = url.searchParams.get("X-Amz-Date");
  const expiresRaw = url.searchParams.get("X-Amz-Expires");
  const signedHeadersRaw = url.searchParams.get("X-Amz-SignedHeaders");
  const signature = url.searchParams.get("X-Amz-Signature");

  if (alg !== "AWS4-HMAC-SHA256" || !credential || !amzDate || !signedHeadersRaw || !signature) {
    return { ok: false, reason: "malformed_auth" };
  }

  const credMatch = /^([^/]+)\/(\d{8})\/([^/]*)\/([^/]+)\/aws4_request$/.exec(credential);
  if (!credMatch) return { ok: false, reason: "malformed_auth" };

  const [, accessKeyId, date, region, service] = credMatch as unknown as [string, string, string, string, string];
  const cred = credList.find((c) => c.accessKeyId === accessKeyId);
  if (!cred) return { ok: false, reason: "unknown_access_key" };
  if (!regionMatches(region, expectedRegion)) return { ok: false, reason: "region_mismatch" };
  if (service !== expectedService) return { ok: false, reason: "service_mismatch" };

  if (expiresRaw !== null && nowMs !== undefined) {
    // A non-finite clock must fail closed: NaN comparisons are all false, so
    // an unchecked NaN nowMs would read every presign as unexpired. The
    // expiry itself is whole seconds, at most the SigV4 presign maximum of
    // seven days.
    const expiresSec = /^\d+$/.test(expiresRaw) ? Number(expiresRaw) : Number.NaN;
    const issuedMs = parseAmzDateMs(amzDate);
    if (
      !Number.isFinite(nowMs) || !Number.isSafeInteger(expiresSec) || expiresSec > 604_800 ||
      issuedMs === undefined || nowMs > issuedMs + expiresSec * 1000
    ) {
      return { ok: false, reason: "expired_presign" };
    }
  }

  const signedHeaders = signedHeadersRaw.split(";").filter(Boolean);
  const canonicalHeaders = signedHeaders
    .map((name) => {
      const value = name === "host" ? req.headers.get("host") ?? url.host : req.headers.get(name) ?? "";
      return `${name}:${normalizeHeaderValue(value)}\n`;
    })
    .join("");

  const canonicalRequest = [
    req.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams, new Set(["X-Amz-Signature"])),
    canonicalHeaders,
    signedHeadersRaw,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigningKey(cred.secretAccessKey, date, region, service);
  const expectedSig = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  if (!safeHexEqual(signature, expectedSig)) {
    return { ok: false, reason: "signature_mismatch" };
  }

  return {
    ok: true,
    mode: "query",
    accessKeyId,
    region,
    service,
    date,
    signedHeaders,
  };
}

/**
 * Helper to create a valid SigV4-signed query presigned URL (for testing query presign verification).
 */
export function createPresignedSigV4Url(opts: {
  method?: string;
  url: string;
  credentials: SigV4Credentials;
  region?: string;
  service?: string;
  nowMs: number;
  expiresSec?: number;
}): string {
  const method = (opts.method ?? "GET").toUpperCase();
  const region = opts.region ?? "auto";
  const service = opts.service ?? "s3";
  const expiresSec = opts.expiresSec ?? 300;
  const parsed = new URL(opts.url);
  const dt = new Date(opts.nowMs);
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const date = `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}`;
  const amzDate = `${date}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}${pad(dt.getUTCSeconds())}Z`;
  const scope = `${date}/${region}/${service}/aws4_request`;

  parsed.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  parsed.searchParams.set("X-Amz-Credential", `${opts.credentials.accessKeyId}/${scope}`);
  parsed.searchParams.set("X-Amz-Date", amzDate);
  parsed.searchParams.set("X-Amz-Expires", String(expiresSec));
  parsed.searchParams.set("X-Amz-SignedHeaders", "host");

  const canonicalHeaders = `host:${parsed.host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri(parsed.pathname),
    canonicalQuery(parsed.searchParams, new Set(["X-Amz-Signature"])),
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigningKey(opts.credentials.secretAccessKey, date, region, service);
  const sig = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  parsed.searchParams.set("X-Amz-Signature", sig);
  return parsed.toString();
}
