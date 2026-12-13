import { isIP } from "node:net";
import { normalizePhone } from "../../../packages/platform/src/phone.ts";
import type { AdPlatform } from "./adapters/ads.ts";
import type { MeteredAgentAuthMode } from "./agent-lifecycle.ts";
import type { TripleFtcCheckInput } from "./antifraud.ts";
import type { BdContractKind } from "./bd-engine.ts";
import type { HiringRole } from "./crowdsourcing.ts";
import type { VipOfferMode } from "./vip-engine.ts";
import {
  CANONICAL_OUTREACH_PLATFORMS,
  type AgentStatus,
  type AntiFraudClaimStatus,
  type AppId,
  type AttributionEventKind,
  type BanditArmStatus,
  type BdDealStage,
  type BrandAppId,
  type BudgetEntryType,
  type Campaign,
  type CanonicalOutreachPlatform,
  type ChannelAccount,
  type CityLaunchStage,
  type DevicePlatform,
  type DeviceStatus,
  type DeviceWarmupStage,
  type HumanRole,
  type ImplementationTier,
  type OutreachChannel,
  type OutreachDirection,
  type PayoutRail,
  type PersonaId,
  type PhoneLineType,
  type PlatformInteractionOutcome,
  type ProofKind,
  type QrBatchAssigneeType,
  type RiskDial,
  type RiskZone,
  type SubscriptionProvider,
  type TaskKind,
  type TaskStatus,
  type VendorChannel,
  type VideoAssetStage,
  type VipProspectStatus,
} from "./types.ts";

export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const APP_IDS = new Set<AppId>(["slop", "peon", "friends", "ntwrk", "all"]);
const BRAND_APP_IDS = new Set<BrandAppId>(["slop", "peon", "friends", "ntwrk"]);
const RISK_ZONES = new Set<RiskZone>(["zone_1_green", "zone_2_amber", "zone_3_red"]);
const RISK_DIALS = new Set<RiskDial>(["conservative", "balanced", "blitz", "lockdown"]);
const CAMPAIGN_STATUSES = new Set<Campaign["status"]>([
  "draft",
  "active",
  "paused",
  "completed",
  "archived",
]);
const PROVIDERS = new Set<SubscriptionProvider>(["chatgpt", "claude", "gemini", "surplus"]);
const AUTH_MODES = new Set<MeteredAgentAuthMode>(["mcp", "api"]);
const PERSONA_IDS = new Set<PersonaId>(["chadwick", "sloane", "peon", "venn", "operator"]);
const AGENT_STATUSES = new Set<AgentStatus>([
  "idle",
  "running",
  "cooldown",
  "rate_limited",
  "paused_stop",
]);
const DEVICE_PLATFORMS = new Set<DevicePlatform>(["macbook", "android", "ios"]);
const WARMUP_STAGES = new Set<DeviceWarmupStage>([
  "birth_passive",
  "light_organic",
  "branded_cadence",
  "steady_state",
]);
const DEVICE_STATUSES = new Set<DeviceStatus>([
  "online",
  "leased",
  "charging_wait",
  "thermal_cooldown",
  "needs_takeover",
  "offline",
]);
const HUMAN_ROLES = new Set<HumanRole>([
  "applicant",
  "street_worker",
  "creator",
  "agency",
  "venue",
  "vip",
]);
const OUTREACH_CHANNELS = new Set<OutreachChannel>([
  "email",
  "gmail_local",
  "craigslist",
  "rentahuman",
  "youtube",
  "tiktok",
  "instagram",
  "x",
  "reddit",
  "linkedin",
  "discord",
  "tinder",
  "bumble",
  "hinge",
  "meetup",
  "eventbrite",
  "luma",
  "partiful",
  "venue",
  "sms_opted_in",
]);
const OUTREACH_DIRECTIONS = new Set<OutreachDirection>(["outbound", "inbound"]);
const OUTREACH_DELIVERY = new Set(["standard", "gmail_review", "gmail_local"] as const);
const CANONICAL_PLATFORM_SET = new Set<CanonicalOutreachPlatform>(CANONICAL_OUTREACH_PLATFORMS);
const TASK_KINDS = new Set<TaskKind>([
  "street_fliering",
  "event_activation",
  "creator_video",
  "agency_booking",
  "print_order",
  "digital_outreach",
  "oss_dev_bounty",
]);
const VENDOR_CHANNELS = new Set<VendorChannel>([
  "craigslist",
  "rentahuman",
  "agency_email",
  "creator_direct",
  "print_api",
  "internal",
  "slop_cash",
]);
const PAYOUT_RAILS = new Set<PayoutRail>([
  "none",
  "fiat_stripe",
  "fiat_tremendous",
  "usdc_direct",
  "slop_cash",
]);
const TASK_STATUSES = new Set<TaskStatus>([
  "drafted",
  "posted_or_emailed",
  "applicant_screened",
  "contract_sent",
  "hired",
  "shift_active",
  "proof_submitted",
  "proof_verified",
  "payout_queued",
  "pending_settlement",
  "paid",
  "disputed",
  "cancelled",
]);
const PROOF_KINDS = new Set<ProofKind>([
  "street_shift",
  "creator_video",
  "event_checkin",
  "print_receipt",
  "oss_pr_merge",
]);
const PROOF_REVIEW_VERDICTS = new Set<"verified" | "rejected">(["verified", "rejected"]);
const BANDIT_ARM_STATUSES = new Set<BanditArmStatus>(["active", "killed", "paused"]);
const CHANNEL_ACCOUNT_STATUSES = new Set<ChannelAccount["status"]>([
  "warming",
  "active",
  "cooldown",
  "suspended",
  "disabled",
]);
const BUDGET_ENTRY_TYPES = new Set<BudgetEntryType>([
  "dry_run",
  "reserve",
  "commit",
  "release",
  "refund",
]);
const PHONE_LINE_TYPES = new Set<PhoneLineType>([
  "postpaid",
  "prepaid",
  "mvno",
  "voip",
  "landline",
  "unknown",
]);
const ANTIFRAUD_STATUSES = new Set<AntiFraudClaimStatus>([
  "vesting",
  "approved",
  "quarantined",
  "rejected",
]);
const CITY_LAUNCH_STAGES = new Set<CityLaunchStage>([
  "scout",
  "seed_waitlist",
  "soft_launch",
  "density_growth",
  "mature",
  "researching",
  "waitlist_kindling",
  "liquidity_seeding",
  "live_matching",
  "scaling",
]);
const PLATFORM_INTERACTION_OUTCOMES = new Set<PlatformInteractionOutcome>([
  "dry_run",
  "sent",
  "replied_positive",
  "declined",
  "unmatched",
  "stopped",
  "reported",
  "blocked_risk",
  "blocked_policy",
]);
const ATTRIBUTION_KINDS = new Set<AttributionEventKind>([
  "qr_scan",
  "site_visit",
  "link_click",
  "signup_started",
  "signup_verified_adult",
  "video_view",
  "first_match_accepted",
  "irl_meeting_confirmed",
  "second_meetup_retained",
  "intro_or_hire_unlocked",
  "t3_match_verified",
  "outreach_sent",
  "outreach_replied",
  "cta_triggered",
  "onboarding_completed",
  "first_proposal_received",
]);
const BD_DEAL_STAGES = new Set<BdDealStage>([
  "prospect",
  "enriched",
  "pitched",
  "negotiating",
  "contracted",
  "kit_shipped",
  "live",
  "audited",
  "closed_lost",
]);
const QR_ASSIGNEE_TYPES = new Set<QrBatchAssigneeType>(["human", "bd_deal"]);
const VIP_STATUSES = new Set<VipProspectStatus>([
  "discovered",
  "scored",
  "drafted",
  "invited",
  "replied",
  "onboarded",
  "declined",
]);
type VideoInitialStage = Extract<VideoAssetStage, "trend" | "script">;
const VIDEO_INITIAL_STAGES = new Set<VideoInitialStage>(["trend", "script"]);

export class HttpValidationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpValidationError";
    this.status = status;
    this.code = code;
  }
}

function assertNoPrototypePollution(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new HttpValidationError(400, "NESTING_LIMIT", "JSON payload nesting depth exceeded.");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPrototypePollution(item, depth + 1);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new HttpValidationError(
          400,
          "PROTOTYPE_POLLUTION_KEY",
          `Forbidden object key: ${key}`,
        );
      }
      assertNoPrototypePollution(obj[key], depth + 1);
    }
  }
}

function parseJsonStrict(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (key, val: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new HttpValidationError(
          400,
          "PROTOTYPE_POLLUTION_KEY",
          `Forbidden object key: ${key}`,
        );
      }
      return val;
    });
  } catch (err) {
    if (err instanceof HttpValidationError) throw err;
    throw new HttpValidationError(400, "INVALID_JSON", "Invalid JSON request body.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpValidationError(400, "INVALID_JSON_OBJECT", "JSON request body must be an object.");
  }
  assertNoPrototypePollution(parsed);
  return parsed as Record<string, unknown>;
}

export async function readJsonBody(
  request: Request,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const headerLen = request.headers.get("content-length");
  if (headerLen !== null) {
    const declared = Number(headerLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpValidationError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds maximum size of ${maxBytes} bytes.`,
      );
    }
  }

  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpValidationError(
            413,
            "PAYLOAD_TOO_LARGE",
            `Request body exceeds maximum size of ${maxBytes} bytes.`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    return parseJsonStrict(text);
  }

  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new HttpValidationError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Request body exceeds maximum size of ${maxBytes} bytes.`,
    );
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  return parseJsonStrict(text);
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Hextets(rawHost: string): number[] | null {
  const zoneIdx = rawHost.indexOf("%");
  const host = (zoneIdx >= 0 ? rawHost.slice(0, zoneIdx) : rawHost).toLowerCase();
  if (!host) return null;

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        if (isIP(tok) !== 4) return null;
        const octets = tok.split(".").map((p) => Number(p));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
        out.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "", true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "", false);
  const right = parseSide(doubleColonParts[1] ?? "", true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpAddress(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    return isPrivateIpv4Octets(parts[0] ?? 0, parts[1] ?? 0);
  }
  if (ipVersion === 6) {
    const h = parseIpv6Hextets(host);
    if (!h || h.length !== 8) return true;
    const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0] = h;
    // ::/96 (unspecified ::, loopback ::1, IPv4-compatible ::a.b.c.d)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) return true;
    // ::ffff:0:0:0/96 (SIIT IPv4-translated, RFC 2765)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
    // 64:ff9b::/96 (NAT64 well-known prefix, RFC 6052)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // 64:ff9b:1::/48 (NAT64 local-use prefix, RFC 8215)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true;
    // 2002::/16 (6to4 tunneling embedding IPv4)
    if (h0 === 0x2002) return true;
    // 2001::/32 (Teredo tunneling)
    if (h0 === 0x2001 && h1 === 0x0000) return true;
    // 100::/64 (RFC 6666 discard-only)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // fc00::/7 (Unique Local Addresses)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-Local)
    if ((h0 & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Site-Local, RFC 3879)
    if ((h0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((h0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export function validatePublicHttpsUrl(value: unknown, field: string): string {
  const raw = reqString(value, field, 2048);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpValidationError(400, "INVALID_URL", `${field} must be a valid https:// URL.`);
  }
  if (parsed.protocol !== "https:") {
    throw new HttpValidationError(400, "INVALID_URL_SCHEME", `${field} must use https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new HttpValidationError(400, "INVALID_URL_AUTH", `${field} must not embed credentials.`);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const bareHost = host.replace(/^\[|\]$/g, "");
  const isIpLiteral = isIP(bareHost) !== 0;
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (!isIpLiteral && !host.includes(".")) ||
    isPrivateIpAddress(host)
  ) {
    throw new HttpValidationError(
      400,
      "SSRF_PRIVATE_HOST",
      `${field} cannot target localhost or private network addresses.`,
    );
  }
  return parsed.href;
}

function asRecord(raw: unknown, label = "body"): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpValidationError(400, "INVALID_OBJECT", `${label} must be a JSON object.`);
  }
  assertNoPrototypePollution(raw);
  return raw as Record<string, unknown>;
}

function reqString(value: unknown, field: string, maxLen = 500): string {
  if (typeof value !== "string") {
    throw new HttpValidationError(400, "INVALID_STRING", `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HttpValidationError(400, "REQUIRED_FIELD", `${field} is required.`);
  }
  if (trimmed.length > maxLen) {
    throw new HttpValidationError(400, "STRING_TOO_LONG", `${field} exceeds ${maxLen} characters.`);
  }
  return trimmed;
}

function optString(value: unknown, field: string, maxLen = 500): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new HttpValidationError(400, "INVALID_STRING", `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new HttpValidationError(400, "STRING_TOO_LONG", `${field} exceeds ${maxLen} characters.`);
  }
  return trimmed || undefined;
}

function optNullableString(value: unknown, field: string, maxLen = 500): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new HttpValidationError(400, "INVALID_STRING", `${field} must be a string or null.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new HttpValidationError(400, "STRING_TOO_LONG", `${field} exceeds ${maxLen} characters.`);
  }
  return trimmed || null;
}

function reqNumber(value: unknown, field: string, min?: number, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpValidationError(400, "INVALID_NUMBER", `${field} must be a finite number.`);
  }
  if (min !== undefined && value < min) {
    throw new HttpValidationError(400, "NUMBER_OUT_OF_RANGE", `${field} must be >= ${min}.`);
  }
  if (max !== undefined && value > max) {
    throw new HttpValidationError(400, "NUMBER_OUT_OF_RANGE", `${field} must be <= ${max}.`);
  }
  return value;
}

function reqInt(value: unknown, field: string, min?: number, max?: number): number {
  const n = reqNumber(value, field, min, max);
  if (!Number.isInteger(n)) {
    throw new HttpValidationError(400, "INVALID_INTEGER", `${field} must be an integer.`);
  }
  return n;
}

function optInt(value: unknown, field: string, min?: number, max?: number): number | undefined {
  if (value === undefined) return undefined;
  return reqInt(value, field, min, max);
}

function optNullableInt(
  value: unknown,
  field: string,
  min?: number,
  max?: number,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return reqInt(value, field, min, max);
}

function optNumber(value: unknown, field: string, min?: number, max?: number): number | undefined {
  if (value === undefined) return undefined;
  return reqNumber(value, field, min, max);
}

export function optBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpValidationError(400, "INVALID_BOOLEAN", `${field} must be a boolean.`);
  }
  return value;
}

function reqBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new HttpValidationError(400, "INVALID_BOOLEAN", `${field} must be a boolean.`);
  }
  return value;
}

function reqEnum<T extends string>(value: unknown, field: string, allowed: ReadonlySet<T>): T {
  const s = reqString(value, field, 64);
  if (!allowed.has(s as T)) {
    throw new HttpValidationError(
      400,
      "INVALID_ENUM",
      `${field} must be one of: ${[...allowed].join(", ")}.`,
    );
  }
  return s as T;
}

function optEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: ReadonlySet<T>,
): T | undefined {
  if (value === undefined || value === null) return undefined;
  return reqEnum(value, field, allowed);
}

function optTier(value: unknown, field: string): ImplementationTier | undefined {
  if (value === undefined) return undefined;
  const n = reqInt(value, field, 1, 4);
  return n as ImplementationTier;
}

function reqTier(value: unknown, field: string): ImplementationTier {
  const n = reqInt(value, field, 1, 4);
  return n as ImplementationTier;
}

function optStringArray(value: unknown, field: string, maxItems = 64): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new HttpValidationError(400, "INVALID_ARRAY", `${field} must be an array of strings.`);
  }
  if (value.length > maxItems) {
    throw new HttpValidationError(400, "ARRAY_TOO_LARGE", `${field} exceeds ${maxItems} items.`);
  }
  return value.map((item, idx) => reqString(item, `${field}[${idx}]`, 256));
}

export interface ParsedCreateCampaign {
  id?: string;
  slug: string;
  name: string;
  city?: string;
  appId: AppId;
  desireLane?: string | null;
  riskZone?: RiskZone;
  riskDial?: RiskDial;
  monthlyBudgetCents?: number;
  dailyCapCents?: number;
  maxTaskCents?: number;
  billingArmed?: boolean;
  slopCashEnabled?: boolean;
  status?: Campaign["status"];
}

export function parseCreateCampaign(raw: unknown): ParsedCreateCampaign {
  const b = asRecord(raw);
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    slug: reqString(b.slug, "slug", 128),
    name: reqString(b.name, "name", 200),
    city: optString(b.city, "city", 64),
    appId: reqEnum(b.appId, "appId", APP_IDS),
    desireLane,
    riskZone: optEnum(b.riskZone, "riskZone", RISK_ZONES),
    riskDial: optEnum(b.riskDial, "riskDial", RISK_DIALS),
    monthlyBudgetCents: optInt(b.monthlyBudgetCents, "monthlyBudgetCents", 0, 100_000_000),
    dailyCapCents: optInt(b.dailyCapCents, "dailyCapCents", 0, 10_000_000),
    maxTaskCents: optInt(b.maxTaskCents, "maxTaskCents", 0, 10_000_000),
    billingArmed: optBool(b.billingArmed, "billingArmed"),
    slopCashEnabled: optBool(b.slopCashEnabled, "slopCashEnabled"),
    status: optEnum(b.status, "status", CAMPAIGN_STATUSES),
  };
}

export interface ParsedUpdateCampaign {
  name?: string;
  city?: string;
  desireLane?: string | null;
  riskZone?: RiskZone;
  riskDial?: RiskDial;
  monthlyBudgetCents?: number;
  dailyCapCents?: number;
  maxTaskCents?: number;
  perTaskCapCents?: number;
  billingArmed?: boolean;
  slopCashEnabled?: boolean;
  status?: Campaign["status"];
  notes?: string | null;
}

export function parseUpdateCampaign(raw: unknown): ParsedUpdateCampaign {
  const b = asRecord(raw);
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    name: optString(b.name, "name", 200),
    city: optString(b.city, "city", 64),
    desireLane,
    riskZone: optEnum(b.riskZone, "riskZone", RISK_ZONES),
    riskDial: optEnum(b.riskDial, "riskDial", RISK_DIALS),
    monthlyBudgetCents: optInt(b.monthlyBudgetCents, "monthlyBudgetCents", 0, 100_000_000),
    dailyCapCents: optInt(b.dailyCapCents, "dailyCapCents", 0, 10_000_000),
    maxTaskCents: optInt(b.maxTaskCents, "maxTaskCents", 0, 10_000_000),
    perTaskCapCents: optInt(b.perTaskCapCents, "perTaskCapCents", 0, 10_000_000),
    billingArmed: optBool(b.billingArmed, "billingArmed"),
    slopCashEnabled: optBool(b.slopCashEnabled, "slopCashEnabled"),
    status: optEnum(b.status, "status", CAMPAIGN_STATUSES),
    notes: optNullableString(b.notes, "notes", 4000),
  };
}

export function parseRiskDialUpdate(raw: unknown): { riskDial: RiskDial; billingArmed?: boolean } {
  const b = asRecord(raw);
  return {
    riskDial: reqEnum(b.riskDial, "riskDial", RISK_DIALS),
    billingArmed: optBool(b.billingArmed, "billingArmed"),
  };
}

export interface ParsedCreateAgent {
  id?: string;
  personaId: PersonaId;
  displayName: string;
  appId: BrandAppId;
  provider: SubscriptionProvider;
  failoverProvider?: SubscriptionProvider | null;
  authMode?: MeteredAgentAuthMode;
  sessionRef?: string;
  sessionHealthy?: boolean;
  dailyTurnCap?: number;
  turnsUsedToday?: number;
  status?: AgentStatus;
}

export function parseCreateAgent(raw: unknown): ParsedCreateAgent {
  const b = asRecord(raw);
  const failover =
    b.failoverProvider === null
      ? null
      : optEnum(b.failoverProvider, "failoverProvider", PROVIDERS);
  return {
    id: optString(b.id, "id", 128),
    personaId: reqEnum(b.personaId, "personaId", PERSONA_IDS),
    displayName: reqString(b.displayName, "displayName", 120),
    appId: reqEnum(b.appId, "appId", BRAND_APP_IDS),
    provider: reqEnum(b.provider, "provider", PROVIDERS),
    failoverProvider: failover,
    authMode: optEnum(b.authMode, "authMode", AUTH_MODES),
    sessionRef: optString(b.sessionRef, "sessionRef", 200),
    sessionHealthy: optBool(b.sessionHealthy, "sessionHealthy"),
    dailyTurnCap: optInt(b.dailyTurnCap, "dailyTurnCap", 1, 2000),
    turnsUsedToday: optInt(b.turnsUsedToday, "turnsUsedToday", 0, 2000),
    status: optEnum(b.status, "status", AGENT_STATUSES),
  };
}

export interface ParsedAgentTick {
  prompt: string;
  campaignId?: string | null;
  channel?: OutreachChannel;
  targetHumanId?: string | null;
  targetStopped?: boolean;
  lastMessageText?: string;
  untrustedContext?: string;
  lockdown?: boolean;
  allowFailover?: boolean;
  dryRun?: boolean;
}

export function parseAgentTick(raw: unknown): ParsedAgentTick {
  const b = asRecord(raw);
  return {
    prompt: optString(b.prompt, "prompt", 4000) ?? "Execute scheduled NYC growth coordination turn.",
    campaignId: optNullableString(b.campaignId, "campaignId", 128),
    channel: optEnum(b.channel, "channel", OUTREACH_CHANNELS),
    targetHumanId: optNullableString(b.targetHumanId, "targetHumanId", 128),
    targetStopped: optBool(b.targetStopped, "targetStopped"),
    lastMessageText: optString(b.lastMessageText, "lastMessageText", 4000),
    untrustedContext: optString(b.untrustedContext, "untrustedContext", 4000),
    lockdown: optBool(b.lockdown, "lockdown"),
    allowFailover: optBool(b.allowFailover, "allowFailover"),
    dryRun: optBool(b.dryRun, "dryRun"),
  };
}

export interface ParsedCreateDevice {
  id?: string;
  label: string;
  platform: DevicePlatform;
  hostMachine?: string;
  serialOrUdid: string;
  assignedPersona?: PersonaId | null;
  simCarrier?: string | null;
  batteryPct?: number;
  tempC?: number;
  warmupDay?: number;
  warmupStage?: DeviceWarmupStage;
  dailyActionsUsed?: number;
  dailyActionCap?: number;
  status?: DeviceStatus;
}

export function parseCreateDevice(raw: unknown): ParsedCreateDevice {
  const b = asRecord(raw);
  const persona =
    b.assignedPersona === null ? null : optEnum(b.assignedPersona, "assignedPersona", PERSONA_IDS);
  return {
    id: optString(b.id, "id", 128),
    label: reqString(b.label, "label", 120),
    platform: reqEnum(b.platform, "platform", DEVICE_PLATFORMS),
    hostMachine: optString(b.hostMachine, "hostMachine", 120),
    serialOrUdid: reqString(b.serialOrUdid, "serialOrUdid", 128),
    assignedPersona: persona,
    simCarrier: optNullableString(b.simCarrier, "simCarrier", 120),
    batteryPct: optInt(b.batteryPct, "batteryPct", 0, 100),
    tempC: optNumber(b.tempC, "tempC", -20, 100),
    warmupDay: optInt(b.warmupDay, "warmupDay", 0, 3650),
    warmupStage: optEnum(b.warmupStage, "warmupStage", WARMUP_STAGES),
    dailyActionsUsed: optInt(b.dailyActionsUsed, "dailyActionsUsed", 0, 1000),
    dailyActionCap: optInt(b.dailyActionCap, "dailyActionCap", 0, 1000),
    status: optEnum(b.status, "status", DEVICE_STATUSES),
  };
}

export type ParsedDeviceActionPayload =
  | { kind: "tap"; x: number; y: number }
  | { kind: "text"; text: string }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { kind: "launch_app"; packageName: string; activity?: string }
  | { kind: "screenshot"; outputPath?: string }
  | { kind: "ui_dump"; outputPath?: string }
  | { kind: "scrcpy_cmd"; args?: string[] }
  | { kind: "wda_tap"; x: number; y: number }
  | { kind: "wda_type"; text: string }
  | { kind: "wda_launch"; bundleId: string }
  | { kind: "wda_screenshot" };

export interface ParsedDeviceActionRequest {
  action: ParsedDeviceActionPayload;
  leaseHolder?: string;
  lockdown?: boolean;
  targetStopped?: boolean;
  dryRun?: boolean;
  challengeDetected?: boolean;
  batteryPct?: number;
  tempC?: number;
  warmupDay?: number;
}

export function parseDeviceAction(raw: unknown): ParsedDeviceActionRequest {
  const b = asRecord(raw);
  const a = asRecord(b.action, "action");
  const kind = reqString(a.kind, "action.kind", 64);

  let action: ParsedDeviceActionPayload;
  if (kind === "tap" || kind === "wda_tap") {
    action = {
      kind,
      x: reqNumber(a.x, "action.x", 0, 10_000),
      y: reqNumber(a.y, "action.y", 0, 10_000),
    };
  } else if (kind === "text" || kind === "wda_type") {
    action = { kind, text: reqString(a.text, "action.text", 1000) };
  } else if (kind === "swipe") {
    action = {
      kind,
      x1: reqNumber(a.x1, "action.x1", 0, 10_000),
      y1: reqNumber(a.y1, "action.y1", 0, 10_000),
      x2: reqNumber(a.x2, "action.x2", 0, 10_000),
      y2: reqNumber(a.y2, "action.y2", 0, 10_000),
      durationMs: optInt(a.durationMs, "action.durationMs", 10, 30_000),
    };
  } else if (kind === "launch_app") {
    action = {
      kind,
      packageName: reqString(a.packageName, "action.packageName", 200),
      activity: optString(a.activity, "action.activity", 200),
    };
  } else if (kind === "screenshot" || kind === "ui_dump") {
    action = { kind, outputPath: optString(a.outputPath, "action.outputPath", 256) };
  } else if (kind === "scrcpy_cmd") {
    action = { kind, args: optStringArray(a.args, "action.args", 16) };
  } else if (kind === "wda_launch") {
    action = { kind, bundleId: reqString(a.bundleId, "action.bundleId", 200) };
  } else if (kind === "wda_screenshot") {
    action = { kind };
  } else {
    throw new HttpValidationError(400, "INVALID_DEVICE_ACTION", `Unsupported device action kind: ${kind}`);
  }

  const leaseHolder = optString(b.leaseHolder, "leaseHolder", 120);
  if (leaseHolder?.startsWith("action:")) {
    throw new HttpValidationError(400, "INVALID_LEASE_HOLDER", "Reserved device action lease");
  }
  return {
    action,
    leaseHolder,
    lockdown: optBool(b.lockdown, "lockdown"),
    targetStopped: optBool(b.targetStopped, "targetStopped"),
    dryRun: optBool(b.dryRun, "dryRun"),
    challengeDetected: optBool(b.challengeDetected, "challengeDetected"),
    batteryPct: optInt(b.batteryPct, "batteryPct", 0, 100),
    tempC: optNumber(b.tempC, "tempC", -20, 100),
    warmupDay: optInt(b.warmupDay, "warmupDay", 0, 3650),
  };
}

export interface ParsedCreateHuman {
  id?: string;
  handleOrEmailHmac: string;
  displayLabel: string;
  channel: OutreachChannel;
  role: HumanRole;
  city?: string;
  contactEmail?: string | null;
  phoneE164?: string;
  lowestAge?: number | null;
  stopped?: boolean;
  banned?: boolean;
  requireAdult?: boolean;
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function optValidatedEmail(value: unknown, field: string): string | null | undefined {
  const email = optNullableString(value, field, 254);
  if (email === undefined || email === null) return email;
  if (!BASIC_EMAIL_RE.test(email)) {
    throw new HttpValidationError(400, "INVALID_EMAIL", `${field} must be a valid email address.`);
  }
  return email.toLowerCase();
}

export function parseCreateHuman(raw: unknown): ParsedCreateHuman {
  const b = asRecord(raw);
  const phone = optString(b.phoneE164, "phoneE164", 40);
  const phoneE164 = phone === undefined ? undefined : normalizePhone(phone);
  if (phone !== undefined && phoneE164 === undefined) {
    throw new HttpValidationError(400, "INVALID_PHONE", "phoneE164 must be a valid Network phone number.");
  }
  const contactEmail = optValidatedEmail(b.contactEmail, "contactEmail");
  const rawHmac = optString(b.handleOrEmailHmac, "handleOrEmailHmac", 256);
  const handleOrEmailHmac = rawHmac ?? (contactEmail ? `email:${contactEmail}` : undefined);
  if (!handleOrEmailHmac) {
    throw new HttpValidationError(
      400,
      "REQUIRED_FIELD",
      "handleOrEmailHmac or contactEmail is required.",
    );
  }
  return {
    id: optString(b.id, "id", 128),
    handleOrEmailHmac,
    displayLabel: reqString(b.displayLabel, "displayLabel", 200),
    channel: reqEnum(b.channel, "channel", OUTREACH_CHANNELS),
    role: reqEnum(b.role, "role", HUMAN_ROLES),
    city: optString(b.city, "city", 64),
    contactEmail,
    phoneE164,
    lowestAge: optNullableInt(b.lowestAge, "lowestAge", 0, 150),
    stopped: optBool(b.stopped, "stopped"),
    banned: optBool(b.banned, "banned"),
    requireAdult: optBool(b.requireAdult, "requireAdult"),
  };
}

export interface ParsedCreateTask {
  id?: string;
  campaignId: string;
  tier: ImplementationTier;
  taskKind: TaskKind;
  city?: string;
  desireLane?: string | null;
  title: string;
  briefText: string;
  vendorChannel: VendorChannel;
  assigneeHumanId?: string | null;
  assigneeAgeYears?: number | null;
  amountCents?: number;
  qrBatchCode?: string | null;
  dubShortUrl?: string | null;
  payoutRail?: PayoutRail;
  status?: TaskStatus;
}

export function parseCreateTask(raw: unknown): ParsedCreateTask {
  const b = asRecord(raw);
  const dubUrl =
    b.dubShortUrl === undefined || b.dubShortUrl === null
      ? b.dubShortUrl
      : validatePublicHttpsUrl(b.dubShortUrl, "dubShortUrl");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    tier: reqTier(b.tier, "tier"),
    taskKind: reqEnum(b.taskKind, "taskKind", TASK_KINDS),
    city: optString(b.city, "city", 64),
    desireLane,
    title: reqString(b.title, "title", 200),
    briefText: reqString(b.briefText, "briefText", 8000),
    vendorChannel: reqEnum(b.vendorChannel, "vendorChannel", VENDOR_CHANNELS),
    assigneeHumanId: optNullableString(b.assigneeHumanId, "assigneeHumanId", 128),
    assigneeAgeYears: optNullableInt(b.assigneeAgeYears, "assigneeAgeYears", 0, 120),
    amountCents: optInt(b.amountCents, "amountCents", 0, 10_000_000),
    qrBatchCode: optNullableString(b.qrBatchCode, "qrBatchCode", 128),
    dubShortUrl: dubUrl,
    payoutRail: optEnum(b.payoutRail, "payoutRail", PAYOUT_RAILS),
    status: optEnum(b.status, "status", TASK_STATUSES),
  };
}

function optTripleFtc(value: unknown, field: string): TripleFtcCheckInput | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = asRecord(value, field);
  return {
    nativeCommercialToggle: reqBool(obj.nativeCommercialToggle, `${field}.nativeCommercialToggle`),
    visualOverlayAdTag: reqBool(obj.visualOverlayAdTag, `${field}.visualOverlayAdTag`),
    spokenDisclosure: reqBool(obj.spokenDisclosure, `${field}.spokenDisclosure`),
    captionOrTranscript: optNullableString(obj.captionOrTranscript, `${field}.captionOrTranscript`, 8000),
  };
}

export interface ParsedSubmitProof {
  expectedHumanId?: string | null;
  taskId: string;
  proofKind: ProofKind;
  evidenceUrl?: string | null;
  checkinMediaHashes?: string[];
  qrScansCount?: number;
  verifiedSignupsCount?: number;
  ftcDisclosed: boolean;
  tripleFtc?: TripleFtcCheckInput;
  geoTimeValid: boolean;
  likenessReleaseOk?: boolean;
  shiftDone?: boolean;
  workerAge?: number | null;
  verifierNotes?: string | null;
  authorizePayout?: boolean;
  payoutAdapterId?: string;
  payoutIdempotencyKey?: string;
}

export function parseSubmitProof(raw: unknown): ParsedSubmitProof {
  const b = asRecord(raw);
  const evidenceUrl =
    b.evidenceUrl === undefined || b.evidenceUrl === null || b.evidenceUrl === ""
      ? null
      : validatePublicHttpsUrl(b.evidenceUrl, "evidenceUrl");
  return {
    taskId: reqString(b.taskId, "taskId", 128),
    expectedHumanId: optNullableString(b.expectedHumanId, "expectedHumanId", 128),
    proofKind: reqEnum(b.proofKind, "proofKind", PROOF_KINDS),
    evidenceUrl,
    checkinMediaHashes: optStringArray(b.checkinMediaHashes, "checkinMediaHashes", 32),
    qrScansCount: optInt(b.qrScansCount, "qrScansCount", 0, 1_000_000),
    verifiedSignupsCount: optInt(b.verifiedSignupsCount, "verifiedSignupsCount", 0, 1_000_000),
    ftcDisclosed: b.ftcDisclosed === undefined ? false : reqBool(b.ftcDisclosed, "ftcDisclosed"),
    tripleFtc: optTripleFtc(b.tripleFtc, "tripleFtc"),
    geoTimeValid: b.geoTimeValid === undefined ? false : reqBool(b.geoTimeValid, "geoTimeValid"),
    likenessReleaseOk: optBool(b.likenessReleaseOk, "likenessReleaseOk"),
    shiftDone: optBool(b.shiftDone, "shiftDone"),
    workerAge: optNullableInt(b.workerAge, "workerAge", 0, 120),
    verifierNotes: optNullableString(b.verifierNotes, "verifierNotes", 2000),
    authorizePayout: optBool(b.authorizePayout, "authorizePayout"),
    payoutAdapterId: optString(b.payoutAdapterId, "payoutAdapterId", 64),
    payoutIdempotencyKey: optString(b.payoutIdempotencyKey, "payoutIdempotencyKey", 200),
  };
}

export function parseProofReview(raw: unknown): {
  verdict: "verified" | "rejected";
  verifierNotes?: string | null;
} {
  const b = asRecord(raw);
  return {
    verdict: reqEnum(b.verdict, "verdict", PROOF_REVIEW_VERDICTS),
    verifierNotes: optNullableString(b.verifierNotes, "verifierNotes", 2000),
  };
}

export interface ParsedCreateOutreach {
  campaignId: string;
  agentId: string;
  humanId: string;
  channel: OutreachChannel;
  direction?: OutreachDirection;
  tier?: ImplementationTier;
  subject?: string | null;
  bodyText: string;
  dailyOutreachCap?: number;
  delivery?: "standard" | "gmail_review" | "gmail_local";
  expectedEmail?: boolean;
  expectedRecipient?: string;
}

export function parseCreateOutreach(raw: unknown): ParsedCreateOutreach {
  const b = asRecord(raw);
  const channel = reqEnum(b.channel, "channel", OUTREACH_CHANNELS);
  const direction = optEnum(b.direction, "direction", OUTREACH_DIRECTIONS);
  if (channel === "craigslist" && direction !== "inbound") {
    throw new HttpValidationError(
      403,
      "CRAIGSLIST_OUTBOUND_FORBIDDEN",
      "Craigslist is strictly zero-outbound; only inbound applicant intake is allowed.",
    );
  }
  return {
    campaignId: reqString(b.campaignId, "campaignId", 128),
    agentId: reqString(b.agentId, "agentId", 128),
    humanId: reqString(b.humanId, "humanId", 128),
    channel,
    direction,
    tier: optTier(b.tier, "tier"),
    subject: optNullableString(b.subject, "subject", 240),
    bodyText: reqString(b.bodyText, "bodyText", 12_000),
    dailyOutreachCap: optInt(b.dailyOutreachCap, "dailyOutreachCap", 1, 5000),
    delivery: optEnum(b.delivery, "delivery", OUTREACH_DELIVERY),
    expectedEmail: optBool(b.expectedEmail, "expectedEmail"),
    expectedRecipient: optValidatedEmail(b.expectedRecipient, "expectedRecipient") ?? undefined,
  };
}

export interface ParsedCreateAttribution {
  campaignId: string;
  taskId?: string | null;
  armId?: string | null;
  desireLane?: string | null;
  qrBatchCode?: string | null;
  eventKind: AttributionEventKind;
  city?: string;
  appId: BrandAppId;
  count?: number;
  metadata?: Record<string, unknown>;
}

export function parseCreateAttribution(raw: unknown): ParsedCreateAttribution {
  const b = asRecord(raw);
  const meta = b.metadata === undefined ? undefined : asRecord(b.metadata, "metadata");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    campaignId: reqString(b.campaignId, "campaignId", 128),
    taskId: optNullableString(b.taskId, "taskId", 128),
    armId: optNullableString(b.armId, "armId", 128),
    desireLane,
    qrBatchCode: optNullableString(b.qrBatchCode, "qrBatchCode", 128),
    eventKind: reqEnum(b.eventKind, "eventKind", ATTRIBUTION_KINDS),
    city: optString(b.city, "city", 64),
    appId: reqEnum(b.appId, "appId", BRAND_APP_IDS),
    count: optInt(b.count, "count", 1, 1_000_000),
    metadata: meta,
  };
}

export interface ParsedCreateBdDeal {
  id?: string;
  campaignId: string;
  city?: string;
  desireLane?: string | null;
  venueName: string;
  vertical: AppId;
  contactEmail?: string | null;
  businessPhone?: string | null;
  stage?: BdDealStage;
  offeredCents?: number;
  phoneCallbackVerified?: boolean;
  contractHash?: string | null;
  qrBatchId?: string | null;
  notes?: string | null;
}

export function parseCreateBdDeal(raw: unknown): ParsedCreateBdDeal {
  const b = asRecord(raw);
  if ((b.stage !== undefined && b.stage !== "prospect") || b.phoneCallbackVerified || b.contractHash ||
      b.contractText || b.contractAcceptedAt || b.qrBatchId) {
    throw new HttpValidationError(400, "BD_VERIFICATION_REQUIRED", "Create a prospect before verifying the deal.");
  }
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    city: optString(b.city, "city", 64),
    desireLane,
    venueName: reqString(b.venueName, "venueName", 200),
    vertical: reqEnum(b.vertical, "vertical", APP_IDS),
    contactEmail: optValidatedEmail(b.contactEmail, "contactEmail"),
    businessPhone: optNullableString(b.businessPhone, "businessPhone", 40),
    stage: optEnum(b.stage, "stage", BD_DEAL_STAGES),
    offeredCents: optInt(b.offeredCents, "offeredCents", 0, 10_000_000),
    phoneCallbackVerified: optBool(b.phoneCallbackVerified, "phoneCallbackVerified"),
    contractHash: optNullableString(b.contractHash, "contractHash", 128),
    qrBatchId: optNullableString(b.qrBatchId, "qrBatchId", 128),
    notes: optNullableString(b.notes, "notes", 4000),
  };
}

export interface ParsedBdSend {
  recipientEmail?: string;
  subject?: string;
  body?: string;
  mode?: "draft" | "send";
  forceDryRun?: boolean;
  agentId?: string;
}

export function parseBdSend(raw: unknown): ParsedBdSend {
  const b = asRecord(raw);
  const sendModes = new Set(["draft", "send"] as const);
  return {
    recipientEmail: optValidatedEmail(b.recipientEmail ?? b.to, "recipientEmail") ?? undefined,
    subject: optString(b.subject, "subject", 240),
    body: optString(b.body ?? b.text, "body", 8000),
    mode: optEnum(b.mode, "mode", sendModes),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
    agentId: optString(b.agentId, "agentId", 128),
  };
}

export interface ParsedCreateQrBatch {
  id?: string;
  campaignId: string;
  city?: string;
  batchCode: string;
  destinationUrl: string;
  dubLinkId?: string | null;
  printQty?: number;
  assignedToType?: QrBatchAssigneeType | null;
  assignedToId?: string | null;
}

export function parseCreateQrBatch(raw: unknown): ParsedCreateQrBatch {
  const b = asRecord(raw);
  const assignedToType =
    b.assignedToType === null
      ? null
      : optEnum(b.assignedToType, "assignedToType", QR_ASSIGNEE_TYPES);
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    city: optString(b.city, "city", 64),
    batchCode: reqString(b.batchCode, "batchCode", 128),
    destinationUrl: validatePublicHttpsUrl(b.destinationUrl, "destinationUrl"),
    dubLinkId: optNullableString(b.dubLinkId, "dubLinkId", 128),
    printQty: optInt(b.printQty, "printQty", 1, 1_000_000),
    assignedToType,
    assignedToId: optNullableString(b.assignedToId, "assignedToId", 128),
  };
}

export interface ParsedCreateVipProspect {
  id?: string;
  campaignId: string;
  city?: string;
  desireLane?: string | null;
  name: string;
  archetype?: string;
  organization?: string | null;
  publicSource: string;
  sourceUrl?: string | null;
  prestigeScore?: number;
  contactEmail?: string | null;
  inviteDraft?: string | null;
  status?: VipProspectStatus;
}

export function parseCreateVipProspect(raw: unknown): ParsedCreateVipProspect {
  const b = asRecord(raw);
  const sourceUrl =
    b.sourceUrl === undefined || b.sourceUrl === null || b.sourceUrl === ""
      ? null
      : validatePublicHttpsUrl(b.sourceUrl, "sourceUrl");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    city: optString(b.city, "city", 64),
    desireLane,
    name: reqString(b.name, "name", 200),
    archetype: optString(b.archetype, "archetype", 120),
    organization: optNullableString(b.organization, "organization", 200),
    publicSource: reqString(b.publicSource, "publicSource", 120),
    sourceUrl,
    prestigeScore: optInt(b.prestigeScore, "prestigeScore", 0, 100),
    contactEmail: optValidatedEmail(b.contactEmail, "contactEmail"),
    inviteDraft: optNullableString(b.inviteDraft, "inviteDraft", 2000),
    status: optEnum(b.status, "status", VIP_STATUSES),
  };
}

export interface ParsedCreateVideoAsset {
  id?: string;
  campaignId: string;
  agentId?: string | null;
  desireLane?: string | null;
  title: string;
  hook: string;
  script: string;
  stage?: VideoInitialStage;
  videoUrl?: string | null;
  platform?: string | null;
  views?: number;
  retention3sPct?: number;
  signups?: number;
  ftcDisclosed?: boolean;
}

export function parseCreateVideoAsset(raw: unknown): ParsedCreateVideoAsset {
  const b = asRecord(raw);
  const videoUrl =
    b.videoUrl === undefined || b.videoUrl === null || b.videoUrl === ""
      ? null
      : validatePublicHttpsUrl(b.videoUrl, "videoUrl");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    agentId: optNullableString(b.agentId, "agentId", 128),
    desireLane,
    title: reqString(b.title, "title", 200),
    hook: reqString(b.hook, "hook", 500),
    script: reqString(b.script, "script", 12_000),
    stage: optEnum(b.stage, "stage", VIDEO_INITIAL_STAGES),
    videoUrl,
    platform: optNullableString(b.platform, "platform", 64),
    views: optInt(b.views, "views", 0, 1_000_000_000),
    retention3sPct: optNumber(b.retention3sPct, "retention3sPct", 0, 100),
    signups: optInt(b.signups, "signups", 0, 10_000_000),
    ftcDisclosed: optBool(b.ftcDisclosed, "ftcDisclosed"),
  };
}

export interface ParsedPaginationQuery {
  limit: number;
  offset: number;
  campaignId?: string;
  city?: string;
  status?: string;
}

export function parsePaginationQuery(searchParams: URLSearchParams): ParsedPaginationQuery {
  const rawLimit = searchParams.get("limit");
  const rawOffset = searchParams.get("offset");

  let limit = 50;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    if (!/^\d+$/.test(rawLimit.trim())) {
      throw new HttpValidationError(400, "INVALID_PAGINATION", "limit must be a positive integer.");
    }
    limit = Number(rawLimit.trim());
    if (limit < 1 || limit > 200) {
      throw new HttpValidationError(400, "INVALID_PAGINATION", "limit must be between 1 and 200.");
    }
  }

  let offset = 0;
  if (rawOffset !== null && rawOffset.trim() !== "") {
    if (!/^\d+$/.test(rawOffset.trim())) {
      throw new HttpValidationError(400, "INVALID_PAGINATION", "offset must be a non-negative integer.");
    }
    offset = Number(rawOffset.trim());
    if (offset > 100_000) {
      throw new HttpValidationError(400, "INVALID_PAGINATION", "offset must be <= 100000.");
    }
  }

  const campaignId = searchParams.get("campaignId")?.trim() || undefined;
  const city = searchParams.get("city")?.trim() || undefined;
  const status = searchParams.get("status")?.trim() || undefined;

  return { limit, offset, campaignId, city, status };
}

const CITY_SLUG_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const DESIRE_LANE_RE = /^[a-z][a-z0-9_]{1,63}$/;
const CONTACT_HASH_RE = /^[a-f0-9]{16,128}$/i;
const E164_OR_PHONE_RE = /^\+?[1-9]\d{6,14}$/;

const DISCOVERY_SOURCES = new Set<string>([
  "nyc_open_data",
  "nys_sla",
  "nys_sla_pending",
  "city_open_data",
  "hn",
  "github",
  "arxiv",
  "reddit",
  "youtube_rss",
  "luma",
  "eventbrite",
  "partiful",
  "meetup",
  "apollo_search",
  "sec_form_d",
  "openalex",
  "irs_990",
  "clinical_trials",
]);

export function parseCityParam(
  raw: unknown,
  field = "city",
  opts: { readonly allowAll?: boolean } = {},
): string {
  const value = reqString(raw, field, 32).toLowerCase();
  if (opts.allowAll && value === "all") return "all";
  if (!CITY_SLUG_RE.test(value)) {
    throw new HttpValidationError(
      400,
      "INVALID_CITY",
      `${field} must be a lowercase city code (2-32 chars, letters/digits/-/_).`,
    );
  }
  return value;
}

export function parseDesireLane(raw: unknown, field = "desireLane"): string {
  const value = reqString(raw, field, 64).toLowerCase();
  if (!DESIRE_LANE_RE.test(value)) {
    throw new HttpValidationError(
      400,
      "INVALID_DESIRE_LANE",
      `${field} must be a lowercase snake_case desire lane identifier.`,
    );
  }
  return value;
}

export interface ParsedSeedCity {
  city?: string;
  monthlyBudgetCents?: number;
  dailyCapCents?: number;
  maxTaskCents?: number;
  riskDial?: RiskDial;
  billingArmed?: boolean;
}

export function parseSeedCity(raw: unknown): ParsedSeedCity {
  const b = asRecord(raw);
  const city = b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined;
  return {
    city,
    monthlyBudgetCents: optInt(b.monthlyBudgetCents, "monthlyBudgetCents", 100, 100_000_000),
    dailyCapCents: optInt(b.dailyCapCents, "dailyCapCents", 100, 10_000_000),
    maxTaskCents: optInt(b.maxTaskCents, "maxTaskCents", 100, 10_000_000),
    riskDial: optEnum(b.riskDial, "riskDial", RISK_DIALS),
    billingArmed: optBool(b.billingArmed, "billingArmed"),
  };
}

export interface ParsedDiscoveryRequest {
  city?: string;
  desireLane?: string;
  limitPerSource?: number;
  redditSubreddits?: string[];
  youtubeChannelIds?: string[];
  includeSources?: string[];
  includeVipBd?: boolean;
  autoPersist?: boolean;
  campaignId?: string;
  categories?: string[];
}

export function parseDiscoveryRequest(raw: unknown): ParsedDiscoveryRequest {
  const b = asRecord(raw);
  const city = b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined;
  const desireLane =
    b.desireLane !== undefined && b.desireLane !== null
      ? parseDesireLane(b.desireLane, "desireLane")
      : undefined;
  const rawSources = optStringArray(b.includeSources, "includeSources", 20);
  if (rawSources) {
    for (const src of rawSources) {
      if (!DISCOVERY_SOURCES.has(src)) {
        throw new HttpValidationError(
          400,
          "INVALID_DISCOVERY_SOURCE",
          `Unknown discovery source: ${src}`,
        );
      }
    }
  }
  const includeVipBd =
    b.includeVipBd !== undefined
      ? reqBool(b.includeVipBd, "includeVipBd")
      : optBool(b.includeVipBdSources, "includeVipBdSources");
  return {
    city,
    desireLane,
    limitPerSource: optInt(b.limitPerSource, "limitPerSource", 1, 50),
    redditSubreddits: optStringArray(b.redditSubreddits, "redditSubreddits", 10),
    youtubeChannelIds: optStringArray(b.youtubeChannelIds, "youtubeChannelIds", 10),
    includeSources: rawSources,
    includeVipBd,
    autoPersist: optBool(b.autoPersist, "autoPersist"),
    campaignId: optString(b.campaignId, "campaignId", 128),
    categories: optStringArray(b.categories, "categories", 20)?.map((c) => c.toLowerCase()),
  };
}

export interface ParsedSimRequest {
  seeds?: number[];
  days?: number;
  cities?: string[];
  quick?: boolean;
  monthlyBudgetCents?: number;
}

export function parseSimRequest(raw: unknown): ParsedSimRequest {
  const b = asRecord(raw);
  let seeds: number[] | undefined;
  if (b.seeds !== undefined) {
    if (!Array.isArray(b.seeds) || b.seeds.length === 0 || b.seeds.length > 16) {
      throw new HttpValidationError(
        400,
        "INVALID_SEEDS",
        "seeds must be a non-empty array of up to 16 positive integers.",
      );
    }
    seeds = b.seeds.map((item, idx) => reqInt(item, `seeds[${idx}]`, 1, 1_000_000));
  }
  let cities: string[] | undefined;
  if (b.cities !== undefined) {
    if (!Array.isArray(b.cities) || b.cities.length === 0 || b.cities.length > 10) {
      throw new HttpValidationError(
        400,
        "INVALID_CITIES",
        "cities must be a non-empty array of up to 10 city codes.",
      );
    }
    cities = b.cities.map((item, idx) => parseCityParam(item, `cities[${idx}]`));
  }
  return {
    seeds,
    days: optInt(b.days, "days", 1, 90),
    cities,
    quick: optBool(b.quick, "quick"),
    monthlyBudgetCents: optInt(b.monthlyBudgetCents, "monthlyBudgetCents", 10_000, 100_000_000),
  };
}

export interface ParsedContactSuppression {
  contactHash?: string;
  phone?: string;
  email?: string;
  reason: string;
  sourceChannel: string;
  isMinor: boolean;
}

export function parseContactSuppression(raw: unknown): ParsedContactSuppression {
  const b = asRecord(raw);
  const contactHash = optString(b.contactHash, "contactHash", 128);
  if (contactHash && !CONTACT_HASH_RE.test(contactHash)) {
    throw new HttpValidationError(
      400,
      "INVALID_CONTACT_HASH",
      "contactHash must be a hex digest (16-128 hex chars).",
    );
  }
  const phone = optString(b.phone, "phone", 32);
  if (phone && !E164_OR_PHONE_RE.test(phone.replace(/[\s()-]/g, ""))) {
    throw new HttpValidationError(400, "INVALID_PHONE", "phone must be a valid E.164 phone number.");
  }
  const email =
    (optValidatedEmail(b.email, "email") ?? optValidatedEmail(b.contactEmail, "contactEmail")) ??
    undefined;
  if (!contactHash && !phone && !email) {
    throw new HttpValidationError(
      400,
      "REQUIRED_FIELD",
      "At least one of contactHash, phone, email, or contactEmail is required.",
    );
  }
  return {
    contactHash,
    phone,
    email,
    reason: reqString(b.reason, "reason", 200),
    sourceChannel: optString(b.sourceChannel, "sourceChannel", 64) ?? "operator_api",
    isMinor: optBool(b.isMinor, "isMinor") ?? false,
  };
}

export interface ParsedBdUpdate {
  desireLane?: string | null;
  venueName?: string;
  vertical?: AppId;
  contactEmail?: string | null;
  businessPhone?: string | null;
  offeredCents?: number;
  phoneCallbackVerified?: boolean;
  qrBatchId?: string | null;
  notes?: string | null;
}

export function parseBdUpdate(raw: unknown): ParsedBdUpdate {
  const b = asRecord(raw);
  if (b.stage !== undefined) {
    throw new HttpValidationError(
      400,
      "USE_BD_STAGE_ENDPOINT",
      "Stage transitions must use POST /api/bd/:id/stage so bdDealWithinBounds policy checks run.",
    );
  }
  if (b.contractHash !== undefined) {
    throw new HttpValidationError(
      400,
      "USE_BD_CONTRACT_ENDPOINT",
      "Contract hashes must be issued via POST /api/bd/:id/contract.",
    );
  }
  if (b.contractSentAt !== undefined) {
    throw new HttpValidationError(
      400,
      "USE_BD_CONTRACT_ENDPOINT",
      "Contract timestamps must be managed via POST /api/bd/:id/contract.",
    );
  }
  if (b.phoneCallbackVerified !== undefined) {
    throw new HttpValidationError(
      400,
      "USE_BD_CALLBACK_ENDPOINT",
      "Phone callback verification must use POST /api/bd/:id/callback.",
    );
  }
  const businessPhone = optNullableString(b.businessPhone, "businessPhone", 40);
  if (
    typeof businessPhone === "string" &&
    !E164_OR_PHONE_RE.test(businessPhone.replace(/[\s()-]/g, ""))
  ) {
    throw new HttpValidationError(
      400,
      "INVALID_PHONE",
      "businessPhone must be a valid E.164 or numeric phone number.",
    );
  }
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    desireLane,
    venueName: optString(b.venueName, "venueName", 200),
    vertical: optEnum(b.vertical, "vertical", APP_IDS),
    contactEmail: optValidatedEmail(b.contactEmail, "contactEmail"),
    businessPhone,
    offeredCents: optInt(b.offeredCents, "offeredCents", 0, 10_000_000),
    qrBatchId: optNullableString(b.qrBatchId, "qrBatchId", 128),
    notes: optNullableString(b.notes, "notes", 4000),
  };
}

export function parseCanonicalPlatform(
  raw: unknown,
  field = "platform",
): CanonicalOutreachPlatform {
  return reqEnum(raw, field, CANONICAL_PLATFORM_SET);
}

export interface ParsedApolloSearch {
  city: string;
  campaignId?: string;
  archetypeSlugs?: string[];
  titles?: string[];
  keywords?: string[];
  perPage?: number;
  page?: number;
  forceDryRun?: boolean;
}

export function parseApolloSearch(raw: unknown): ParsedApolloSearch {
  const b = asRecord(raw);
  return {
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    campaignId: optString(b.campaignId, "campaignId", 128),
    archetypeSlugs: optStringArray(b.archetypeSlugs, "archetypeSlugs", 10),
    titles: optStringArray(b.titles, "titles", 20),
    keywords: optStringArray(b.keywords, "keywords", 20),
    perPage: optInt(b.perPage, "perPage", 1, 25),
    page: optInt(b.page, "page", 1, 20),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedApolloEnrich {
  campaignId?: string;
  city?: string;
  apolloPersonId?: string;
  firstName?: string;
  lastName?: string;
  organizationName?: string;
  domain?: string;
  linkedinUrl?: string;
  email?: string;
  title?: string;
  headline?: string;
  statedAge?: number | null;
  enrichOrg?: boolean;
  prestigeScore?: number;
  forceDryRun?: boolean;
}

export function parseApolloEnrich(raw: unknown): ParsedApolloEnrich {
  const b = asRecord(raw);
  const linkedinUrl =
    b.linkedinUrl === undefined || b.linkedinUrl === null || b.linkedinUrl === ""
      ? undefined
      : validatePublicHttpsUrl(b.linkedinUrl, "linkedinUrl");
  const email = optValidatedEmail(b.email, "email") ?? undefined;
  const apolloPersonId = optString(b.apolloPersonId, "apolloPersonId", 128);
  const firstName = optString(b.firstName, "firstName", 100);
  const lastName = optString(b.lastName, "lastName", 100);
  const organizationName = optString(b.organizationName, "organizationName", 160);
  const domain = optString(b.domain, "domain", 160);
  if (!apolloPersonId && !linkedinUrl && !email && !(firstName && (lastName || organizationName || domain))) {
    throw new HttpValidationError(
      400,
      "REQUIRED_FIELD",
      "Apollo enrichment requires apolloPersonId, linkedinUrl, email, or firstName + lastName/organizationName/domain.",
    );
  }
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
    apolloPersonId,
    firstName,
    lastName,
    organizationName,
    domain,
    linkedinUrl,
    email,
    title: optString(b.title, "title", 160),
    headline: optString(b.headline, "headline", 280),
    statedAge: optNullableInt(b.statedAge, "statedAge", 0, 120),
    enrichOrg: optBool(b.enrichOrg, "enrichOrg"),
    prestigeScore: optInt(b.prestigeScore, "prestigeScore", 0, 100),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedPlaybookDraft {
  city: string;
  recipientName: string;
  specificContext: string;
  senderName?: string;
  peerSummary?: string;
  neighborhood?: string;
  dayLabel?: string;
  timeLabel?: string;
  activity?: string;
  mode?: "public_reply" | "opt_in_dm" | "connection_note" | "matchmaker_opener" | "host_note" | "event_listing";
  isBff?: boolean;
  isReplyFollowup?: boolean;
  includeUrl?: boolean;
}

export function parsePlaybookDraft(raw: unknown): ParsedPlaybookDraft {
  const b = asRecord(raw);
  const modes = new Set([
    "public_reply",
    "opt_in_dm",
    "connection_note",
    "matchmaker_opener",
    "host_note",
    "event_listing",
  ] as const);
  return {
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    recipientName: reqString(b.recipientName, "recipientName", 100),
    specificContext: reqString(b.specificContext, "specificContext", 400),
    senderName: optString(b.senderName, "senderName", 100),
    peerSummary: optString(b.peerSummary, "peerSummary", 280),
    neighborhood: optString(b.neighborhood, "neighborhood", 100),
    dayLabel: optString(b.dayLabel, "dayLabel", 64),
    timeLabel: optString(b.timeLabel, "timeLabel", 64),
    activity: optString(b.activity, "activity", 100),
    mode: optEnum(b.mode, "mode", modes),
    isBff: optBool(b.isBff, "isBff"),
    isReplyFollowup: optBool(b.isReplyFollowup, "isReplyFollowup"),
    includeUrl: optBool(b.includeUrl, "includeUrl"),
  };
}

export interface ParsedPlaybookLint {
  platform: CanonicalOutreachPlatform;
  text: string;
  subject?: string;
  isBff?: boolean;
  hasRecipientSpecificReference?: boolean;
  isFirstTouch?: boolean;
  explicitUrlRequested?: boolean;
}

export function parsePlaybookLint(raw: unknown): ParsedPlaybookLint {
  const b = asRecord(raw);
  return {
    platform: parseCanonicalPlatform(b.platform, "platform"),
    text: reqString(b.text, "text", 4000),
    subject: optString(b.subject, "subject", 240),
    isBff: optBool(b.isBff, "isBff"),
    hasRecipientSpecificReference: optBool(b.hasRecipientSpecificReference, "hasRecipientSpecificReference"),
    isFirstTouch: optBool(b.isFirstTouch, "isFirstTouch"),
    explicitUrlRequested: optBool(b.explicitUrlRequested, "explicitUrlRequested"),
  };
}

export interface ParsedIntakeScore {
  id?: string;
  campaignId?: string;
  city: string;
  targetAppId: BrandAppId;
  desireLane?: string;
  sourcePlatform: string;
  contactIdentifier: string;
  identifierKind?: "email" | "phone" | "handle";
  statedAge: number | null;
  replyOrBioText: string;
  verifiedWorkEmail?: boolean;
  tier1PublicProof?: boolean;
  attendedIrlEvent?: boolean;
  confirmedTimeWithin24h?: boolean;
  priorNoShow?: boolean;
  priorDropCount?: number;
  memberOrAnchorVouched?: boolean;
  isColdSellerOrRecruiter?: boolean;
  valueDelivered?: boolean;
  explicitPositiveSignal?: boolean;
  persist?: boolean;
}

export function parseIntakeScore(raw: unknown): ParsedIntakeScore {
  const b = asRecord(raw);
  const idKinds = new Set(["email", "phone", "handle"] as const);
  const statedAge =
    b.statedAge === undefined || b.statedAge === null
      ? null
      : reqInt(b.statedAge, "statedAge", 0, 120);
  return {
    id: optString(b.id, "id", 128),
    campaignId: optString(b.campaignId, "campaignId", 128),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    targetAppId: reqEnum(b.targetAppId, "targetAppId", BRAND_APP_IDS),
    desireLane:
      b.desireLane !== undefined && b.desireLane !== null
        ? parseDesireLane(b.desireLane, "desireLane")
        : undefined,
    sourcePlatform: reqString(b.sourcePlatform, "sourcePlatform", 64).toLowerCase(),
    contactIdentifier: reqString(b.contactIdentifier, "contactIdentifier", 254),
    identifierKind: optEnum(b.identifierKind, "identifierKind", idKinds),
    statedAge,
    replyOrBioText: reqString(b.replyOrBioText, "replyOrBioText", 4000),
    verifiedWorkEmail: optBool(b.verifiedWorkEmail, "verifiedWorkEmail"),
    tier1PublicProof: optBool(b.tier1PublicProof, "tier1PublicProof"),
    attendedIrlEvent: optBool(b.attendedIrlEvent, "attendedIrlEvent"),
    confirmedTimeWithin24h: optBool(b.confirmedTimeWithin24h, "confirmedTimeWithin24h"),
    priorNoShow: optBool(b.priorNoShow, "priorNoShow"),
    priorDropCount: optInt(b.priorDropCount, "priorDropCount", 0, 20),
    memberOrAnchorVouched: optBool(b.memberOrAnchorVouched, "memberOrAnchorVouched"),
    isColdSellerOrRecruiter: optBool(b.isColdSellerOrRecruiter, "isColdSellerOrRecruiter"),
    valueDelivered: optBool(b.valueDelivered, "valueDelivered"),
    explicitPositiveSignal: optBool(b.explicitPositiveSignal, "explicitPositiveSignal"),
    persist: optBool(b.persist, "persist"),
  };
}

export interface ParsedVipPipelineRun {
  campaignId: string;
  city?: string;
  archetypeSlugs?: string[];
  titles?: string[];
  keywords?: string[];
  maxEnrich?: number;
  minPrestigeScore?: number;
  offerMode?: "bilateral_intro" | "curated_table";
  bilateralPeerSummary?: string;
  sharedExactProblem?: string;
  forceDryRun?: boolean;
}

export function parseVipPipelineRun(raw: unknown): ParsedVipPipelineRun {
  const b = asRecord(raw);
  const offerModes = new Set(["bilateral_intro", "curated_table"] as const);
  return {
    campaignId: reqString(b.campaignId, "campaignId", 128),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
    archetypeSlugs: optStringArray(b.archetypeSlugs, "archetypeSlugs", 10),
    titles: optStringArray(b.titles, "titles", 20),
    keywords: optStringArray(b.keywords, "keywords", 20),
    maxEnrich: optInt(b.maxEnrich, "maxEnrich", 0, 25),
    minPrestigeScore: optInt(b.minPrestigeScore, "minPrestigeScore", 0, 100),
    offerMode: optEnum(b.offerMode, "offerMode", offerModes),
    bilateralPeerSummary: optString(b.bilateralPeerSummary, "bilateralPeerSummary", 280),
    sharedExactProblem: optString(b.sharedExactProblem, "sharedExactProblem", 280),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedVipSend {
  subject?: string;
  body?: string;
  recipientEmail?: string;
  mode?: "draft" | "send";
  transport?: "gmail_local" | "smtp";
  useGmailLocal?: boolean;
  isFollowup?: boolean;
  forceDryRun?: boolean;
}

export function parseVipSend(raw: unknown): ParsedVipSend {
  const b = asRecord(raw);
  const sendModes = new Set(["draft", "send"] as const);
  const transports = new Set(["gmail_local", "smtp"] as const);
  const body = optString(b.body, "body", 4000) ?? optString(b.bodyText, "bodyText", 4000);
  return {
    subject: optString(b.subject, "subject", 240),
    body,
    recipientEmail: optValidatedEmail(b.recipientEmail, "recipientEmail") ?? undefined,
    mode: optEnum(b.mode, "mode", sendModes),
    transport: optEnum(b.transport, "transport", transports),
    useGmailLocal: optBool(b.useGmailLocal, "useGmailLocal"),
    isFollowup: optBool(b.isFollowup, "isFollowup"),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedIntakePromote {
  recipientName?: string;
  senderName?: string;
  valueDelivered?: boolean;
  explicitPositiveSignal?: boolean;
  channel?: CanonicalOutreachPlatform | "email" | "discord" | "gmail_local";
}

export function parseIntakePromote(raw: unknown): ParsedIntakePromote {
  const b = asRecord(raw);
  const channels = new Set<CanonicalOutreachPlatform | "email" | "discord" | "gmail_local">([
    ...CANONICAL_OUTREACH_PLATFORMS,
    "email",
    "discord",
    "gmail_local",
  ]);
  return {
    recipientName: optString(b.recipientName, "recipientName", 100),
    senderName: optString(b.senderName, "senderName", 100),
    valueDelivered: optBool(b.valueDelivered, "valueDelivered"),
    explicitPositiveSignal: optBool(b.explicitPositiveSignal, "explicitPositiveSignal"),
    channel: optEnum(b.channel, "channel", channels),
  };
}

export interface ParsedUpdateTask {
  title?: string;
  briefText?: string;
  assigneeHumanId?: string | null;
  assigneeAgeYears?: number | null;
  amountCents?: number;
  qrBatchCode?: string | null;
  dubShortUrl?: string | null;
  payoutRail?: PayoutRail;
  status?: TaskStatus;
}

export function parseUpdateTask(raw: unknown): ParsedUpdateTask {
  const b = asRecord(raw);
  const dubShortUrl =
    b.dubShortUrl === undefined || b.dubShortUrl === null
      ? b.dubShortUrl
      : validatePublicHttpsUrl(b.dubShortUrl, "dubShortUrl");
  return {
    title: optString(b.title, "title", 200),
    briefText: optString(b.briefText, "briefText", 8000),
    assigneeHumanId: optNullableString(b.assigneeHumanId, "assigneeHumanId", 128),
    assigneeAgeYears: optNullableInt(b.assigneeAgeYears, "assigneeAgeYears", 0, 120),
    amountCents: optInt(b.amountCents, "amountCents", 0, 10_000_000),
    qrBatchCode: optNullableString(b.qrBatchCode, "qrBatchCode", 128),
    dubShortUrl,
    payoutRail: optEnum(b.payoutRail, "payoutRail", PAYOUT_RAILS),
    status: optEnum(b.status, "status", TASK_STATUSES),
  };
}

export interface ParsedTaskPay {
  adapterId: string;
  idempotencyKey?: string;
  externalRef?: string | null;
  fromReserve?: boolean;
}

export function parseTaskPay(raw: unknown): ParsedTaskPay {
  const b = asRecord(raw);
  return {
    adapterId: optString(b.adapterId, "adapterId", 64) ?? "stripe",
    idempotencyKey: optString(b.idempotencyKey, "idempotencyKey", 200),
    externalRef: optNullableString(b.externalRef, "externalRef", 256),
    fromReserve: optBool(b.fromReserve, "fromReserve"),
  };
}

export interface ParsedUpdateVip {
  name?: string;
  desireLane?: string | null;
  archetype?: string;
  organization?: string | null;
  sourceUrl?: string | null;
  prestigeScore?: number;
  contactEmail?: string | null;
  inviteDraft?: string | null;
  status?: VipProspectStatus;
}

export function parseUpdateVip(raw: unknown): ParsedUpdateVip {
  const b = asRecord(raw);
  const sourceUrl =
    b.sourceUrl === undefined
      ? undefined
      : b.sourceUrl === null || b.sourceUrl === ""
        ? null
        : validatePublicHttpsUrl(b.sourceUrl, "sourceUrl");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    name: optString(b.name, "name", 200),
    desireLane,
    archetype: optString(b.archetype, "archetype", 120),
    organization: optNullableString(b.organization, "organization", 200),
    sourceUrl,
    prestigeScore: optInt(b.prestigeScore, "prestigeScore", 0, 100),
    contactEmail: optValidatedEmail(b.contactEmail, "contactEmail"),
    inviteDraft: optNullableString(b.inviteDraft, "inviteDraft", 4000),
    status: optEnum(b.status, "status", VIP_STATUSES),
  };
}

export interface ParsedVipFollowUp {
  recipientEmail?: string;
  senderName?: string;
  mode?: "draft" | "send";
  send?: boolean;
  forceDryRun?: boolean;
}

export function parseVipFollowUp(raw: unknown): ParsedVipFollowUp {
  const b = asRecord(raw);
  const sendModes = new Set(["draft", "send"] as const);
  return {
    recipientEmail: optValidatedEmail(b.recipientEmail, "recipientEmail") ?? undefined,
    senderName: optString(b.senderName, "senderName", 100),
    mode: optEnum(b.mode, "mode", sendModes),
    send: optBool(b.send, "send"),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedUpdateVideo {
  agentId?: string | null;
  desireLane?: string | null;
  title?: string;
  hook?: string;
  script?: string;
  videoUrl?: string | null;
  platform?: string | null;
  views?: number;
  retention3sPct?: number;
  signups?: number;
  ftcDisclosed?: boolean;
}

export function parseUpdateVideo(raw: unknown): ParsedUpdateVideo {
  const b = asRecord(raw);
  if (b.stage !== undefined) {
    throw new HttpValidationError(
      400,
      "USE_VIDEO_STAGE_ENDPOINT",
      "Video stage transitions must use POST /api/videos/:id/stage so server-side FTC and safety lint runs.",
    );
  }
  const videoUrl =
    b.videoUrl === undefined
      ? undefined
      : b.videoUrl === null || b.videoUrl === ""
        ? null
        : validatePublicHttpsUrl(b.videoUrl, "videoUrl");
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    agentId: optNullableString(b.agentId, "agentId", 128),
    desireLane,
    title: optString(b.title, "title", 200),
    hook: optString(b.hook, "hook", 500),
    script: optString(b.script, "script", 12_000),
    videoUrl,
    platform: optNullableString(b.platform, "platform", 64),
    views: optInt(b.views, "views", 0, 1_000_000_000),
    retention3sPct: optNumber(b.retention3sPct, "retention3sPct", 0, 100),
    signups: optInt(b.signups, "signups", 0, 10_000_000),
    ftcDisclosed: optBool(b.ftcDisclosed, "ftcDisclosed"),
  };
}

export interface ParsedVideoMetrics {
  views: number;
  retention3sPct: number;
  signups?: number;
}

export function parseVideoMetrics(raw: unknown): ParsedVideoMetrics {
  const b = asRecord(raw);
  return {
    views: reqInt(b.views, "views", 0, 1_000_000_000),
    retention3sPct: reqNumber(b.retention3sPct, "retention3sPct", 0, 100),
    signups: optInt(b.signups, "signups", 0, 10_000_000),
  };
}

export interface ParsedUpdateQrBatch {
  destinationUrl?: string;
  dubLinkId?: string | null;
  printQty?: number;
  assignedToType?: QrBatchAssigneeType | null;
  assignedToId?: string | null;
  scans?: number;
  verifiedSignups?: number;
}

export function parseUpdateQrBatch(raw: unknown): ParsedUpdateQrBatch {
  const b = asRecord(raw);
  const assignedToType =
    b.assignedToType === undefined
      ? undefined
      : b.assignedToType === null
        ? null
        : reqEnum(b.assignedToType, "assignedToType", QR_ASSIGNEE_TYPES);
  return {
    destinationUrl:
      b.destinationUrl !== undefined
        ? validatePublicHttpsUrl(b.destinationUrl, "destinationUrl")
        : undefined,
    dubLinkId: optNullableString(b.dubLinkId, "dubLinkId", 128),
    printQty: optInt(b.printQty, "printQty", 0, 1_000_000),
    assignedToType,
    assignedToId: optNullableString(b.assignedToId, "assignedToId", 128),
    scans: optInt(b.scans, "scans", 0, 10_000_000),
    verifiedSignups: optInt(b.verifiedSignups, "verifiedSignups", 0, 10_000_000),
  };
}

export interface ParsedCreateAntiFraud {
  id?: string;
  campaignId: string;
  personKey: string;
  workerId?: string | null;
  taskId?: string | null;
  phoneLineType?: PhoneLineType;
  mediaHash?: string | null;
  clusterId?: string | null;
  vestingTier?: number;
  amountCents: number;
  hasW9?: boolean;
  isMinor?: boolean;
  reason?: string | null;
  phoneE164?: string;
}

export function parseCreateAntiFraud(raw: unknown): ParsedCreateAntiFraud {
  const b = asRecord(raw);
  const rawPhone = optString(b.phoneE164 ?? b.phone, "phoneE164", 40);
  const phoneE164 = rawPhone ? normalizePhone(rawPhone) ?? undefined : undefined;
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    personKey: reqString(b.personKey, "personKey", 256),
    workerId: optNullableString(b.workerId, "workerId", 128),
    taskId: optNullableString(b.taskId, "taskId", 128),
    phoneLineType: optEnum(b.phoneLineType, "phoneLineType", PHONE_LINE_TYPES),
    mediaHash: optNullableString(b.mediaHash, "mediaHash", 128),
    clusterId: optNullableString(b.clusterId, "clusterId", 128),
    vestingTier: optInt(b.vestingTier, "vestingTier", 0, 4),
    amountCents: reqInt(b.amountCents, "amountCents", 0, 10_000_000),
    hasW9: optBool(b.hasW9, "hasW9"),
    isMinor: optBool(b.isMinor, "isMinor"),
    reason: optNullableString(b.reason, "reason", 500),
    phoneE164,
  };
}

export function parseW9Review(raw: unknown): boolean {
  return reqBool(asRecord(raw).verified, "verified");
}

export interface ParsedUpdateAntiFraud {
  clusterId?: string | null;
  vestingTier?: number;
  amountCents?: number;
  status?: AntiFraudClaimStatus;
  reason?: string | null;
}

export function parseUpdateAntiFraud(raw: unknown): ParsedUpdateAntiFraud {
  const b = asRecord(raw);
  return {
    clusterId: optNullableString(b.clusterId, "clusterId", 128),
    vestingTier: optInt(b.vestingTier, "vestingTier", 1, 4),
    amountCents: optInt(b.amountCents, "amountCents", 0, 10_000_000),
    status: optEnum(b.status, "status", ANTIFRAUD_STATUSES),
    reason: optNullableString(b.reason, "reason", 500),
  };
}

export interface ParsedUpsertBanditArm {
  id?: string;
  campaignId: string;
  armKey: string;
  label: string;
  track: string;
  desireLane?: string | null;
  alpha?: number;
  beta?: number;
  weight?: number;
  spendCents?: number;
  signups?: number;
  verifiedOutcomes?: number;
  stopEvents?: number;
  totalContacts?: number;
  status?: BanditArmStatus;
}

export function parseUpsertBanditArm(raw: unknown): ParsedUpsertBanditArm {
  const b = asRecord(raw);
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    id: optString(b.id, "id", 128),
    campaignId: reqString(b.campaignId, "campaignId", 128),
    armKey: reqString(b.armKey, "armKey", 120),
    label: reqString(b.label, "label", 200),
    track: reqString(b.track, "track", 100),
    desireLane,
    alpha: optNumber(b.alpha, "alpha", 0.01, 1_000_000),
    beta: optNumber(b.beta, "beta", 0.01, 1_000_000),
    weight: optNumber(b.weight, "weight", 0, 1),
    spendCents: optInt(b.spendCents, "spendCents", 0, 100_000_000),
    signups: optInt(b.signups, "signups", 0, 10_000_000),
    verifiedOutcomes: optInt(b.verifiedOutcomes, "verifiedOutcomes", 0, 10_000_000),
    stopEvents: optInt(b.stopEvents, "stopEvents", 0, 10_000_000),
    totalContacts: optInt(b.totalContacts, "totalContacts", 0, 10_000_000),
    status: optEnum(b.status, "status", BANDIT_ARM_STATUSES),
  };
}

export interface ParsedUpdateBanditArm {
  label?: string;
  desireLane?: string | null;
  alpha?: number;
  beta?: number;
  weight?: number;
  spendCents?: number;
  signups?: number;
  verifiedOutcomes?: number;
  stopEvents?: number;
  totalContacts?: number;
  status?: BanditArmStatus;
}

export function parseUpdateBanditArm(raw: unknown): ParsedUpdateBanditArm {
  const b = asRecord(raw);
  const desireLane =
    b.desireLane === undefined
      ? undefined
      : b.desireLane === null
        ? null
        : parseDesireLane(b.desireLane, "desireLane");
  return {
    label: optString(b.label, "label", 200),
    desireLane,
    alpha: optNumber(b.alpha, "alpha", 0.01, 1_000_000),
    beta: optNumber(b.beta, "beta", 0.01, 1_000_000),
    weight: optNumber(b.weight, "weight", 0, 1),
    spendCents: optInt(b.spendCents, "spendCents", 0, 100_000_000),
    signups: optInt(b.signups, "signups", 0, 10_000_000),
    verifiedOutcomes: optInt(b.verifiedOutcomes, "verifiedOutcomes", 0, 10_000_000),
    stopEvents: optInt(b.stopEvents, "stopEvents", 0, 10_000_000),
    totalContacts: optInt(b.totalContacts, "totalContacts", 0, 10_000_000),
    status: optEnum(b.status, "status", BANDIT_ARM_STATUSES),
  };
}

export interface ParsedCreateChannel {
  id?: string;
  agentId: string;
  deviceId?: string | null;
  appId?: AppId;
  channel: OutreachChannel;
  handle: string;
  city?: string;
  warmupDay?: number;
  dailyOutreachCap?: number;
  sentToday?: number;
  status?: ChannelAccount["status"];
}

export function parseCreateChannel(raw: unknown): ParsedCreateChannel {
  const b = asRecord(raw);
  return {
    id: optString(b.id, "id", 128),
    agentId: reqString(b.agentId, "agentId", 128),
    deviceId: optNullableString(b.deviceId, "deviceId", 128),
    appId: optEnum(b.appId, "appId", APP_IDS),
    channel: reqEnum(b.channel, "channel", OUTREACH_CHANNELS),
    handle: reqString(b.handle, "handle", 200),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
    warmupDay: optInt(b.warmupDay, "warmupDay", 0, 3650),
    dailyOutreachCap: optInt(b.dailyOutreachCap, "dailyOutreachCap", 0, 5000),
    sentToday: optInt(b.sentToday, "sentToday", 0, 5000),
    status: optEnum(b.status, "status", CHANNEL_ACCOUNT_STATUSES),
  };
}

export interface ParsedGmailDraftOrSend {
  to: string;
  subject: string;
  text: string;
  account?: string;
  accountIndex?: number;
  campaignId?: string;
  humanId?: string;
  agentId?: string;
  mode?: "draft" | "send";
  expectedEmail?: boolean;
  isCommercial?: boolean;
  isCold?: boolean;
  city?: string;
  attachments?: string[];
  forceDryRun?: boolean;
}

export function parseGmailDraftOrSend(raw: unknown): ParsedGmailDraftOrSend {
  const b = asRecord(raw);
  const to = optValidatedEmail(b.to, "to");
  if (!to) {
    throw new HttpValidationError(400, "REQUIRED_FIELD", "to must be a valid email address.");
  }
  const text = optString(b.text, "text", 12_000) ?? optString(b.bodyText, "bodyText", 12_000);
  if (!text) {
    throw new HttpValidationError(400, "REQUIRED_FIELD", "text or bodyText is required.");
  }
  const sendModes = new Set(["draft", "send"] as const);
  return {
    to,
    subject: reqString(b.subject, "subject", 240),
    text,
    account: optString(b.account, "account", 254),
    accountIndex: optInt(b.accountIndex, "accountIndex", 0, 20),
    campaignId: optString(b.campaignId, "campaignId", 128),
    humanId: optString(b.humanId, "humanId", 128),
    agentId: optString(b.agentId, "agentId", 128),
    mode: optEnum(b.mode, "mode", sendModes),
    expectedEmail: optBool(b.expectedEmail, "expectedEmail"),
    isCommercial: optBool(b.isCommercial, "isCommercial"),
    isCold: optBool(b.isCold, "isCold"),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
    attachments: optStringArray(b.attachments, "attachments", 10),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
  };
}

export interface ParsedGmailPoll {
  account?: string;
  accountIndex?: number;
  campaignId?: string;
  query?: string;
  sinceDays?: number;
  limit?: number;
}

export function parseGmailPoll(raw: unknown): ParsedGmailPoll {
  const b = asRecord(raw);
  return {
    account: optString(b.account, "account", 254),
    accountIndex: optInt(b.accountIndex, "accountIndex", 0, 20),
    campaignId: optString(b.campaignId, "campaignId", 128),
    query: optString(b.query, "query", 256),
    sinceDays: optInt(b.sinceDays, "sinceDays", 1, 90),
    limit: optInt(b.limit, "limit", 1, 100),
  };
}

export interface ParsedDiscoveryConvert {
  target: "bd" | "vip" | "human";
  campaignId?: string;
  city?: string;
  lead: {
    dedupeKey: string;
    city: string;
    vertical: BrandAppId;
    category: "venue" | "event" | "creator" | "vip" | "community";
    title: string;
    source: string;
    sourceUrl: string;
    contactHint: string | null;
    score: number;
    discoveredAt: string;
  };
}

export function parseDiscoveryConvert(raw: unknown): ParsedDiscoveryConvert {
  const b = asRecord(raw);
  const targets = new Set(["bd", "vip", "human"] as const);
  const categories = new Set(["venue", "event", "creator", "vip", "community"] as const);
  const leadObj = asRecord(b.lead, "lead");
  const sourceUrlRaw = optString(leadObj.sourceUrl, "lead.sourceUrl", 2048);
  const sourceUrl = sourceUrlRaw ? validatePublicHttpsUrl(sourceUrlRaw, "lead.sourceUrl") : "";
  return {
    target: reqEnum(b.target, "target", targets),
    campaignId: optString(b.campaignId, "campaignId", 128),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
    lead: {
      dedupeKey: optString(leadObj.dedupeKey, "lead.dedupeKey", 256) ?? `lead:${reqString(leadObj.title, "lead.title", 200)}`,
      city:
        leadObj.city !== undefined && leadObj.city !== null
          ? parseCityParam(leadObj.city, "lead.city")
          : "nyc",
      vertical: optEnum(leadObj.vertical, "lead.vertical", BRAND_APP_IDS) ?? "ntwrk",
      category: optEnum(leadObj.category, "lead.category", categories) ?? "venue",
      title: reqString(leadObj.title, "lead.title", 200),
      source: optString(leadObj.source, "lead.source", 120) ?? "discovery",
      sourceUrl,
      contactHint: optNullableString(leadObj.contactHint, "lead.contactHint", 254) ?? null,
      score: optInt(leadObj.score, "lead.score", 0, 100) ?? 70,
      discoveredAt: optString(leadObj.discoveredAt, "lead.discoveredAt", 64) ?? "",
    },
  };
}

export interface ParsedHumanBan {
  reason: string;
}

export function parseHumanBan(raw: unknown): ParsedHumanBan {
  const b = asRecord(raw);
  return {
    reason: reqString(b.reason, "reason", 500),
  };
}

export interface ParsedHumanScreen {
  replyText?: string;
  statedAge?: number | null;
  ageYears?: number;
  filterToken?: string;
  hasSmartphone?: boolean;
  hasPriorExperience?: boolean;
  hasIntroClip?: boolean;
  experience?: string;
  availability?: string;
  taskId?: string;
  assign?: boolean;
}

export function parseHumanScreen(raw: unknown): ParsedHumanScreen {
  const b = asRecord(raw);
  const statedAge = optNullableInt(b.statedAge, "statedAge", 0, 120);
  const ageYears = optInt(b.ageYears ?? b.age, "ageYears", 0, 120);
  return {
    replyText: optString(b.replyText, "replyText", 4000),
    statedAge,
    ageYears,
    filterToken: optString(b.filterToken, "filterToken", 120),
    hasSmartphone: optBool(b.hasSmartphone, "hasSmartphone"),
    hasPriorExperience: optBool(b.hasPriorExperience, "hasPriorExperience"),
    hasIntroClip: optBool(b.hasIntroClip, "hasIntroClip"),
    experience: optString(b.experience, "experience", 1000),
    availability: optString(b.availability, "availability", 500),
    taskId: optString(b.taskId, "taskId", 128),
    assign: optBool(b.assign, "assign"),
  };
}

export interface ParsedCityPackPatch {
  stage?: CityLaunchStage;
  config?: Record<string, unknown>;
  platformActive?: boolean;
  targetAdultDensity?: number;
}

export function parseCityPackPatch(raw: unknown): ParsedCityPackPatch {
  const b = asRecord(raw);
  const config = b.config !== undefined ? asRecord(b.config, "config") : undefined;
  return {
    stage: optEnum(b.stage, "stage", CITY_LAUNCH_STAGES),
    config,
    platformActive: optBool(b.platformActive, "platformActive"),
    targetAdultDensity: optInt(b.targetAdultDensity, "targetAdultDensity", 1, 10_000_000),
  };
}

export interface ParsedBudgetSpend {
  campaignId: string;
  taskId?: string | null;
  adapterId: string;
  tier?: ImplementationTier;
  amountCents: number;
  entryType?: BudgetEntryType;
  idempotencyKey: string;
  externalRef?: string | null;
  useSlopCash?: boolean;
  fromReserve?: boolean;
}

export function parseBudgetSpend(raw: unknown): ParsedBudgetSpend {
  const b = asRecord(raw);
  return {
    campaignId: reqString(b.campaignId, "campaignId", 128),
    taskId: optNullableString(b.taskId, "taskId", 128),
    adapterId: optString(b.adapterId, "adapterId", 64) ?? "manual",
    tier: optTier(b.tier, "tier"),
    amountCents: reqInt(b.amountCents, "amountCents", 1, 100_000_000),
    entryType: optEnum(b.entryType, "entryType", BUDGET_ENTRY_TYPES),
    idempotencyKey: reqString(b.idempotencyKey, "idempotencyKey", 200),
    externalRef: optNullableString(b.externalRef, "externalRef", 256),
    useSlopCash: optBool(b.useSlopCash, "useSlopCash"),
    fromReserve: optBool(b.fromReserve, "fromReserve"),
  };
}

export interface ParsedPlatformInteract {
  campaignId?: string | null;
  platform: CanonicalOutreachPlatform | "email" | "discord" | "gmail_local";
  channelAccountId?: string | null;
  contactHash?: string;
  contactIdentifier?: string;
  direction?: "outbound" | "inbound";
  interactionKind: string;
  text?: string;
  outcome?: PlatformInteractionOutcome;
  isFirstTouch?: boolean;
  hasRecipientSpecificReference?: boolean;
  isBff?: boolean;
  city?: string;
}

export function parsePlatformInteract(raw: unknown): ParsedPlatformInteract {
  const b = asRecord(raw);
  const platforms = new Set<CanonicalOutreachPlatform | "email" | "discord" | "gmail_local">([
    ...CANONICAL_OUTREACH_PLATFORMS,
    "email",
    "discord",
    "gmail_local",
  ]);
  const directions = new Set(["outbound", "inbound"] as const);
  return {
    campaignId: optNullableString(b.campaignId, "campaignId", 128),
    platform: reqEnum(b.platform, "platform", platforms),
    channelAccountId: optNullableString(b.channelAccountId, "channelAccountId", 128),
    contactHash: optString(b.contactHash, "contactHash", 128),
    contactIdentifier: optString(b.contactIdentifier, "contactIdentifier", 254),
    direction: optEnum(b.direction, "direction", directions),
    interactionKind: optString(b.interactionKind, "interactionKind", 80) ?? "outreach_dm",
    text: optString(b.text, "text", 4000),
    outcome: optEnum(b.outcome, "outcome", PLATFORM_INTERACTION_OUTCOMES),
    isFirstTouch: optBool(b.isFirstTouch, "isFirstTouch"),
    hasRecipientSpecificReference: optBool(b.hasRecipientSpecificReference, "hasRecipientSpecificReference"),
    isBff: optBool(b.isBff, "isBff"),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : undefined,
  };
}

export interface ParsedResolveDeviceTakeover {
  resolution: "completed" | "dismissed";
  note?: string;
}

export function parseResolveDeviceTakeover(raw: unknown): ParsedResolveDeviceTakeover {
  const b = asRecord(raw);
  const resolutions = new Set(["completed", "dismissed"] as const);
  return {
    resolution: optEnum(b.resolution, "resolution", resolutions) ?? "completed",
    note: optString(b.note, "note", 500),
  };
}

export type AdPlatformShort = "meta" | "google" | "tiktok" | "reddit" | "x";

export interface ParsedCreateAdCampaign {
  platform: AdPlatformShort;
  appId: BrandAppId;
  city: string;
  name: string;
  dailyBudgetCents: number;
  destinationUrl: string;
  campaignId?: string;
  objective?: string;
  adCopy?: string;
  accountId?: string;
}

export function parseCreateAdCampaign(raw: unknown): ParsedCreateAdCampaign {
  const b = asRecord(raw);
  const rawPlatform = reqString(b.platform, "platform", 32).toLowerCase();
  const platformMap: Record<string, AdPlatformShort> = {
    meta: "meta",
    meta_ads: "meta",
    google: "google",
    google_ads: "google",
    tiktok: "tiktok",
    tiktok_ads: "tiktok",
    reddit: "reddit",
    reddit_ads: "reddit",
    x: "x",
    x_ads: "x",
  };
  const platform = platformMap[rawPlatform];
  if (!platform) {
    throw new HttpValidationError(
      400,
      "INVALID_AD_PLATFORM",
      `Unsupported ad platform '${rawPlatform}'. Expected meta, google, tiktok, reddit, or x.`,
    );
  }
  return {
    platform,
    appId: optEnum(b.appId, "appId", BRAND_APP_IDS) ?? "ntwrk",
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    name: reqString(b.name, "name", 200),
    dailyBudgetCents: reqInt(b.dailyBudgetCents, "dailyBudgetCents", 100, 10_000_000),
    destinationUrl: validatePublicHttpsUrl(b.destinationUrl, "destinationUrl"),
    campaignId: optString(b.campaignId, "campaignId", 128),
    objective: optString(b.objective, "objective", 80),
    adCopy: optString(b.adCopy, "adCopy", 1000),
    accountId: optString(b.accountId, "accountId", 128),
  };
}

export interface ParsedAdConversion {
  platform: AdPlatformShort;
  eventName: string;
  eventId: string;
  valueCents?: number;
  gclid?: string;
  fbclid?: string;
  ttclid?: string;
  hashedEmail?: string;
  hashedPhone?: string;
  contactHash?: string;
  eventSourceUrl?: string;
  campaignId?: string;
  accountId?: string;
  conversionAction?: string;
}

export function parseAdConversion(raw: unknown): ParsedAdConversion {
  const b = asRecord(raw);
  const rawPlatform = reqString(b.platform, "platform", 32).toLowerCase();
  const platformMap: Record<string, AdPlatformShort> = {
    meta: "meta",
    meta_ads: "meta",
    google: "google",
    google_ads: "google",
    tiktok: "tiktok",
    tiktok_ads: "tiktok",
    reddit: "reddit",
    reddit_ads: "reddit",
    x: "x",
    x_ads: "x",
  };
  const platform = platformMap[rawPlatform];
  if (!platform) {
    throw new HttpValidationError(
      400,
      "INVALID_AD_PLATFORM",
      `Unsupported ad platform '${rawPlatform}'.`,
    );
  }
  const eventSourceUrlRaw = optString(b.eventSourceUrl, "eventSourceUrl", 2048);
  return {
    platform,
    eventName: reqString(b.eventName, "eventName", 100),
    eventId: reqString(b.eventId, "eventId", 160),
    valueCents: optInt(b.valueCents, "valueCents", 0, 100_000_000),
    gclid: optString(b.gclid, "gclid", 256),
    fbclid: optString(b.fbclid, "fbclid", 256),
    ttclid: optString(b.ttclid, "ttclid", 256),
    hashedEmail: optString(b.hashedEmail, "hashedEmail", 128),
    hashedPhone: optString(b.hashedPhone, "hashedPhone", 128),
    contactHash: optString(b.contactHash, "contactHash", 256),
    eventSourceUrl: eventSourceUrlRaw
      ? validatePublicHttpsUrl(eventSourceUrlRaw, "eventSourceUrl")
      : undefined,
    campaignId: optString(b.campaignId, "campaignId", 128),
    accountId: optString(b.accountId, "accountId", 128),
    conversionAction: optString(b.conversionAction, "conversionAction", 200),
  };
}

export interface ParsedPrintFliers {
  campaignId?: string;
  provider?: "printful" | "4over" | "lob";
  quantity: number;
  productSpec: string;
  artworkUrl: string;
  shipToName: string;
  shipToAddress: string;
  shipToCity: string;
  shipToState: string;
  shipToPostalCode: string;
  shipToCountry?: string;
  unitCostCents?: number;
  idempotencyKey?: string;
}

export function parsePrintFliers(raw: unknown): ParsedPrintFliers {
  const b = asRecord(raw);
  const providers = new Set(["printful", "4over", "lob"] as const);
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    provider: optEnum(b.provider, "provider", providers),
    quantity: reqInt(b.quantity, "quantity", 1, 50_000),
    productSpec: reqString(b.productSpec, "productSpec", 200),
    artworkUrl: validatePublicHttpsUrl(b.artworkUrl, "artworkUrl"),
    shipToName: reqString(b.shipToName, "shipToName", 160),
    shipToAddress: reqString(b.shipToAddress, "shipToAddress", 240),
    shipToCity: reqString(b.shipToCity, "shipToCity", 120),
    shipToState: reqString(b.shipToState, "shipToState", 60),
    shipToPostalCode: reqString(b.shipToPostalCode, "shipToPostalCode", 32),
    shipToCountry: optString(b.shipToCountry, "shipToCountry", 12),
    unitCostCents: optInt(b.unitCostCents, "unitCostCents", 1, 100_000),
    idempotencyKey: optString(b.idempotencyKey, "idempotencyKey", 200),
  };
}

export interface ParsedCreateBounty {
  campaignId?: string;
  title: string;
  description: string;
  city: string;
  locationHint: string;
  budgetCents: number;
  adultOnly?: boolean;
  ftcDisclosureRequired?: boolean;
  idempotencyKey?: string;
}

export function parseCreateBounty(raw: unknown): ParsedCreateBounty {
  const b = asRecord(raw);
  const adultOnly = optBool(b.adultOnly, "adultOnly");
  if (adultOnly === false) {
    throw new HttpValidationError(400, "ADULT_ONLY_REQUIRED", "Paid bounties require adultOnly=true.");
  }
  const ftcDisclosureRequired = optBool(b.ftcDisclosureRequired, "ftcDisclosureRequired");
  if (ftcDisclosureRequired === false) {
    throw new HttpValidationError(400, "FTC_DISCLOSURE_REQUIRED", "Paid bounties require ftcDisclosureRequired=true.");
  }
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    title: reqString(b.title, "title", 200),
    description: reqString(b.description, "description", 4000),
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    locationHint: reqString(b.locationHint, "locationHint", 240),
    budgetCents: reqInt(b.budgetCents, "budgetCents", 500, 10_000_000),
    adultOnly: true,
    ftcDisclosureRequired: true,
    idempotencyKey: optString(b.idempotencyKey, "idempotencyKey", 200),
  };
}

export interface ParsedCreateLumaEvent {
  campaignId?: string;
  title: string;
  description: string;
  startIso: string;
  endIso?: string;
  city: string;
  neighborhood?: string;
  venueName: string;
  capacity?: number;
  approvalRequired?: boolean;
  idempotencyKey?: string;
}

export function parseCreateLumaEvent(raw: unknown): ParsedCreateLumaEvent {
  const b = asRecord(raw);
  const startIso = reqString(b.startIso, "startIso", 64);
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) {
    throw new HttpValidationError(400, "INVALID_DATE", "startIso must be a valid ISO-8601 timestamp.");
  }
  const endIso = optString(b.endIso, "endIso", 64);
  if (endIso !== undefined) {
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(endMs)) {
      throw new HttpValidationError(400, "INVALID_DATE", "endIso must be a valid ISO-8601 timestamp.");
    }
    if (endMs <= startMs) {
      throw new HttpValidationError(400, "INVALID_DATE_RANGE", "endIso must be after startIso.");
    }
  }
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    title: reqString(b.title, "title", 200),
    description: reqString(b.description, "description", 4000),
    startIso,
    endIso,
    city: b.city !== undefined && b.city !== null ? parseCityParam(b.city, "city") : "nyc",
    neighborhood: optString(b.neighborhood, "neighborhood", 120),
    venueName: reqString(b.venueName, "venueName", 200),
    capacity: optInt(b.capacity, "capacity", 2, 1000),
    approvalRequired: optBool(b.approvalRequired, "approvalRequired"),
    idempotencyKey: optString(b.idempotencyKey, "idempotencyKey", 200),
  };
}

export function parseDtmfPin(raw: unknown, field = "pin"): string {
  const pin = reqString(raw, field, 16);
  if (!/^\d{6}$/.test(pin)) {
    throw new HttpValidationError(
      400,
      "INVALID_DTMF_PIN",
      `${field} must be a 6-digit numeric PIN (100000-999999).`,
    );
  }
  return pin;
}

const AD_PLATFORMS = new Set<AdPlatform>([
  "meta_ads",
  "google_ads",
  "tiktok_ads",
  "reddit_ads",
  "x_ads",
]);
const HIRING_ROLES = new Set<HiringRole>([
  "street_fliering",
  "event_activation",
  "creator_video",
  "agency_booking",
  "rentahuman_courier",
]);
const BD_CONTRACT_KINDS = new Set<BdContractKind>([
  "venue_placement",
  "event_host_afterparty",
  "nyll_191d_contractor",
]);
const VIP_OFFER_MODES = new Set<VipOfferMode>(["bilateral_intro", "curated_table"]);
const VIDEO_ASSET_STAGES = new Set<VideoAssetStage>([
  "trend",
  "script",
  "voice_render",
  "qa",
  "published",
  "measured",
]);
const SLOP_CASH_VAULT_CHAINS = new Set<"base" | "solana" | "robinhood_4663">([
  "base",
  "solana",
  "robinhood_4663",
]);
const GMAIL_DRAFT_EXPECTED_STATUSES = new Set<"gmail_pending" | "gmail_uncertain" | "gmail_review">([
  "gmail_pending",
  "gmail_uncertain",
  "gmail_review",
]);
const GMAIL_DRAFT_OUTCOMES = new Set<"sent" | "discarded">(["sent", "discarded"]);
const GMAIL_SEND_MODES = new Set<"draft" | "send">(["draft", "send"]);
const ANALYTICS_SLICE_GRANULARITIES = new Set<"hour" | "day" | "week" | "total">([
  "hour",
  "day",
  "week",
  "total",
]);
const ANALYTICS_SLICE_FORMATS = new Set<"json" | "csv">(["json", "csv"]);

export interface ParsedAgentProvider {
  provider: SubscriptionProvider;
  failoverProvider?: SubscriptionProvider | null;
}

export function parseAgentProvider(raw: unknown): ParsedAgentProvider {
  const b = asRecord(raw);
  const provider = reqEnum(b.provider, "provider", PROVIDERS);
  let failoverProvider: SubscriptionProvider | null | undefined;
  if (b.failoverProvider === undefined) {
    failoverProvider = undefined;
  } else if (b.failoverProvider === null) {
    failoverProvider = null;
  } else {
    failoverProvider = reqEnum(b.failoverProvider, "failoverProvider", PROVIDERS);
  }
  return { provider, failoverProvider };
}

export interface ParsedAgentPatch {
  provider?: SubscriptionProvider;
  dailyTurnCap?: number;
}

export function parseAgentPatch(raw: unknown): ParsedAgentPatch {
  const b = asRecord(raw);
  return {
    provider: optEnum(b.provider, "provider", PROVIDERS),
    dailyTurnCap: optInt(b.dailyTurnCap, "dailyTurnCap", 1, 100_000),
  };
}

export interface ParsedHumanStop {
  reason: string;
  phone?: string;
}

export function parseHumanStop(raw: unknown): ParsedHumanStop {
  const b = asRecord(raw);
  return {
    reason: optString(b.reason, "reason", 500) ?? "operator_stop",
    phone: optString(b.phone, "phone", 64),
  };
}

export interface ParsedHiringPacket {
  role: HiringRole;
  city: string;
  budgetCents: number;
  neighborhood?: string;
  qrBatchCode?: string;
  boroughLicenceRef?: string;
}

export function parseHiringPacket(raw: unknown): ParsedHiringPacket {
  const b = asRecord(raw);
  return {
    role: optEnum(b.role, "role", HIRING_ROLES) ?? "street_fliering",
    city: optString(b.city, "city", 64) ?? "nyc",
    budgetCents: optInt(b.budgetCents, "budgetCents", 1, 10_000_000) ?? 25_000,
    neighborhood: optString(b.neighborhood, "neighborhood", 128),
    qrBatchCode: optString(b.qrBatchCode, "qrBatchCode", 128),
    boroughLicenceRef: optString(b.boroughLicenceRef, "boroughLicenceRef", 128),
  };
}

export interface ParsedAntiFraudEvaluate {
  campaignId?: string;
  hasW9: boolean;
  amountCents: number;
  clusterId: string | null;
  clusterQuarantined: boolean;
  createdAtIso?: string;
  organicAnchorVerified: boolean;
  trustedOperator: boolean;
  videoUrl?: string;
  requireVideoUrl: boolean;
  tripleFtc?: TripleFtcCheckInput;
  requireTripleFtc: boolean;
  raw: Record<string, unknown>;
}

export function parseAntiFraudEvaluate(raw: unknown): ParsedAntiFraudEvaluate {
  const b = asRecord(raw);
  const tripleFtc = optTripleFtc(b.tripleFtc, "tripleFtc");
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    hasW9: optBool(b.hasW9, "hasW9") ?? false,
    amountCents: optInt(b.amountCents, "amountCents", 0, 100_000_000) ?? 0,
    clusterId: optNullableString(b.clusterId, "clusterId", 128) ?? null,
    clusterQuarantined: optBool(b.clusterQuarantined, "clusterQuarantined") ?? false,
    createdAtIso: optString(b.createdAtIso, "createdAtIso", 64),
    organicAnchorVerified: optBool(b.organicAnchorVerified, "organicAnchorVerified") ?? false,
    trustedOperator: optBool(b.trustedOperator, "trustedOperator") ?? false,
    videoUrl: optString(b.videoUrl, "videoUrl", 2048),
    requireVideoUrl: optBool(b.requireVideoUrl, "requireVideoUrl") ?? false,
    tripleFtc,
    requireTripleFtc: optBool(b.requireTripleFtc, "requireTripleFtc") ?? Boolean(tripleFtc),
    raw: b,
  };
}

export interface ParsedAntiFraudScanSybil {
  campaignId?: string;
  claims?: Record<string, unknown>[];
}

export function parseAntiFraudScanSybil(raw: unknown): ParsedAntiFraudScanSybil {
  const b = asRecord(raw);
  let claims: Record<string, unknown>[] | undefined;
  if (b.claims !== undefined) {
    if (!Array.isArray(b.claims)) {
      throw new HttpValidationError(400, "INVALID_ARRAY", "claims must be an array.");
    }
    if (b.claims.length > 500) {
      throw new HttpValidationError(400, "ARRAY_TOO_LARGE", "claims exceeds 500 items.");
    }
    claims = b.claims.map((item, idx) => asRecord(item, `claims[${idx}]`));
  }
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    claims,
  };
}

export interface ParsedBanditRebalance {
  campaignId?: string;
  seed?: string | number;
  dayOfCampaign?: number;
  directNoShowRate?: number;
}

export function parseBanditRebalance(raw: unknown): ParsedBanditRebalance {
  const b = asRecord(raw);
  let seed: string | number | undefined;
  if (b.seed !== undefined && b.seed !== null) {
    if (typeof b.seed === "string") {
      seed = reqString(b.seed, "seed", 128);
    } else if (typeof b.seed === "number") {
      seed = reqNumber(b.seed, "seed");
    } else {
      throw new HttpValidationError(400, "INVALID_SEED", "seed must be a string or finite number.");
    }
  }
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    seed,
    dayOfCampaign: optInt(b.dayOfCampaign, "dayOfCampaign", 0, 3650),
    directNoShowRate: optNumber(b.directNoShowRate, "directNoShowRate", 0, 1),
  };
}

export interface ParsedBdStage {
  stage: BdDealStage;
  notes?: string;
}

export function parseBdStage(raw: unknown): ParsedBdStage {
  const b = asRecord(raw);
  return {
    stage: reqEnum(b.stage, "stage", BD_DEAL_STAGES),
    notes: optString(b.notes, "notes", 2000),
  };
}

export function parseBdAcceptance(raw: unknown) {
  const b = asRecord(raw);
  if (b.accepted !== true) {
    throw new HttpValidationError(400, "BD_CONSENT_REQUIRED", "Confirm the reviewed agreement.");
  }
  return { contractHash: reqString(b.contractHash, "contractHash", 64), pin: reqString(b.pin, "pin", 6) };
}

export interface ParsedBdCallback {
  contractHash?: string;
  pin?: string;
  businessPhone?: string;
}

export function parseBdCallback(raw: unknown): ParsedBdCallback {
  const b = asRecord(raw);
  return {
    contractHash: optString(b.contractHash, "contractHash", 64),
    pin: optString(b.pin, "pin", 32),
    businessPhone: optString(b.businessPhone, "businessPhone", 64),
  };
}

export interface ParsedBdShipKit {
  printQty?: number;
}

export function parseBdShipKit(raw: unknown): ParsedBdShipKit {
  const b = asRecord(raw);
  return {
    printQty: optInt(b.printQty, "printQty", 1, 100_000),
  };
}

export interface ParsedBdContract {
  kind: BdContractKind;
}

export function parseBdContract(raw: unknown): ParsedBdContract {
  const b = asRecord(raw);
  return {
    kind: optEnum(b.kind, "kind", BD_CONTRACT_KINDS) ?? "venue_placement",
  };
}

export interface ParsedVipInvite {
  proofOfWork1Line: string;
  neighborhood?: string;
  senderName: string;
  dateLabel?: string;
  offerMode?: VipOfferMode;
  bilateralPeerSummary?: string;
  sharedExactProblem?: string;
  confirmedCoSeatedRoles?: string[];
}

export function parseVipInvite(raw: unknown): ParsedVipInvite {
  const b = asRecord(raw);
  return {
    proofOfWork1Line: optString(b.proofOfWork1Line, "proofOfWork1Line", 500) ?? "",
    neighborhood: optString(b.neighborhood, "neighborhood", 128),
    senderName: optString(b.senderName, "senderName", 120) ?? "The Operator",
    dateLabel: optString(b.dateLabel, "dateLabel", 120),
    offerMode: optEnum(b.offerMode, "offerMode", VIP_OFFER_MODES),
    bilateralPeerSummary: optString(b.bilateralPeerSummary, "bilateralPeerSummary", 500),
    sharedExactProblem: optString(b.sharedExactProblem, "sharedExactProblem", 500),
    confirmedCoSeatedRoles: optStringArray(b.confirmedCoSeatedRoles, "confirmedCoSeatedRoles", 24),
  };
}

export interface ParsedVideoLint {
  id: string;
  personaId?: PersonaId;
  appId?: BrandAppId;
  title: string;
  durationSec: number;
  hookText: string;
  visualBeats: string[];
  dialogue: string;
  punchline: string;
  ctaText?: string;
  sponsored: boolean;
  ftcDisclosureText: string | null;
}

export function parseVideoLint(raw: unknown): ParsedVideoLint {
  const b = asRecord(raw);
  return {
    id: optString(b.id, "id", 128) ?? "lint-check",
    personaId: optEnum(b.personaId, "personaId", PERSONA_IDS),
    appId: optEnum(b.appId, "appId", BRAND_APP_IDS),
    title: optString(b.title, "title", 240) ?? "Untitled",
    durationSec: optNumber(b.durationSec, "durationSec", 1, 600) ?? 35,
    hookText: optString(b.hookText ?? b.hook, "hookText", 1000) ?? "",
    visualBeats: optStringArray(b.visualBeats, "visualBeats", 32) ?? ["NYC sidewalk"],
    dialogue: optString(b.dialogue ?? b.script, "dialogue", 8000) ?? "",
    punchline: optString(b.punchline, "punchline", 500) ?? "",
    ctaText: optString(b.ctaText, "ctaText", 240),
    sponsored: optBool(b.sponsored, "sponsored") ?? true,
    ftcDisclosureText: optNullableString(b.ftcDisclosureText, "ftcDisclosureText", 240) ?? null,
  };
}

export interface ParsedVideoStage {
  stage: VideoAssetStage;
  personaId?: PersonaId;
  durationSec?: number;
  visualBeats?: string[];
  punchline?: string;
  ctaText?: string;
  sponsored?: boolean;
  ftcDisclosureText?: string | null;
  safetyLintPass?: boolean;
  qaApproved?: boolean;
}

export function parseVideoStage(raw: unknown): ParsedVideoStage {
  const b = asRecord(raw);
  const rawStage = reqString(b.stage, "stage", 64);
  const normalized =
    rawStage === "rendered" ? "voice_render" : rawStage === "posted" ? "published" : rawStage;
  if (!VIDEO_ASSET_STAGES.has(normalized as VideoAssetStage)) {
    throw new HttpValidationError(
      400,
      "INVALID_ENUM",
      `stage must be one of: ${[...VIDEO_ASSET_STAGES].join(", ")}.`,
    );
  }
  return {
    stage: normalized as VideoAssetStage,
    personaId: optEnum(b.personaId, "personaId", PERSONA_IDS),
    durationSec: optNumber(b.durationSec, "durationSec", 1, 600),
    visualBeats: optStringArray(b.visualBeats, "visualBeats", 32),
    punchline: optString(b.punchline, "punchline", 500),
    ctaText: optString(b.ctaText, "ctaText", 240),
    sponsored: optBool(b.sponsored, "sponsored"),
    ftcDisclosureText: optNullableString(b.ftcDisclosureText, "ftcDisclosureText", 240),
    safetyLintPass: optBool(b.safetyLintPass, "safetyLintPass"),
    qaApproved: b.qaApproved === true,
  };
}

export interface ParsedOutreachGmailAction {
  to?: string;
  mode?: "draft" | "send";
  forceDryRun?: boolean;
  discarded?: boolean;
  confirmed?: boolean;
  outcome?: "sent" | "discarded";
  expectedStatus?: "gmail_pending" | "gmail_uncertain" | "gmail_review";
}

export function parseOutreachGmailAction(raw: unknown): ParsedOutreachGmailAction {
  const b = asRecord(raw);
  return {
    to: optString(b.to, "to", 254),
    mode: optEnum(b.mode, "mode", GMAIL_SEND_MODES),
    forceDryRun: optBool(b.forceDryRun, "forceDryRun"),
    discarded: optBool(b.discarded, "discarded"),
    confirmed: optBool(b.confirmed, "confirmed"),
    outcome: optEnum(b.outcome, "outcome", GMAIL_DRAFT_OUTCOMES),
    expectedStatus: optEnum(b.expectedStatus, "expectedStatus", GMAIL_DRAFT_EXPECTED_STATUSES),
  };
}

export interface ParsedOutreachDispatch {
  campaignId?: string;
  dailyOutreachCap?: number;
  dryRun?: boolean;
}

export function parseOutreachDispatch(raw: unknown): ParsedOutreachDispatch {
  const b = asRecord(raw);
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    dailyOutreachCap: optInt(b.dailyOutreachCap, "dailyOutreachCap", 1, 10_000),
    dryRun: optBool(b.dryRun, "dryRun"),
  };
}

export interface ParsedSlopCashHookRequest {
  taskId: string;
  proofId?: string;
  repoSlug?: string;
  issueNumber?: number;
  vaultChain?: "base" | "solana" | "robinhood_4663";
}

export function parseSlopCashHookRequest(raw: unknown): ParsedSlopCashHookRequest {
  const b = asRecord(raw);
  return {
    taskId: reqString(b.taskId, "taskId", 128),
    proofId: optString(b.proofId, "proofId", 128),
    repoSlug: optString(b.repoSlug, "repoSlug", 200),
    issueNumber: optInt(b.issueNumber, "issueNumber", 1, 10_000_000),
    vaultChain: optEnum(b.vaultChain, "vaultChain", SLOP_CASH_VAULT_CHAINS),
  };
}

export interface ParsedAutopilotDaemonToggle {
  enabled: boolean;
}

export function parseAutopilotDaemonToggle(raw: unknown): ParsedAutopilotDaemonToggle {
  const b = asRecord(raw);
  return {
    enabled: reqBool(b.enabled, "enabled"),
  };
}

export interface ParsedAutopilotTick {
  campaignId?: string;
}

export function parseAutopilotTick(raw: unknown): ParsedAutopilotTick {
  const b = asRecord(raw);
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
  };
}

export interface ParsedAnalyticsSlice {
  metric?: string;
  granularity?: "hour" | "day" | "week" | "total";
  groupBy?: string[];
  format?: "json" | "csv";
  filter?: Record<string, unknown>;
}

export function parseAnalyticsSlice(raw: unknown): ParsedAnalyticsSlice {
  const b = asRecord(raw);
  return {
    metric: optString(b.metric, "metric", 64),
    granularity: optEnum(b.granularity, "granularity", ANALYTICS_SLICE_GRANULARITIES),
    groupBy: optStringArray(b.groupBy, "groupBy", 8),
    format: optEnum(b.format, "format", ANALYTICS_SLICE_FORMATS),
    filter: b.filter !== undefined && b.filter !== null ? asRecord(b.filter, "filter") : undefined,
  };
}

export function parseSimCommand(raw: unknown): Record<string, unknown> {
  const b = asRecord(raw);
  reqString(b.type, "type", 64);
  return b;
}

export interface ParsedAdsLaunch {
  campaignId?: string;
  platform: AdPlatform;
  campaignName: string;
  city: string;
  objective: string;
  dailyBudgetCents: number;
  destinationUrl: string;
  adCopy: string;
  accountId?: string;
  idempotencyKey?: string;
  tier?: ImplementationTier;
}

export function parseAdsLaunch(raw: unknown): ParsedAdsLaunch {
  const b = asRecord(raw);
  return {
    campaignId: optString(b.campaignId, "campaignId", 128),
    platform: reqEnum(b.platform, "platform", AD_PLATFORMS),
    campaignName: reqString(b.campaignName, "campaignName", 200),
    city: optString(b.city, "city", 64) ?? "nyc",
    objective: optString(b.objective, "objective", 80) ?? "CONVERSIONS",
    dailyBudgetCents: reqInt(b.dailyBudgetCents, "dailyBudgetCents", 100, 10_000_000),
    destinationUrl: validatePublicHttpsUrl(b.destinationUrl, "destinationUrl"),
    adCopy: reqString(b.adCopy, "adCopy", 2000),
    accountId: optString(b.accountId, "accountId", 128),
    idempotencyKey: optString(b.idempotencyKey, "idempotencyKey", 200),
    tier: optTier(b.tier, "tier"),
  };
}

export interface ParsedAdsConversion {
  platform: AdPlatform;
  eventName: string;
  valueCents: number;
  eventId: string;
  contactHash?: string;
  accountId?: string;
}

export function parseAdsConversion(raw: unknown): ParsedAdsConversion {
  const b = asRecord(raw);
  return {
    platform: reqEnum(b.platform, "platform", AD_PLATFORMS),
    eventName: reqString(b.eventName, "eventName", 120),
    valueCents: optInt(b.valueCents, "valueCents", 0, 100_000_000) ?? 0,
    eventId: reqString(b.eventId, "eventId", 200),
    contactHash: optString(b.contactHash, "contactHash", 256),
    accountId: optString(b.accountId, "accountId", 128),
  };
}
