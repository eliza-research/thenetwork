import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { RealClock, type Clock } from "../clock.ts";
import type { AppId } from "../types.ts";

export const GTM_BRIDGE_PATHS = {
  supplyDeficits: "/internal/gtm/supply-deficits",
  suppressions: "/internal/gtm/suppressions",
  attributionSummary: "/internal/gtm/attribution-summary",
  telemetry: "/internal/gtm/telemetry",
} as const;

export const GTM_BRIDGE_PATH_LIST: readonly string[] = Object.values(GTM_BRIDGE_PATHS);

export const GTM_BRIDGE_TS_HEADER = "x-gtm-bridge-ts";
export const GTM_BRIDGE_ID_HEADER = "x-gtm-bridge-id";
export const GTM_BRIDGE_SIG_HEADER = "x-gtm-bridge-sig";
export const GTM_BRIDGE_HEADERS = {
  ts: GTM_BRIDGE_TS_HEADER,
  id: GTM_BRIDGE_ID_HEADER,
  sig: GTM_BRIDGE_SIG_HEADER,
} as const;

export const GTM_BRIDGE_MIN_SECRET = 32;
export const GTM_BRIDGE_MAX_SKEW_S = 60;
export const GTM_K_ANONYMITY_FLOOR = 5;

export type GtmDigestScheme = "sha256" | "hmac-sha256";
export type GtmSuppressionChannel = "phone" | "email";
export type GtmSuppressionSource = "network" | "autogtm";

const EMAIL_RE = /^[^\s@,;<>]+@[a-z0-9.-]+\.[a-z]{2,63}$/i;
const DIGEST_HEX_RE = /^[a-f0-9]{64}$/u;
const TS_RE = /^(?:0|[1-9]\d{0,11})$/;

export function isValidGtmDigestHex(value: unknown): value is string {
  return typeof value === "string" && DIGEST_HEX_RE.test(value);
}

export function hasValidGtmSecret(secret: string | undefined): secret is string {
  if (typeof secret !== "string") return false;
  const trimmed = secret.trim();
  return trimmed.length > 0 && !/[\r\n]/.test(secret) && Buffer.byteLength(trimmed, "utf8") >= GTM_BRIDGE_MIN_SECRET;
}

/**
 * Resolves the active suppression digest scheme.
 * Fails closed (`undefined`) whenever `hmacKey` is missing/short unless `allowUnsaltedSha256`
 * is explicitly opted in for local dev AND no short/malformed key was supplied.
 */
export function activeGtmDigestScheme(
  hmacKey?: string,
  opts: { allowUnsaltedSha256?: boolean } = {},
): GtmDigestScheme | undefined {
  const trimmed = hmacKey?.trim();
  if (trimmed) return hasValidGtmSecret(trimmed) ? "hmac-sha256" : undefined;
  return opts.allowUnsaltedSha256 === true ? "sha256" : undefined;
}

/**
 * Canonical cross-service contact normalization matching AutoGTM's `priorKey` rules:
 * - phone: digits only ("phone:12125550199"), 7..15 digits
 * - email: lowercase NFKC, @googlemail.com -> @gmail.com, strip +tag and dots in gmail local part
 */
export function bridgeCanonicalContact(channel: GtmSuppressionChannel, raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let value = raw.trim().normalize("NFKC").toLowerCase();
  if (!value) return undefined;
  if (channel === "phone") {
    if (!/^[+\d\s().-]+$/.test(value)) return undefined;
    const digits = value.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15 || digits.startsWith("0")) return undefined;
    return `phone:${digits}`;
  }
  const header = /^[^<>,;]*<([^<>]+)>$/.exec(value);
  if (header && EMAIL_RE.test(header[1]!)) value = header[1]!;
  if (!EMAIL_RE.test(value)) return undefined;
  value = value.replace(/@googlemail\.com$/, "@gmail.com");
  const atIdx = value.lastIndexOf("@");
  const local = value.slice(0, atIdx);
  const domain = value.slice(atIdx + 1);
  if (
    !local || !domain || local.length > 64 || domain.length > 253
    || local.includes("..") || local.startsWith(".") || local.endsWith(".")
    || domain.includes("..") || domain.startsWith(".") || domain.endsWith(".")
    || domain.split(".").some(label => !label || label.startsWith("-") || label.endsWith("-"))
  ) {
    return undefined;
  }
  if (domain === "gmail.com") {
    const cleanLocal = local.split("+")[0]!.replaceAll(".", "");
    if (!cleanLocal) return undefined;
    return `email:${cleanLocal}@gmail.com`;
  }
  return `email:${local}@${domain}`;
}

/**
 * Computes the deterministic 64-hex cross-service contact digest without leaking raw PII
 * or The Network's private PLATFORM_HASH_KEY.
 */
export function bridgeContactDigest(
  channel: GtmSuppressionChannel,
  raw: string,
  hmacKey?: string,
  opts: { allowUnsaltedSha256?: boolean } = {},
): { digest: string; digestScheme: GtmDigestScheme; canonical: string } | undefined {
  const canonical = bridgeCanonicalContact(channel, raw);
  if (!canonical) return undefined;
  if (hmacKey !== undefined && hmacKey !== "") {
    const trimmedKey = hmacKey.trim();
    if (!hasValidGtmSecret(trimmedKey)) return undefined;
    const digest = createHmac("sha256", trimmedKey).update(canonical, "utf8").digest("hex");
    return { digest, digestScheme: "hmac-sha256", canonical };
  }
  if (opts.allowUnsaltedSha256 === false) return undefined;
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return { digest, digestScheme: "sha256", canonical };
}

function sha256Hex(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function hmacHex(secret: string, msg: string): string {
  return createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function gtmBridgeCanonical(
  method: string,
  pathWithQuery: string,
  ts: number,
  id: string,
  body: string,
): string {
  return `${method.toUpperCase()}\n${pathWithQuery}\n${ts}\n${id}\n${sha256Hex(body)}`;
}

const defaultClock: Clock = new RealClock();

export function signGtmBridgeHeaders(
  secret: string | undefined,
  req: {
    method: string;
    path: string;
    id: string;
    body: string;
    nowS?: number;
    clock?: Clock;
  },
): Record<string, string> {
  if (!hasValidGtmSecret(secret)) {
    throw new Error(`GTM_BRIDGE_SECRET missing or shorter than ${GTM_BRIDGE_MIN_SECRET} bytes`);
  }
  if (!req.id.trim() || /[\r\n]/.test(req.id)) {
    throw new Error(`${GTM_BRIDGE_ID_HEADER} must be non-empty and single-line`);
  }
  if (!req.method.trim() || /[\r\n\s]/.test(req.method) || !req.path || /[\r\n]/.test(req.path)) {
    throw new Error("GTM bridge request method and path must be single-line");
  }
  const ts = req.nowS ?? Math.floor((req.clock ?? defaultClock).now() / 1000);
  if (!Number.isSafeInteger(ts) || ts < 0) {
    throw new RangeError("GTM bridge timestamp must be a non-negative integer");
  }
  const sig = hmacHex(secret, gtmBridgeCanonical(req.method, req.path, ts, req.id, req.body));
  return {
    [GTM_BRIDGE_TS_HEADER]: String(ts),
    [GTM_BRIDGE_ID_HEADER]: req.id,
    [GTM_BRIDGE_SIG_HEADER]: sig,
  };
}

export type GtmBridgeAuthResult =
  | { ok: true; mode: "hmac"; id: string }
  | { ok: true; mode: "bearer" }
  | { ok: false; reason: "no_secret" | "missing" | "stale" | "bad_signature" | "unauthorized" };

/**
 * Verifies dedicated GTM bridge authentication (separate from human staff tokens and SERVICE_TURN_SECRET).
 * - Requires replay-protected HMAC headers (`x-gtm-bridge-ts`, `x-gtm-bridge-id`, `x-gtm-bridge-sig`) by default.
 * - Static `Authorization: Bearer <GTM_BRIDGE_SECRET>` fallback is disabled unless `allowStaticBearer: true`
 *   is explicitly enabled for dev/test callers.
 */
export function verifyGtmBridgeAuth(
  secret: string | undefined,
  req: {
    method: string;
    path: string;
    headers: { get(name: string): string | null };
    body: string;
    nowS?: number;
    clock?: Clock;
    allowStaticBearer?: boolean;
  },
): GtmBridgeAuthResult {
  if (!hasValidGtmSecret(secret)) return { ok: false, reason: "no_secret" };
  const rawTs = req.headers.get(GTM_BRIDGE_TS_HEADER);
  const id = req.headers.get(GTM_BRIDGE_ID_HEADER);
  const sig = req.headers.get(GTM_BRIDGE_SIG_HEADER);
  if (rawTs !== null || id !== null || sig !== null) {
    if (
      !rawTs || !TS_RE.test(rawTs) || !id || !id.trim() || /[\r\n]/.test(id)
      || !sig || !DIGEST_HEX_RE.test(sig) || /[\r\n\s]/.test(req.method) || /[\r\n]/.test(req.path)
    ) {
      return { ok: false, reason: "missing" };
    }
    const ts = Number(rawTs);
    const now = req.nowS ?? Math.floor((req.clock ?? defaultClock).now() / 1000);
    if (!Number.isFinite(now) || Math.abs(now - ts) > GTM_BRIDGE_MAX_SKEW_S) {
      return { ok: false, reason: "stale" };
    }
    const want = hmacHex(secret, gtmBridgeCanonical(req.method, req.path, ts, id, req.body));
    return constantTimeEqual(want, sig)
      ? { ok: true, mode: "hmac", id }
      : { ok: false, reason: "bad_signature" };
  }
  if (req.allowStaticBearer !== true) {
    return { ok: false, reason: "unauthorized" };
  }
  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (!bearer) return { ok: false, reason: "unauthorized" };
  return constantTimeEqual(bearer[1]!.trim(), secret)
    ? { ok: true, mode: "bearer" }
    : { ok: false, reason: "unauthorized" };
}

export interface GtmLoveBalance {
  readonly byGender: Readonly<Partial<Record<"woman" | "man" | "nonbinary", number>>>;
  readonly bySeeking: Readonly<Partial<Record<"woman" | "man" | "nonbinary", number>>>;
  readonly deficitSide: "woman" | "man" | "balanced" | "unknown";
  readonly imbalanceRatio: number | null;
}

export interface GtmCareerModeCounts {
  readonly jobsSeeking?: number;
  readonly jobsOffering?: number;
  readonly gigsSeeking?: number;
  readonly gigsOffering?: number;
  readonly cofounderOpen?: number;
}

export interface GtmSupplyDeficitEntry {
  readonly city: string;
  readonly appId: AppId;
  readonly desireLane: "soulmate_dating" | "ideal_friends" | "career_outcomes" | "elite_serendipity";
  readonly activeAdults: number;
  readonly waitingAdults: number;
  readonly openTicketCount: number;
  readonly deficitScore: number;
  readonly priority: "high" | "medium" | "low";
  readonly topTags: readonly string[];
  readonly loveBalance?: GtmLoveBalance;
  readonly careerModes?: GtmCareerModeCounts;
}

export interface GtmSupplyGapSignalView {
  readonly city: string;
  readonly domain: string;
  readonly distinctAdults: number;
  readonly tags: readonly string[];
  readonly emittedAt: string;
}

export interface GtmSupplyDeficitsResponse {
  readonly ok: true;
  readonly kFloor: number;
  readonly generatedAt: string;
  readonly deficits: readonly GtmSupplyDeficitEntry[];
  readonly supplyGapSignals: readonly GtmSupplyGapSignalView[];
}

export interface GtmSuppressionRecord {
  readonly digest: string;
  readonly channel: GtmSuppressionChannel;
  readonly reason: string;
  readonly permanent: boolean;
  readonly source: GtmSuppressionSource;
  readonly at: string;
}

export interface GtmSuppressionListResponse {
  readonly ok: true;
  readonly digestScheme: GtmDigestScheme;
  readonly items: readonly GtmSuppressionRecord[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface GtmSuppressionIngestItem {
  readonly digest: string;
  readonly channel: GtmSuppressionChannel;
  readonly reason: string;
  readonly permanent?: boolean;
  readonly at?: string;
}

export interface GtmSuppressionIngestRequest {
  readonly digestScheme: GtmDigestScheme;
  readonly items: readonly GtmSuppressionIngestItem[];
}

export interface GtmSuppressionIngestResponse {
  readonly ok: true;
  readonly digestScheme: GtmDigestScheme;
  readonly accepted: number;
  readonly inserted: number;
  readonly retained: number;
  readonly matchedPlatformPhones: number;
}

export interface GtmAttributionSignupBucket {
  readonly appId: AppId;
  readonly entrySurface: string;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
  readonly qrCode: string | null;
  readonly mcCode: string | null;
  readonly signups: number;
  readonly adultVerifiedSignups: number;
  readonly firstAt: string;
  readonly lastAt: string;
}

export interface GtmAttributionFunnelBucket {
  readonly appId: AppId;
  readonly event: string;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
  readonly qrBatch: string | null;
  readonly ref: string | null;
  readonly cta: string | null;
  readonly count: number;
  readonly firstDay: string;
  readonly lastDay: string;
}

export interface GtmAttributionSummaryResponse {
  readonly ok: true;
  readonly kFloor: number;
  readonly since: string | null;
  readonly until: string;
  readonly signups: readonly GtmAttributionSignupBucket[];
  readonly funnelEvents: readonly GtmAttributionFunnelBucket[];
}
