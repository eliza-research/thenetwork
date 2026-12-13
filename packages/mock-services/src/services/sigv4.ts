import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface SigV4VerifyOptions {
  region?: string;
  service?: string;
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

const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

const hmacBytes = (key: Uint8Array | string, text: string): Buffer =>
  createHmac("sha256", key).update(text).digest();

const rfc3986Encode = (s: string): string =>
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
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  // Date.UTC rolls out-of-range fields over (month 13 becomes next January),
  // so a stamp like 20261340T999999Z would otherwise parse as a real time.
  const d = new Date(ms);
  const roundTrips =
    d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) &&
    d.getUTCHours() === Number(m[4]) && d.getUTCMinutes() === Number(m[5]) && d.getUTCSeconds() === Number(m[6]);
  return roundTrips ? ms : undefined;
}

/** The credential-scope date is the signing date: it must be the x-amz-date day. */
function scopeDateMatches(amzDate: string, date: string): boolean {
  return parseAmzDateMs(amzDate) !== undefined && amzDate.slice(0, 8) === date;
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

/** Decode AWS chunked payload framing used by `@aws-sdk/client-s3` streaming uploads. */
export function decodeAwsChunkedIfNeeded(req: Request, raw: Uint8Array): Uint8Array {
  const sha = req.headers.get("x-amz-content-sha256") ?? "";
  if (!sha.startsWith("STREAMING-") || !req.headers.has("x-amz-decoded-content-length")) {
    return raw;
  }
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    let crlf = -1;
    for (let i = offset; i < raw.byteLength - 1; i++) {
      if (raw[i] === 0x0d && raw[i + 1] === 0x0a) {
        crlf = i;
        break;
      }
    }
    if (crlf < 0) return raw;
    const headerLine = new TextDecoder().decode(raw.subarray(offset, crlf));
    const sizeHex = headerLine.split(";")[0]?.trim() ?? "";
    const chunkLen = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkLen) || chunkLen < 0) return raw;
    offset = crlf + 2;
    if (chunkLen === 0) break;
    out.push(raw.subarray(offset, offset + chunkLen));
    offset += chunkLen + 2;
  }
  const total = out.reduce((n, b) => n + b.byteLength, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const part of out) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return merged;
}

function parseOriginalUrl(req: Request): URL | null {
  const raw = req.headers.get("x-twin-original-url")?.trim();
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function regionMatches(actual: string, expected: string | undefined): boolean {
  if (!expected) return true;
  if (actual === expected) return true;
  // Cloudflare R2 treats "us-east-1" and "" as aliases for "auto".
  if (expected === "auto" && (actual === "us-east-1" || actual === "")) return true;
  return false;
}

export function verifySigV4(
  req: Request,
  body: Uint8Array,
  credentials: SigV4Credentials | readonly SigV4Credentials[],
  opts: SigV4VerifyOptions = {},
): SigV4VerifyResult {
  const credList = Array.isArray(credentials) ? credentials : [credentials];
  const expectedService = opts.service ?? "s3";
  const reqUrl = new URL(req.url);
  const origUrl = parseOriginalUrl(req);
  const authHeader = req.headers.get("authorization");

  if (authHeader) {
    if (origUrl) {
      const origRes = verifyHeaderSigV4(req, origUrl, body, authHeader, credList, expectedService, opts.region, true);
      if (origRes.ok || origRes.reason !== "signature_mismatch") return origRes;
    }
    return verifyHeaderSigV4(req, reqUrl, body, authHeader, credList, expectedService, opts.region, false);
  }
  const hasQuerySig =
    reqUrl.searchParams.has("X-Amz-Algorithm") ||
    reqUrl.searchParams.has("X-Amz-Signature") ||
    Boolean(origUrl && (origUrl.searchParams.has("X-Amz-Algorithm") || origUrl.searchParams.has("X-Amz-Signature")));
  if (hasQuerySig) {
    if (origUrl) {
      const origRes = verifyQuerySigV4(req, origUrl, credList, expectedService, opts.region, opts.nowMs, true);
      if (origRes.ok || origRes.reason !== "signature_mismatch") return origRes;
    }
    return verifyQuerySigV4(req, reqUrl, credList, expectedService, opts.region, opts.nowMs, false);
  }
  return { ok: false, reason: "missing_auth" };
}

function verifyHeaderSigV4(
  req: Request,
  url: URL,
  body: Uint8Array,
  authHeader: string,
  credList: readonly SigV4Credentials[],
  expectedService: string,
  expectedRegion: string | undefined,
  useUrlHost: boolean,
): SigV4VerifyResult {
  const m =
    /^AWS4-HMAC-SHA256\s+Credential=([^/\s,]+)\/(\d{8})\/([^/\s,]+)\/([^/\s,]+)\/aws4_request,\s*SignedHeaders=([a-z0-9;-]+),\s*Signature=([0-9a-fA-F]{64})$/.exec(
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
  if (!scopeDateMatches(amzDate, date)) return { ok: false, reason: "malformed_auth" };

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
      const value =
        name === "host"
          ? useUrlHost
            ? url.host
            : (req.headers.get("host") ?? url.host)
          : (req.headers.get(name) ?? "");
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

  return { ok: true, mode: "header", accessKeyId, region, service, date, signedHeaders };
}

function verifyQuerySigV4(
  req: Request,
  url: URL,
  credList: readonly SigV4Credentials[],
  expectedService: string,
  expectedRegion: string | undefined,
  nowMs: number | undefined,
  useUrlHost: boolean,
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
  const credMatch = /^([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request$/.exec(credential);
  if (!credMatch) return { ok: false, reason: "malformed_auth" };

  const [, accessKeyId, date, region, service] = credMatch as unknown as [string, string, string, string, string];
  const cred = credList.find((c) => c.accessKeyId === accessKeyId);
  if (!cred) return { ok: false, reason: "unknown_access_key" };
  if (!regionMatches(region, expectedRegion)) return { ok: false, reason: "region_mismatch" };
  if (service !== expectedService) return { ok: false, reason: "service_mismatch" };
  if (!scopeDateMatches(amzDate, date)) return { ok: false, reason: "malformed_auth" };

  if (expiresRaw !== null && nowMs !== undefined) {
    const expiresSec = Number(expiresRaw);
    const issuedMs = parseAmzDateMs(amzDate);
    if (!Number.isFinite(expiresSec) || expiresSec < 0 || issuedMs === undefined || nowMs > issuedMs + expiresSec * 1000) {
      return { ok: false, reason: "expired_presign" };
    }
  }

  const signedHeaders = signedHeadersRaw.split(";").filter(Boolean);
  const canonicalHeaders = signedHeaders
    .map((name) => {
      const value =
        name === "host"
          ? useUrlHost
            ? url.host
            : (req.headers.get("host") ?? url.host)
          : (req.headers.get(name) ?? "");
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

  return { ok: true, mode: "query", accessKeyId, region, service, date, signedHeaders };
}
