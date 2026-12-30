import { parseCloudJson } from "@thenetwork/core/svc/cloud";
import { publicAppId, toAppId } from "../../core/src/types.ts";
import { setTimeout as waitForMs } from "node:timers/promises";
// The public API that the four sites call at same-origin /api/* (platform plan 3.3, option A).
// Responses never name or reveal another app, and /api/auth/otp/start answers the same body, after
// at least the same time, whether or not the phone is known.
//
// Where the app and the client IP come from (founder decision 2026-10-08: each site is a Cloudflare
// Worker router in front of one shared backend):
//  - A request a site router signed (proxy.ts, PLATFORM_PROXY_SECRET, at most 60 s old): the signed
//    host picks the app and the signed IP is the client.
//  - Anything else: the Host header picks the app (production names only outside dev) and the socket
//    address is the client. A header a client sets never picks the app or the rate-limit bucket.
//
// Mount it in any serveHttp fetch:
//   const api = createPublicApi({ store, otp, turnstile });
//   serveHttp({ fetch: async (req, server) => (await api.fetch(req, server)) ?? new Response("not found", { status: 404 }) });
import { NETWORK_SITES, NETWORK_FRESH_PERSON_SITES, type CloudGrantAuthority } from "@thenetwork/core/svc/network-delegation";
import { initial as enrollmentInitial, signupAccountViewMatches, step as stepEnrollment } from "@thenetwork/core/rules/siteEnrollment";
import { calendarInvitePath } from "@thenetwork/core/rules/calendarInvite";
import { phoneChangeRetryAfterSeconds, signInAfterMove } from "@thenetwork/core/rules/phoneChange";
import { cloudJoinPrefillCanRead, fragmentAgeAccepted, fragmentNameMax } from "@thenetwork/core/rules/browserJoin";
import { callbackFailureCode, cloudIdentityTimesValid, cloudIssuedAtWithinSkew, cloudSessionStartedAt, failedCallbackReturnsToPage, liveBeforeDeadline, type CallbackPage } from "@thenetwork/core/rules/cloudSignIn";
import { completeCloudSignIn } from "../../core/src/vibe/cloudSignInShell.js";
import {
  type AuthorityCheck, type CloudResponse, canCheckGrantDelegation, canCheckGrantOwner, canFinishCloudCheck, cloudCachePublication,
  grantExpiresAt, grantResourceMatches, initial as authorityInitial, step as stepAuthority,
} from "@thenetwork/core/rules/cloudAuthority";
import { devLoopbackOrigin, isLoopbackHostname } from "../../core/src/dev-loopback.ts";
import { productionCloudDelegation } from "./cloud-delegation.ts";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { type AccountHooks, Accounts, type HomeInput, type MemberHookContext, parseHome, parseJoin, publicMembership, type UpdateMemberDomainsResult, type Who } from "./accounts.ts";
import { APPS, type AppId, type AppInfo, appForHost, DEFAULT_HOST_MAP, DEV_HOST_MAP, type DomainId, isCareerDomain, isDomainId, publicAppInfo, siteHosts, stagingSiteOrigins } from "./apps.ts";
import { DEFAULT_MEMBER_WORK_MODES, type MemberWorkModes } from "../../core/src/types.ts";
import { getTagNode, isKnownTagId, isProtectedCulturalFacet, maxActiveTagsPerMember, TAG_FACET_TO_SPEC } from "../../core/src/tags/ontology.ts";
import { devShortcutsAllowed, type Env } from "./env.ts";
import { devOtpCodeFromEnv, type OtpProvider, OtpService, type OtpLimits } from "./otp.ts";
import { maskPhone, normalizePhone } from "./phone.ts";
import { readCappedText } from "@thenetwork/core/body";
import { resolveConsent } from "./consent.ts";
import { verifyProxyHeaders } from "./proxy.ts";
import { SessionService, SESSION_TTL_MS, tokenHash, signupAccountView } from "./sessions.ts";
import type { PeopleStore } from "./store.ts";
import { DevTurnstileBypass, devTurnstileBypassFromEnv, type TurnstileVerifier } from "./turnstile.ts";
import type { PhotoService } from "./photos.ts";
import { PHOTO_PAGE_API, type PhotoPages } from "./photo-pages.ts";
import { PHOTO_UPLOAD_PATH, type PhotoUploadLinks } from "./photo-upload-link.ts";

type CloudStatus = "valid" | "invalid" | "unavailable";
const cloudResponse: Record<CloudStatus, CloudResponse> = { valid: "CloudAccepted", invalid: "CloudDenied", unavailable: "CloudUnavailable" };
function authorityStatus(check: AuthorityCheck): CloudStatus {
  if (check.phase === "AuthorityValid") return "valid";
  return check.phase === "AuthorityUnavailable" ? "unavailable" : "invalid";
}

export const INVALID_BIRTHDATE_MESSAGE = "Enter your birth date as year, month and day.";

function readJoinPrefill(input: unknown) {
  if (typeof input !== "object" || input === null) return;
  const firstName = "firstName" in input && typeof input.firstName === "string" ? input.firstName.slice(0, fragmentNameMax) : "";
  const ageText = "age" in input && typeof input.age === "string" ? input.age : "";
  const age = fragmentAgeAccepted(/^\d+$/.test(ageText), ageText.length, Number(ageText)) ? ageText : "";
  const viaAgent = "viaAgent" in input && input.viaAgent === true;
  if (firstName || age || viaAgent) return { firstName, age, viaAgent };
}

export type HomeHelpVenueRequest = { id: string; revision: number } & (
  { action: "submit"; address: string } | { action: "reveal" | "revoke" | "status" }
);
export type HomeHelpVenueAnswer = { address?: string } | { role: "requester" | "helper"; addressSaved: boolean };

export interface PublicApiOptions extends AccountHooks {
  store: PeopleStore;
  otp: OtpProvider;
  /** Cloud SSO transport override for isolated qualification; no provider calls are required by tests. */
  cloudAuthFetch?: typeof fetch;
  /** How long a positive Cloud validation is reused per session (default 60 s; 0 checks every request). */
  cloudValidationTtlMs?: number;
  /** Required outside PLATFORM_ENV=dev (createPublicApi throws without it). In dev, no token is asked for without it. */
  turnstile?: TurnstileVerifier;
  /** Host header -> app. Default: the production names; in dev also the local site ports. */
  hostMap?: Record<string, AppId>;
  /** App policy; defaults to APPS. The service passes the platform.apps rows. */
  apps?: Record<AppId, AppInfo>;
  /** Key for the keyed hashes (phones, IPs, OTP codes). Required outside dev (PLATFORM_HASH_KEY). */
  hashKey?: string;
  /** Key for the stored session token hashes. Required outside dev (PLATFORM_SESSION_SECRET). */
  sessionSecret?: string;
  /** The secret the site routers sign the client IP and host with (PLATFORM_PROXY_SECRET). Without it nothing a header says is trusted. */
  proxySecret?: string;
  now?: () => number;
  env?: Env;
  /** Behind the dev site proxy (apps/site/dev.ts), which rewrites Host: read X-Forwarded-Host instead. Dev only (refused elsewhere). */
  trustForwardedHost?: boolean;
  /** The client IP (overrides the rules above; tests). */
  ipOf?: (req: Request, peer?: string) => string;
  /** The minimum time for /api/auth/otp/start and /api/auth/otp/verify answers (default 700 ms and 300 ms). */
  minStartMs?: number;
  minVerifyMs?: number;
  otpLimits?: Partial<OtpLimits>;
  /** Private member photos (photos.ts): /api/photos/*. Without it those paths answer 404. */
  photos?: PhotoService;
  photoLinks?: PhotoUploadLinks;
  photoPages?: PhotoPages;
  /** Private home-help address for the current approved revision. Use the verified app session only. */
  homeHelpVenue?: (app: AppInfo, who: Who, input: HomeHelpVenueRequest) => Promise<HomeHelpVenueAnswer | undefined>;
  calendarInvite?: (app: AppInfo, code: string) => Promise<Response>;
  /**
   * The member's availability for GET /api/me, read from the member record the Network uses (a pause or
   * busy window set by text or by the agent, and quiet hours). It is not the messaging consent: a STOP
   * shows in smsOptedIn, never here. Without it /api/me has no participation field.
   */
  participation?: (ctx: MemberHookContext) => Promise<MemberParticipation | null> | MemberParticipation | null;
  /** POST /api/me/resume: end the member's availability pause (never a STOP: messaging consent stays as it is). 404 without it. */
  onResume?: (ctx: MemberHookContext) => Promise<void> | void;
  /** Own current home, and an atomic correction. Neither changes messaging consent or membership. */
  home?: (ctx: MemberHookContext) => Promise<HomeInput | null>;
  onHome?: (ctx: MemberHookContext, input: HomeInput) => Promise<HomeInput | "runtime_change_unsupported" | null>;
  /** Canonical cross-brand domain enable/disable handler that provisions and pauses backing runtimes. */
  onManageDomains?: (ctx: {
    personId: string;
    e164: string;
    originBrand: AppId;
    source: "api";
    enable: DomainId[];
    disable: DomainId[];
  }) => Promise<UpdateMemberDomainsResult>;
  /** Self-serve employer work-email domain OTP verification for peon.biz (career). */
  onEmployerVerifyStart?: (
    ctx: MemberHookContext,
    input: { company: string; email: string; companyDomain?: string },
  ) => Promise<{ ok: true; challengeId: string; company: string; domain: string; expiresAt: number } | { ok: false; error: string }>;
  onEmployerVerifyConfirm?: (
    ctx: MemberHookContext,
    input: { email: string; code: string },
  ) => Promise<{ ok: true; company: string; domain: string; verifiedAt: number } | { ok: false; error: string }>;
  /** 1-tap connected sources (/connect: Google Gmail + Calendar OAuth vault & staged suggestions). */
  onListSources?: (ctx: { personId: string; app: AppId }) => Promise<{ sources: unknown[]; pendingBatches: unknown[] }>;
  onStartGoogleSource?: (
    ctx: { personId: string; e164: string; app: AppId; siteOrigin: string },
    input: { capabilities?: string[]; syncMode?: string; returnPath?: string },
  ) => Promise<{ ok: true; source: unknown; url: string } | { ok: false; error: "google_connect_unavailable" | "invalid" }>;
  onCompleteGoogleSource?: (
    ctx: { personId: string; e164: string; app: AppId },
    input: { connectionId?: string; timezone?: string },
  ) => Promise<
    | { ok: true; status: "connected"; source: unknown; batchId: string | null; suggestionCount: number; scanError?: string }
    | { ok: false; error: "invalid" | "not_connected" }
  >;
  onSyncGoogleSource?: (
    ctx: { personId: string; e164: string; app: AppId },
    input: { connectionId?: string; timezone?: string },
  ) => Promise<
    | { ok: true; status: "connected"; source: unknown; batchId: string | null; suggestionCount: number; scanError?: string }
    | { ok: false; error: "invalid" | "not_connected" }
  >;
  onUpdateSourceSyncMode?: (ctx: { personId: string; sourceId: string }, syncMode: string) => Promise<unknown | null>;
  onDisconnectSource?: (ctx: { personId: string; e164: string; sourceId: string }) => Promise<boolean>;
  /** Stripe Identity verification start (POST /api/verify/identity/start, authenticated via web_sessions). */
  onStartIdentityVerification?: (
    req: Request,
    ctx: { personId: string; appId: AppId; memberId?: string },
  ) => Promise<Response>;
  onGetSuggestionBatch?: (ctx: { personId: string; app: AppId; batchId: string }) => Promise<unknown | null>;
  onDecideSuggestionBatch?: (
    ctx: { personId: string; app: AppId; batchId: string },
    input: { revision: number; decisions: Array<{ suggestionId: string; action: "accept" | "reject"; editedValue?: string; scope?: "agent_private" | "matchable" }> },
  ) => Promise<{ ok: true; accepted: string[]; rejected: string[] } | { ok: false; error: "not_found" | "conflict" | "invalid" }>;
  /** GET /api/demo: a synthetic, scrubbed replay for the landing page. 404 without it. */
  demo?: (app: AppId) => unknown | Promise<unknown>;
  log?: (s: string) => void;
}

import type { MemberParticipation } from "./public-types.ts";
export type { MemberParticipation } from "./public-types.ts";

/** What serveHttp passes as the second fetch argument: the socket address of the request. */
export interface PeerInfo { requestIP(req: Request): { address: string } | null }

export interface PublicApi {
  authenticatedSiteSession(app: AppId, req: Request, browserCookieName?: string): Promise<Awaited<ReturnType<SessionService["authenticate"]>> | "unavailable">;
  /** Internal MCP continuation; request ID is server-generated and browser-bound by the OAuth owner. */
  beginCloudOAuth(app: AppId, requestId: string): Promise<{url:string;setCookie:string}|undefined>;
  cloudAuthorityRequired(app: AppId): boolean;
  cloudGrantAuthority(app: AppId, req: Request, resource: string): Promise<CloudGrantAuthority | "unavailable" | undefined>;
  validateCloudGrant(grant: { app: AppId; resource: string; phoneKey: string; personId: string | null; cloudAuthority?: CloudGrantAuthority | null }): Promise<"valid" | "invalid" | "unavailable">;
  /** The answer for an /api/* request, or undefined for any other path. Pass the HTTP server for the socket address. */
  fetch(req: Request, server?: PeerInfo): Promise<Response | undefined>;
  accounts: Accounts;
  otp: OtpService;
  sessions: SessionService;
}

class CloudAuthUnavailableError extends Error {}

const DEV_HASH_KEY = "dev-only-platform-hash-key";
const DEV_SESSION_SECRET = "dev-only-platform-session-secret";
/** The largest request body the API reads (every route takes a small JSON object). */
export const MAX_API_BODY_BYTES = 16 * 1024;

/** The text for a number that waits for staff review (it may have a new owner). It names nothing else. */
export const REVIEW_MESSAGE = "We need to check this number before it can be used here. Please try again later, or email us for help.";
/** Delete everything needs a code from a login in the last 10 minutes. */
export const REAUTH_MESSAGE = "For your safety, log in again with a new code, then delete everything.";
const REAUTH_CHANGE_MESSAGE = "For your safety, sign in again with your current number, then change your number.";

function filterVisiblePublicTags(raw: unknown, isAdult: boolean): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    if (typeof t !== "string" || !isKnownTagId(t) || seen.has(t)) continue;
    const node = getTagNode(t);
    if (!node || node.sensitive || node.adultSubstance || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) continue;
    if (!isAdult && (!node.teenAllowed || !node.allAgesSafe)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** Cookie header -> map. A malformed value (bad %-escape) is skipped, never thrown. */
export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim(), raw = part.slice(i + 1).trim();
    try { out.set(k, decodeURIComponent(raw)); } catch { /* not ours, or broken: ignore it */ }
  }
  return out;
}

export function createPublicApi(o: PublicApiOptions): PublicApi {
  const env = o.env ?? process.env;
  const dev = devShortcutsAllowed(env);
  devOtpCodeFromEnv(env);
  const bypassTurnstile = devTurnstileBypassFromEnv(env);
  const turnstile = bypassTurnstile ? new DevTurnstileBypass(env) : o.turnstile;
  const hashKey = o.hashKey ?? env.PLATFORM_HASH_KEY ?? (dev ? DEV_HASH_KEY : undefined);
  if (!hashKey) throw new Error("PLATFORM_HASH_KEY is required in production and outside PLATFORM_ENV=dev");
  const sessionSecret = o.sessionSecret || env.PLATFORM_SESSION_SECRET || (dev ? DEV_SESSION_SECRET : "");
  if (!sessionSecret) throw new Error("PLATFORM_SESSION_SECRET is required in production and outside PLATFORM_ENV=dev");
  if (!dev && sessionSecret === hashKey) throw new Error("PLATFORM_SESSION_SECRET must differ from PLATFORM_HASH_KEY outside PLATFORM_ENV=dev");
  if (o.trustForwardedHost && !dev) throw new Error("trustForwardedHost is for the dev site proxy only (PLATFORM_ENV=dev)");
  if (!turnstile && !dev) throw new Error("a Turnstile verifier is required outside PLATFORM_ENV=dev (TURNSTILE_SECRET_KEY)");
  const proxySecret = o.proxySecret ?? env.PLATFORM_PROXY_SECRET ?? undefined;
  const now = o.now ?? Date.now;
  const localOrigin = (raw: string | undefined) => {
    if (!raw) return undefined;
    const value = new URL(raw);
    if (value.protocol !== "http:" || !isLoopbackHostname(value.hostname) || value.href !== `${value.origin}/`) throw new Error("Cloud auth review requires an exact loopback site origin");
    return value.origin;
  };
  const cloudMode = env.NETWORK_CLOUD_AUTH_MODE || undefined;
  if (!cloudMode && [env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN, env.NETWORK_CLOUD_AUTH_API_ORIGIN, env.NETWORK_CLOUD_AUTH_SITE_ORIGIN, env.NETWORK_CLOUD_AUTH_SERVER_TOKEN].some(Boolean))
    throw new Error("Cloud auth settings need NETWORK_CLOUD_AUTH_MODE");
  const canonicalCloud = cloudMode === "production-v1";
  const ownPagesCloud = cloudMode === "own-pages-fresh-person-v1";
  const productionCloud = canonicalCloud || ownPagesCloud;
  const cloudRealm = ownPagesCloud ? "fresh-person-20261015" as const : "canonical" as const;
  const cloudSites = ownPagesCloud ? NETWORK_FRESH_PERSON_SITES : NETWORK_SITES;
  const cloudAuth = cloudMode ? (() => {
    if (ownPagesCloud) {
      const origins=stagingSiteOrigins(env);
      if (env.PLATFORM_ENV !== "staging" || env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN !== "https://cloud.eliza.app"
        || env.NETWORK_CLOUD_AUTH_API_ORIGIN !== "https://api.eliza.app" || (env.SERVICE_TURN_SECRET?.length ?? 0) < 32
        || env.NETWORK_CLOUD_AUTH_SITE_ORIGIN || Object.keys(origins).length !== Object.keys(NETWORK_FRESH_PERSON_SITES).length
        || Object.entries(NETWORK_FRESH_PERSON_SITES).some(([app,origin]) => origins[app as AppId] !== origin)) throw new Error("Cloud auth needs the exact existing fresh-person Pages realm");
      return { loginOrigin: "https://cloud.eliza.app", apiOrigin: "https://api.eliza.app", siteOrigin: NETWORK_FRESH_PERSON_SITES.ntwrk, serverToken: "" };
    }
    if (canonicalCloud) {
      if (env.PLATFORM_ENV !== "production" || env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN !== "https://cloud.eliza.app"
        || env.NETWORK_CLOUD_AUTH_API_ORIGIN !== "https://api.eliza.app" || (env.SERVICE_TURN_SECRET?.length ?? 0) < 32
        || env.NETWORK_CLOUD_AUTH_SITE_ORIGIN || Object.keys(stagingSiteOrigins(env)).length) throw new Error("Production Cloud auth needs the exact four-app production tuple and current service authority");
      return { loginOrigin: "https://cloud.eliza.app", apiOrigin: "https://api.eliza.app", siteOrigin: "https://ntwrk.party", serverToken: "" };
    }
    if (cloudMode !== "staging-local") throw new Error("Unknown Cloud auth mode");
    const devLoginOrigin = devLoopbackOrigin(env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN, env);
    const devApiOrigin = devLoopbackOrigin(env.NETWORK_CLOUD_AUTH_API_ORIGIN, env);
    if (!dev || (env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN !== "https://cloud-staging.eliza.app" && !devLoginOrigin)
      || (env.NETWORK_CLOUD_AUTH_API_ORIGIN !== "https://api-staging.eliza.app" && !devApiOrigin)
      || (env.NETWORK_CLOUD_AUTH_SERVER_TOKEN?.length ?? 0) < 32) throw new Error("Cloud site auth requires the approved staging/local tuple and server authority");
    const siteOrigin = localOrigin(env.NETWORK_CLOUD_AUTH_SITE_ORIGIN);
    if (!siteOrigin) throw new Error("Cloud auth review requires the configured loopback site origin");
    return {loginOrigin: devLoginOrigin ?? env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN!, apiOrigin: devApiOrigin ?? env.NETWORK_CLOUD_AUTH_API_ORIGIN!,
      siteOrigin, serverToken: env.NETWORK_CLOUD_AUTH_SERVER_TOKEN!};
  })() : undefined;
  const stageOrigins = stagingSiteOrigins(env);
  const apps = { ...(o.apps ?? APPS) };
  const hostMap = { ...(o.hostMap ?? (dev ? DEV_HOST_MAP : DEFAULT_HOST_MAP)) };
  for (const [id, origin] of Object.entries(stageOrigins)) {
    const app = id as AppId, host = new URL(origin).host;
    if (hostMap[host] && hostMap[host] !== app) throw new Error("staging authority conflicts with the app host map");
    for (const [key, owner] of Object.entries(hostMap)) if (owner === app) delete hostMap[key];
    hostMap[host] = app; apps[app] = { ...apps[app], domain: host };
  }
  const cloudApp = cloudAuth ? appForHost(new URL(cloudAuth.siteOrigin).host, hostMap) : undefined;
  if (cloudAuth && !productionCloud && !cloudApp) throw new Error("Cloud auth site must map to a canonical app");
  const cloudFor = (app: AppId) => cloudAuth && (productionCloud || cloudApp === app) ? { ...cloudAuth, siteOrigin: productionCloud ? cloudSites[app] : cloudAuth.siteOrigin } : undefined;
  const productionDelegation = productionCloud ? productionCloudDelegation({ realm: cloudRealm, secret: env.SERVICE_TURN_SECRET!, now, fetch: o.cloudAuthFetch, env }) : undefined;
  const log = o.log ?? (s => console.log(s));
  const accounts = new Accounts(o.store, {
    hashKey, now, apps: id => apps[id],
    hooks: {
      findInvitation: o.findInvitation, commitReferredJoin: o.commitReferredJoin,
      commitBrowserSignup: o.commitBrowserSignup, commitExistingBrowserBirth: o.commitExistingBrowserBirth,
      onJoin: o.onJoin, onProvisionExtraMembership: o.onProvisionExtraMembership,
      onPausePrimaryMembership: o.onPausePrimaryMembership,
      onJoinAttribution: o.onJoinAttribution, memberExists: o.memberExists,
      onStop: o.onStop, onForget: o.onForget, onEraseAccount: o.onEraseAccount,
      onExport: o.onExport, onAgeLowered: o.onAgeLowered, profileAges: o.profileAges,
      hasActiveSafetyHold: o.hasActiveSafetyHold,
    },
  });
  const otp = new OtpService(o.store, o.otp, { hashKey, now, limits: o.otpLimits, log });
  const sessions = new SessionService(o.store, { now, secret: sessionSecret, phoneHash: e164 => accounts.phoneHash(e164) });
  const cookieName = (app: AppId) => (dev ? `sid_${app}` : "__Host-sid");
  const cookie = (app: AppId, token: string, maxAge: number) =>
    `${cookieName(app)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${dev ? "" : "; Secure"}`;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });
  const pad = async (t0: number, min: number) => { const left = min - (performance.now() - t0); if (left > 0) await waitForMs(left); };

  /** The JSON object body, "too_large" over 16 KB, or undefined when it is not a JSON object. */
  async function body(req: Request): Promise<Record<string, unknown> | "too_large" | undefined> {
    try {
      const raw = await readCappedText(req, MAX_API_BODY_BYTES);
      if (raw === "too_large") return "too_large";
      const v = JSON.parse(raw);
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  // Cloud cookies are encrypted and authenticated (AES-256-GCM) with their own key, not the session-token
  // HMAC, and each carries its kind as associated data: a pending cookie is never accepted as an identity,
  // and the browser never sees the phone number or the Cloud ids inside.
  const sealKey = createHash("sha256").update(`cloud-seal:${sessionSecret}`).digest();
  type SealKind = "cloud-pending" | "cloud-identity" | "cloud-grant" | "cloud-join-prefill";
  const seal = (kind: SealKind, value: unknown) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", sealKey, iv);
    cipher.setAAD(Buffer.from(kind));
    const data = Buffer.concat([cipher.update(JSON.stringify({...(value as object), kind})), cipher.final(), cipher.getAuthTag()]);
    return `${iv.toString("base64url")}.${data.toString("base64url")}`;
  };
  const unseal = (kind: SealKind, value: string | undefined): Record<string, unknown> | null => {
    const [iv, data, extra] = (value ?? "").split(".");
    if (!iv || !data || extra) return null;
    try {
      const raw = Buffer.from(data, "base64url");
      if (raw.length < 17) return null;
      const decipher = createDecipheriv("aes-256-gcm", sealKey, Buffer.from(iv, "base64url"));
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const rawJson = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString();
      // Compare the grant envelope exactly as sealed, including its original app spelling.
      const parsed: unknown = kind === "cloud-grant" ? JSON.parse(rawJson) : parseCloudJson(rawJson);
      return parsed && typeof parsed === "object" && "kind" in parsed && parsed.kind === kind ? parsed : null;
    } catch { return null; }
  };
  const oauthReturnPath = (path: unknown): path is string => typeof path === "string" && path.length === "/oauth/cloud-return?rid=".length+22 && /^\/oauth\/cloud-return\?rid=[A-Za-z0-9_-]{22}$/.test(path);
  const sitePageReturnPath = (path: unknown): path is "/join" | "/phone" | "/lanes" | "/home-help" | "/connect" =>
    path === "/join" || path === "/phone" || path === "/lanes" || path === "/home-help" || path === "/connect";
  const cloudReturnPath = (path: unknown): path is string => sitePageReturnPath(path) || oauthReturnPath(path);
  const startCloudHandoff = async (app: AppId, returnPath: string, prefill?: ReturnType<typeof readJoinPrefill>) => {
    const cloud=cloudFor(app);if(!cloud || !cloudReturnPath(returnPath))return;
    const state=randomBytes(32).toString("hex"),verifier=randomBytes(32).toString("hex");
    const challenge=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier));
    const receipt = prefill ? randomBytes(16).toString("hex") : undefined;
    const value=seal("cloud-pending",{app,state,verifier,returnPath,until:now()+300_000,prefill,receipt});
    const authorize=new URL("/network/sign-in",cloud.loginOrigin);
    if(productionCloud){authorize.searchParams.set("app", publicAppId(app));authorize.searchParams.set("realm",cloudRealm);}else authorize.searchParams.set("networkSite",cloud.siteOrigin);
    authorize.searchParams.set("state",state);authorize.searchParams.set("challenge",Buffer.from(challenge).toString("hex"));
    const name=dev?`cloud_pending_${app}`:"__Secure-cloud_pending";
    return {url:authorize.href,receipt,setCookie:`${name}=${value}; Path=/api/auth/cloud; HttpOnly; SameSite=Lax; Max-Age=300${dev?"":"; Secure"}`};
  };
  function parseCloudIdentity(input: unknown) {
    if (typeof input !== "object" || input === null) return;
    const claims: Record<string, unknown> = { ...input };
    const { userId, organizationId, e164, expiresAt, stewardUserId, issuedAt } = claims;
    if (typeof userId !== "string" || !userId || typeof organizationId !== "string" || !organizationId
      || typeof e164 !== "string" || normalizePhone(e164) !== e164
      || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)
      || typeof stewardUserId !== "string" || !stewardUserId
      || typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)
      || !cloudIdentityTimesValid(issuedAt * 1000, expiresAt, now())) return;
    return { ...claims, e164, issuedAt, expiresAt };
  }
  const identityName = (app: AppId) => (dev ? `cloud_identity_${app}` : "__Host-cloud_identity");
  const identityCookie = (app: AppId, value: string, age: number) => `${identityName(app)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${dev ? "" : "; Secure"}`;
  const joinPrefillName = dev ? "cloud_join_prefill_career" : "__Secure-cloud_join_prefill";
  const joinPrefillCookie = (value: string, age: number) => `${joinPrefillName}=${value}; Path=/api/me; HttpOnly; SameSite=Strict; Max-Age=${age}${dev ? "" : "; Secure"}`;
  // Non-production can reuse positive validations for 60 seconds per session.
  const VALIDATION_TTL_MS = o.cloudValidationTtlMs ?? 60_000;
  const validated = new Map<string, number>();
  const validationRounds = new Map<string, { pending: number }>();
  function clearCloudValidation(sessionHash: string) {
    validated.delete(sessionHash);
    validationRounds.delete(sessionHash);
  }
  function publishCloudValidation(sessionHash: string, until: number) {
    if (validated.size > 10_000) validated.clear();
    validated.set(sessionHash, until);
  }
  async function cloudSessionStatus(app: AppId, jar: Map<string, string>, token: string): Promise<CloudStatus> {
    const cloud = cloudFor(app);
    if (!cloud) return authorityStatus(stepAuthority(authorityInitial, {type: "useLocalSession", cloudToken: token.startsWith("cloud.")}));
    const identity = unseal("cloud-identity", jar.get(identityName(app)));
    const sessionHash = tokenHash(token, sessionSecret);
    const bindingValid = !!identity && identity.app === app && identity.sessionHash === sessionHash;
    const expiresAt = identity?.expiresAt;
    const proofLive = bindingValid && typeof expiresAt === "number" && !(expiresAt <= now());
    const check = stepAuthority(authorityInitial, {
      type: "checkSiteProof", bindingValid, proofLive, productionCloud,
      cacheLive: proofLive && !productionCloud && (validated.get(sessionHash) ?? 0) > now(),
    });
    if (check.fromCache) return authorityStatus(check);
    if (!canFinishCloudCheck(check) || !identity || typeof expiresAt !== "number") {
      clearCloudValidation(sessionHash);
      return "invalid";
    }
    const round = productionCloud ? undefined : validationRounds.get(sessionHash) ?? { pending: 0 };
    if (round) {
      round.pending++;
      validationRounds.set(sessionHash, round);
    }
    const {kind: _kind, ...proof} = identity;
    try {
      const answer = cloudResponse[await validate(cloud, proof)];
      const at = now();
      const status = authorityStatus(stepAuthority(check, {type: "finishCloudCheck", answer, proofLive: expiresAt > at}));
      const publication = cloudCachePublication(productionCloud, status === "valid", !!round && validationRounds.get(sessionHash) === round);
      if (publication === "PublishCloudValidation") publishCloudValidation(sessionHash, at + VALIDATION_TTL_MS);
      else if (publication === "ClearCloudValidation") clearCloudValidation(sessionHash);
      return status;
    } finally {
      if (round && --round.pending === 0 && validationRounds.get(sessionHash) === round) validationRounds.delete(sessionHash);
    }
  }
  async function validate(cloud: NonNullable<typeof cloudAuth>, identity: Record<string, unknown>): Promise<CloudStatus> {
    if (productionDelegation) return productionDelegation.validate(identity.app as AppId, identity);
    try {
      const response = await (o.cloudAuthFetch ?? fetch)(new Request(`${cloud.apiOrigin}/api/auth/sso-bridge/network-validate`, {
        method: "POST", headers: {"content-type": "application/json", origin: cloud.siteOrigin, authorization: `Bearer ${cloud.serverToken}`},
        body: JSON.stringify(identity), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
      }));
      if (response.redirected || response.status === 429 || response.status >= 500 || response.status === 404) return "unavailable";
      if (!response.ok) {
        // Only the owner's explicit proof denial revokes a session. Authority/configuration failures stay unavailable.
        const failure = await response.json() as {ok?: unknown; code?: unknown};
        return response.status === 403 && failure.ok === false && failure.code === undefined ? "invalid" : "unavailable";
      }
      return (await response.json() as {ok?: unknown}).ok === true ? "valid" : "unavailable";
    } catch { return "unavailable"; }
  }

  const sameSiteRequest = (req: Request, appId: AppId): boolean => {
    if (req.headers.get("sec-fetch-site") === "cross-site") return false;
    const origin = req.headers.get("origin");
    if (!origin) return true;
    // A site is https; plain http is a loopback dev host only.
    const u = URL.canParse(origin) ? new URL(origin) : undefined;
    const originHost = u && (u.protocol === "https:" || (dev && u.protocol === "http:" && isLoopbackHostname(u.hostname))) ? u.host : undefined;
    return appForHost(originHost, hostMap) === appId;
  };

  async function handle(req: Request, url: URL, peer?: string): Promise<Response> {
    // A request signed by a site router: its host and client IP. Otherwise our own Host and the socket.
    const signed = await verifyProxyHeaders(req, proxySecret, Math.floor(now() / 1000));
    const host = signed?.host ?? (o.trustForwardedHost ? req.headers.get("x-forwarded-host") : null) ?? req.headers.get("host") ?? url.host;
    const ip = o.ipOf ? o.ipOf(req, peer) : signed?.ip || peer || "unknown";
    const appId = appForHost(host, hostMap);
    if (!appId) return json(404, { ok: false, error: "unknown_app" });
    const app = apps[appId];
    const cookies = parseCookies(req.headers.get("cookie"));
    const auth = async () => {
      const token = cookies.get(cookieName(appId));
      if (!token) return undefined;
      // Check the original cookie's proof before SessionService can rotate it.
      const status = await cloudSessionStatus(appId, cookies, token);
      if (status === "unavailable") throw new CloudAuthUnavailableError();
      if (status === "invalid") { await sessions.revoke(token); return undefined; }
      return sessions.authenticate(appId, token);
    };
    const rotatedCookies = (response: Response, a: NonNullable<Awaited<ReturnType<typeof auth>>>) => {
      if (!a.rotated) return;
      const age = Math.max(0, Math.floor((a.session.expiresAt - now()) / 1000));
      response.headers.append("set-cookie", cookie(appId, a.token, age));
    };
    const post = req.method === "POST";
    const del = req.method === "DELETE";
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    const isDeleteSourcePath = del && /^\/api\/sources\/[^/]+$/.test(normalizedPath);
    if (!post && req.method !== "GET" && !isDeleteSourcePath) return json(405, { ok: false, error: "method" });
    if (isDeleteSourcePath && !sameSiteRequest(req, appId)) return json(403, { ok: false, error: "origin" });
    if (!post && url.pathname === calendarInvitePath && o.calendarInvite) {
      return o.calendarInvite(app, url.searchParams.get("code") ?? "");
    }
    const photoPath = url.pathname.replace(/\/+$/, "");
    if (photoPath.startsWith(PHOTO_PAGE_API)) {
      if (!o.photoPages) return json(404, { ok: false, error: "not_found" });
      if (post) {
        if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json(415, { ok: false, error: "json_required" });
        if (!sameSiteRequest(req, appId)) return json(403, { ok: false, error: "origin" });
      }
      return o.photoPages.route(req, photoPath, appId);
    }
    if (o.photoLinks && photoPath === PHOTO_UPLOAD_PATH && !post) return o.photoLinks.status(req, appId);
    if (o.photoLinks && photoPath === PHOTO_UPLOAD_PATH && post) {
      if (!sameSiteRequest(req, appId)) return json(403, { ok: false, error: "origin" });
      return o.photoLinks.redeem(req, appId);
    }
    if (o.photos && (photoPath === "/api/photos" || photoPath.startsWith("/api/photos/"))) {
      // The upload is raw image bytes, not JSON: the same cross-site checks, and an image or JSON type only.
      if (post) {
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (!(photoPath === "/api/photos" ? ct.startsWith("image/") : ct.startsWith("application/json"))) return json(415, { ok: false, error: "json_required" });
        if (!sameSiteRequest(req, appId)) return json(403, { ok: false, error: "origin" });
      }
      let authenticated: Awaited<ReturnType<typeof auth>>;
      const response = (await o.photos.route(req, photoPath, appId, async () => {
        authenticated = await auth();
        return authenticated ? authenticated.session.personId : "unauthorized";
      }))!;
      if (authenticated) rotatedCookies(response, authenticated);
      return response;
    }
    if (post) {
      // CSRF: JSON only (a cross-site form cannot send it without CORS), a cross-site Origin or fetch is refused.
      if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json(415, { ok: false, error: "json_required" });
      if (!sameSiteRequest(req, appId)) return json(403, { ok: false, error: "origin" });
    }
    const parsed = post ? await body(req) : {};
    if (parsed === "too_large") return json(413, { ok: false, error: "too_large" });
    const b = parsed ?? {};
    const explicit = post ? b.app : url.searchParams.get("app");
    if (explicit !== undefined && explicit !== null && explicit !== appId) return json(400, { ok: false, error: "app_mismatch" });

    const path = url.pathname.replace(/\/+$/, "");
    const withSession = async (fn: (who: Who, a: NonNullable<Awaited<ReturnType<typeof auth>>>) => Promise<Response>): Promise<Response> => {
      const a = await auth();
      if (!a) return json(401, { ok: false, error: "unauthorized" });
      const res = await fn({ e164: a.session.e164, personId: a.session.personId, session: a.session.tokenHash }, a);
      if (!res.headers.has("set-cookie")) rotatedCookies(res, a);
      return res;
    };

    const cloud = cloudFor(appId);
    const pendingName = dev ? `cloud_pending_${appId}` : "__Secure-cloud_pending";
    const pendingCookie = (value: string, age: number) => `${pendingName}=${value}; Path=/api/auth/cloud; HttpOnly; SameSite=Lax; Max-Age=${age}${dev ? "" : "; Secure"}`;
    switch (`${req.method} ${path}`) {
      case "GET /api/auth/mode":
        return json(200, {mode: cloud ? "cloud" : "otp"});
      case "POST /api/auth/cloud/start": {
        if (!cloud) return json(404, {ok: false, error: "not_found"});
        const returnPath = b.returnPath === "/join.html" ? "/join" : sitePageReturnPath(b.returnPath) ? b.returnPath : null;
        if (!returnPath) return json(400, {ok: false, error: "invalid"});
        const handoff=await startCloudHandoff(appId,returnPath,appId === "career" && returnPath === "/join" ? readJoinPrefill(b.prefill) : undefined);
        if(!handoff)return json(404,{ok:false,error:"not_found"});
        return json(200,{url:handoff.url,receipt:handoff.receipt},{"set-cookie":handoff.setCookie});
      }
      case "GET /api/auth/cloud/callback": {
        if (!cloud) return json(404, {ok: false, error: "not_found"});
        const pending = unseal("cloud-pending", cookies.get(pendingName));
        const pendingPath = pending?.app === appId ? pending.returnPath : undefined;
        const failurePage: CallbackPage = pendingPath === "/phone" || pendingPath === "/lanes" || pendingPath === "/connect" ? "PhoneReturn" : pendingPath === "/home-help" ? "HomeHelpReturn"
          : pendingPath === "/join" ? "JoinReturn" : oauthReturnPath(pendingPath) ? "ConnectorReturn" : "NoReturn";
        const reject = (status: number) => failedCallbackReturnsToPage(failurePage)
          ? new Response(null, {status: 303, headers: {location: `${pendingPath}?error=${callbackFailureCode(status)}`,
            "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": pendingCookie("", 0)}})
          : json(status, {ok: false, error: "cloud_auth_unavailable"}, {"set-cookie": pendingCookie("", 0)});
        const verifier = pending?.verifier;
        const returnPath = pending?.returnPath;
        const code = url.searchParams.get("code");
        const bound = pending?.app === appId && pending.state === url.searchParams.get("state") && typeof verifier === "string";
        const allowedReturnPath = cloudReturnPath(returnPath);
        const handoff = allowedReturnPath && typeof verifier === "string" && code ? { verifier, code, returnPath } : undefined;
        try {
          const result = await completeCloudSignIn({
            bindingValid: bound && allowedReturnPath,
            pendingLive: bound && typeof pending.until === "number" && liveBeforeDeadline(now(), pending.until),
            codeWellFormed: !!code && /^enso_[0-9a-f]{64}$/.test(code),
          }, handoff, {
            exchange: async ({ code, verifier }) => {
              if (productionDelegation) {
                const delegated = await productionDelegation.exchange(appId, code, verifier);
                if (!delegated) return { accepted: false };
                const { proof: _proof, ...identity } = delegated;
                return { accepted: true, claims: { ...delegated, identity } };
              }
              const response = await (o.cloudAuthFetch ?? fetch)(new Request(`${cloud.apiOrigin}/api/auth/sso-bridge/network-exchange`, {
                method: "POST", headers: {"content-type": "application/json", origin: cloud.siteOrigin, authorization: `Bearer ${cloud.serverToken}`},
                body: JSON.stringify({code, codeVerifier: verifier}), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
              }));
              if (!response.ok || response.redirected) return { accepted: false };
              return { accepted: true, claims: await response.json() };
            },
            parseIdentity: parseCloudIdentity,
            phoneAllowed: async e164 => !(await accounts.held(e164) || await accounts.banned(e164) || await o.store.isSuppressed(accounts.phoneHash(e164))),
            endPreviousSession: () => sessions.revoke(cookies.get(cookieName(appId))),
            recordPhoneSeen: e164 => accounts.seen(e164),
            findPersonId: async e164 => (await accounts.personFor(e164))?.id ?? null,
            createSession: (identity, personId) => sessions.create(
              appId, identity.e164, personId, null, cloudSessionStartedAt(identity.issuedAt * 1000, now()), identity.expiresAt, true,
            ),
          });
          if (result.status !== 303) return reject(result.status);
          const { identity, session: { token, session } } = result;
          const age = Math.max(0, Math.floor((session.expiresAt-now())/1000));
          const sessionHash = tokenHash(token, sessionSecret);
          if (!productionCloud) publishCloudValidation(sessionHash, now() + VALIDATION_TTL_MS);
          const delegatedIdentity = seal("cloud-identity", {...identity, app: appId, sessionHash});
          const responseHeaders = new Headers({location: result.returnPath, "cache-control": "no-store", "referrer-policy": "no-referrer"});
          responseHeaders.append("set-cookie", pendingCookie("", 0));
          responseHeaders.append("set-cookie", cookie(appId, token, age));
          responseHeaders.append("set-cookie", identityCookie(appId, delegatedIdentity, age));
          if (appId === "career" && result.returnPath === "/join" && typeof pending?.receipt === "string" && typeof pending.until === "number") {
            const prefill = readJoinPrefill(pending.prefill);
            const until = Math.min(pending.until, session.expiresAt);
            const at = now();
            if (prefill && liveBeforeDeadline(at, until)) {
              const value = seal("cloud-join-prefill", { app: appId, sessionHash, receipt: pending.receipt, until, prefill });
              responseHeaders.append("set-cookie", joinPrefillCookie(value, Math.ceil((until - at) / 1000)));
            }
          }
          return new Response(null, {status: 303, headers: responseHeaders});
        } catch { return reject(503); }
      }
      case "GET /api/app":
        return json(200, publicAppInfo(app));

      case "GET /api/demo": {
        const demo = o.demo && (await o.demo(appId));
        return demo ? json(200, demo, { "cache-control": "public, max-age=300" }) : json(404, { ok: false, error: "not_found" });
      }

      case "POST /api/auth/otp/start": {
        if (cloud) return json(409, {ok: false, error: "cloud_auth_required"});
        const t0 = performance.now();
        try {
          const e164 = normalizePhone(b.phone);
          if (!e164) return json(400, { ok: false, error: "invalid_phone" });
          if (turnstile && !(await turnstile.verify(typeof b.turnstileToken === "string" ? b.turnstileToken : undefined, ip, dev ? undefined : siteHosts(appId, env), dev ? undefined : "otp_start"))) {
            return json(400, { ok: false, error: "turnstile" });
          }
          const r = await otp.start(app, e164, ip, await accounts.banned(e164));
          if (!r.ok) return json(429, { ok: false, error: "rate_limited" }, { "retry-after": String(Math.ceil(r.retryAfterMs / 1000)) });
          return json(200, { ok: true });
        } finally {
          await pad(t0, o.minStartMs ?? 700);
        }
      }

      case "POST /api/auth/otp/verify": {
        if (cloud) return json(409, {ok: false, error: "cloud_auth_required"});
        const t0 = performance.now();
        try {
          const e164 = normalizePhone(b.phone);
          const code = typeof b.code === "string" ? b.code.trim() : "";
          if (!e164 || !(await otp.verify(appId, e164, code, ip))) return json(400, { ok: false, error: "invalid_code" });
          // A code sent before the ban gives no session after it.
          if (await accounts.banned(e164)) return json(400, { ok: false, error: "invalid_code" });
          // A new session at every login (the old cookie on this request is revoked: no fixation).
          await sessions.revoke(cookies.get(cookieName(appId)));
          // A number not seen for 12 months goes on hold: the session gets no person until staff decide.
          await accounts.seen(e164);
          const person = await accounts.personFor(e164);
          const { token } = await sessions.create(appId, e164, person?.id ?? null);
          return json(200, { ok: true }, { "set-cookie": cookie(appId, token, SESSION_TTL_MS / 1000) });
        } finally {
          await pad(t0, o.minVerifyMs ?? 300);
        }
      }

      case "POST /api/auth/logout": {
        await sessions.revoke(cookies.get(cookieName(appId)));
        const response = json(200, { ok: true }, { "set-cookie": cookie(appId, "", 0) });
        response.headers.append("set-cookie", identityCookie(appId, "", 0));
        return response;
      }

      case "POST /api/home-help/venue": {
        const venue = o.homeHelpVenue;
        if (!venue) return json(404, { ok: false, error: "not_found" });
        return withSession(async who => {
          const { action, id, revision, address } = b;
          if ((action !== "submit" && action !== "reveal" && action !== "revoke" && action !== "status")
            || typeof id !== "string" || id.length === 0 || id.length > 36
            || typeof revision !== "number" || !Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647
            || ("app" in b && b.app !== appId)
            || Object.keys(b).some(key => key !== "action" && key !== "id" && key !== "revision" && key !== "app" && !(key === "address" && action === "submit"))) {
            return json(400, { ok: false, error: "invalid" });
          }
          let input: HomeHelpVenueRequest;
          if (action === "submit") {
            if (typeof address !== "string") return json(400, { ok: false, error: "invalid" });
            input = { action, id, revision, address };
          } else input = { action, id, revision };
          try {
            const result = await venue(app, who, input);
            return result ? json(200, { ok: true, ...result }) : json(409, { ok: false, error: "home_help_venue_unavailable" });
          } catch {
            return json(503, { ok: false, error: "home_help_venue_unavailable" });
          }
        });
      }

      case "GET /api/me":
        return withSession(async (who, authenticated) => {
          const c = await accounts.canJoin(app, who);
          const currentPerson = c.person?.id ?? null;
          if (c.reason !== "review" && who.personId !== null && who.personId !== currentPerson)
            return json(401, { ok: false, error: "unauthorized" });
          const live = c.reason === "member" && c.membership && c.person ? c.membership : undefined;
          const participation = live && o.participation ? await o.participation({ app, personId: live.personId, memberId: live.memberId, e164: who.e164 }) : null;
          const home = live && o.home && (who.personId === null || who.personId === live.personId)
            ? await o.home({ app, personId: live.personId, memberId: live.memberId, e164: who.e164 }) : null;
          const memberDomains = live && c.person && c.reason !== "review"
            ? await accounts.memberDomains(c.person.id, who.e164)
            : undefined;
          const receipt = req.headers.get("x-ntwrk-join-receipt");
          const carry = appId === "career" && receipt ? unseal("cloud-join-prefill", cookies.get(joinPrefillName)) : null;
          const receiptMatches = !!carry && receipt === carry.receipt;
          const joinPrefill = carry && typeof carry.until === "number" && cloudJoinPrefillCanRead(
            c.canJoin && carry.app === appId, receiptMatches, carry.sessionHash === authenticated.session.tokenHash, now(), carry.until,
          ) ? readJoinPrefill(carry.prefill) : undefined;
          const response = json(200, {
            app: appId, ...(c.reason !== "review" ? { signupView: signupAccountView(appId, accounts.phoneHash(who.e164), currentPerson) } : {}),
            phoneMasked: maskPhone(who.e164), membership: publicMembership(c.membership),
            smsOptedIn: c.reason !== "review" && await accounts.optedIn(appId, who.e164),
            canJoin: c.canJoin, ...(c.reason && c.reason !== "member" ? { reason: c.reason } : {}),
            ...(participation ? { participation } : {}),
            ...(home ? { home } : {}),
            ...(memberDomains ? { enabledDomains: memberDomains.enabledDomains, availableDomains: memberDomains.availableDomains } : {}),
            ...(joinPrefill ? { joinPrefill } : {}),
          });
          if (receiptMatches) {
            response.headers.append("set-cookie", joinPrefillCookie("", 0));
            rotatedCookies(response, authenticated);
          }
          return response;
        });

      case "GET /api/me/domains":
        return withSession(async who => {
          const phoneHeld = await accounts.held(who.e164);
          const person = phoneHeld ? undefined : await accounts.personFor(who.e164);
          const banned = await accounts.banned(who.e164, person);
          if (!phoneHeld && !banned && who.personId !== null && who.personId !== (person?.id ?? null)) {
            return json(401, { ok: false, error: "unauthorized" });
          }
          const safetyHeld = person ? await accounts.hasActiveSafetyHoldOrQuarantine(person.id) : false;
          const suppressed = await o.store.isSuppressed(accounts.phoneHash(who.e164));
          const memberships = person ? await o.store.memberships(person.id) : [];
          const hasAccount = Boolean(person && memberships.some(m => m.state !== "removed" && m.state !== "invited"));
          const blockedAccount = phoneHeld || banned || safetyHeld || suppressed;
          if (blockedAccount) {
            return json(200, { ok: true, hasAccount, held: true, enabledDomains: [], availableDomains: [] });
          }
          if (!person || !hasAccount) {
            return json(200, { ok: true, hasAccount: false, held: false, enabledDomains: [], availableDomains: [] });
          }
          const { enabledDomains, availableDomains } = await accounts.memberDomains(person.id, who.e164);
          const minorSignal = await o.store.minorSignalOpen(person.id);
          const isAdult = !minorSignal && availableDomains.includes("career") && availableDomains.includes("love");
          const includeDetails = url.searchParams.get("details") === "1";
          const savedWorkModes = isAdult ? await o.store.getWorkModes(person.id) : undefined;
          const prefsHost = memberships.find(m => m.state !== "removed" && m.state !== "invited" && typeof m.profile?.lanesPreferences === "object" && m.profile.lanesPreferences !== null);
          const savedPrefs = prefsHost?.profile?.lanesPreferences as { exchangeEnabled?: unknown; publicTags?: unknown } | undefined;
          const filteredTags = filterVisiblePublicTags(savedPrefs?.publicTags, isAdult);
          const hasSavedExtended = Boolean(savedWorkModes || savedPrefs);
          if (!includeDetails && !hasSavedExtended) {
            return json(200, { ok: true, hasAccount: true, held: false, enabledDomains, availableDomains });
          }
          const workModes: MemberWorkModes | undefined = isAdult
            ? {
              jobsSeeking: savedWorkModes?.jobsSeeking ?? DEFAULT_MEMBER_WORK_MODES.jobsSeeking,
              jobsOffering: savedWorkModes?.jobsOffering ?? DEFAULT_MEMBER_WORK_MODES.jobsOffering,
              gigsSeeking: savedWorkModes?.gigsSeeking ?? DEFAULT_MEMBER_WORK_MODES.gigsSeeking,
              gigsOffering: savedWorkModes?.gigsOffering ?? DEFAULT_MEMBER_WORK_MODES.gigsOffering,
              cofounderOpen: savedWorkModes?.cofounderOpen ?? DEFAULT_MEMBER_WORK_MODES.cofounderOpen,
            }
            : undefined;
          const exchangeEnabled = isAdult ? savedPrefs?.exchangeEnabled === true : undefined;
          return json(200, {
            ok: true,
            hasAccount: true,
            held: false,
            enabledDomains,
            availableDomains,
            ...(isAdult ? { workModes, exchangeEnabled } : {}),
            tags: filteredTags,
          });
        });

      case "POST /api/me/domains":
        return withSession(async who => {
          const allowedKeys = new Set(["enable", "disable", "app", "workModes", "work_modes", "exchangeEnabled", "exchange_enabled", "tags"]);
          if (Object.keys(b).some(k => !allowedKeys.has(k))) return json(400, { ok: false, error: "invalid" });
          const rawWorkModes = b.workModes !== undefined ? b.workModes : b.work_modes;
          const rawExchangeEnabled = b.exchangeEnabled !== undefined ? b.exchangeEnabled : b.exchange_enabled;
          const rawTags = b.tags;
          const hasExtended = rawWorkModes !== undefined || rawExchangeEnabled !== undefined || rawTags !== undefined;
          if (b.enable === undefined && b.disable === undefined && !hasExtended) return json(400, { ok: false, error: "invalid" });
          const parseDomains = (v: unknown): DomainId[] | undefined => {
            if (v === undefined) return [];
            if (!Array.isArray(v) || v.some(x => !isDomainId(x))) return undefined;
            return [...new Set(v as DomainId[])];
          };
          const enable = parseDomains(b.enable);
          const disable = parseDomains(b.disable);
          if (!enable || !disable) return json(400, { ok: false, error: "invalid_domain" });
          const workModeKeys = new Set(["jobsSeeking", "jobsOffering", "gigsSeeking", "gigsOffering", "cofounderOpen"]);
          let parsedWorkModes: Partial<MemberWorkModes> | undefined;
          if (rawWorkModes !== undefined) {
            if (typeof rawWorkModes !== "object" || rawWorkModes === null || Array.isArray(rawWorkModes)) {
              return json(400, { ok: false, error: "invalid" });
            }
            const entries = Object.entries(rawWorkModes as Record<string, unknown>);
            if (entries.some(([k, v]) => !workModeKeys.has(k) || typeof v !== "boolean")) {
              return json(400, { ok: false, error: "invalid" });
            }
            parsedWorkModes = Object.fromEntries(entries) as Partial<MemberWorkModes>;
          }
          if (rawExchangeEnabled !== undefined && typeof rawExchangeEnabled !== "boolean") {
            return json(400, { ok: false, error: "invalid" });
          }
          let parsedTags: string[] | undefined;
          if (rawTags !== undefined) {
            if (!Array.isArray(rawTags) || rawTags.length > maxActiveTagsPerMember || rawTags.some(t => typeof t !== "string" || !isKnownTagId(t))) {
              return json(400, { ok: false, error: "invalid" });
            }
            parsedTags = [...new Set(rawTags as string[])];
          }
          const phoneHeld = await accounts.held(who.e164);
          const person = phoneHeld ? undefined : await accounts.personFor(who.e164);
          const banned = await accounts.banned(who.e164, person);
          const safetyHeld = person ? await accounts.hasActiveSafetyHoldOrQuarantine(person.id) : false;
          const suppressed = await o.store.isSuppressed(accounts.phoneHash(who.e164));
          const held = phoneHeld || safetyHeld || suppressed;
          if (held || banned) {
            const reason = banned ? "banned" : "held";
            return json(403, {
              ok: false,
              error: banned ? "domain_not_allowed" : "review",
              ...(held ? { message: REVIEW_MESSAGE } : {}),
              blocked: [...enable, ...disable].map(domain => ({ domain, reason })),
              enabledDomains: [],
              availableDomains: [],
            });
          }
          if (!person) return json(403, { ok: false, error: "not_member" });
          if (who.personId !== null && who.personId !== person.id) return json(401, { ok: false, error: "unauthorized" });
          if (resolveConsent(await o.store.lastConsent(who.e164, appId)) === "opted_out") {
            const stored = await accounts.memberDomains(person.id, who.e164);
            return json(403, { ok: false, error: "stopped", enabledDomains: stored.enabledDomains, availableDomains: stored.availableDomains });
          }
          const memberships = await o.store.memberships(person.id);
          const activeMemberships = memberships.filter(m => m.state !== "removed" && m.state !== "invited");
          if (activeMemberships.length === 0) return json(403, { ok: false, error: "not_member" });
          const beforeDomains = await accounts.memberDomains(person.id, who.e164);
          const minorSignalBefore = await o.store.minorSignalOpen(person.id);
          const isAdult = !minorSignalBefore && beforeDomains.availableDomains.includes("career") && beforeDomains.availableDomains.includes("love");
          if (!isAdult && (parsedWorkModes !== undefined || rawExchangeEnabled === true)) {
            return json(403, {
              ok: false,
              error: "domain_not_allowed",
              blocked: [{ domain: "career", reason: "minor_restricted" }],
              enabledDomains: beforeDomains.enabledDomains,
              availableDomains: beforeDomains.availableDomains,
            });
          }
          if (parsedTags !== undefined) {
            for (const tagId of parsedTags) {
              const node = getTagNode(tagId);
              if (!node || node.sensitive || node.adultSubstance || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) {
                return json(400, { ok: false, error: "invalid" });
              }
              if (!isAdult && (!node.teenAllowed || !node.allAgesSafe)) {
                return json(403, {
                  ok: false,
                  error: "domain_not_allowed",
                  blocked: [{ domain: "friendship", reason: "minor_restricted" }],
                  enabledDomains: beforeDomains.enabledDomains,
                  availableDomains: beforeDomains.availableDomains,
                });
              }
            }
          }
          const hasDomainChanges = enable.length > 0 || disable.length > 0;
          const result = hasDomainChanges
            ? (o.onManageDomains
              ? await o.onManageDomains({
                personId: person.id,
                e164: who.e164,
                originBrand: appId,
                source: "api",
                enable,
                disable,
              })
              : await o.store.withLock(`join:${who.e164}`, () => accounts.updateDomains({
                personId: person.id,
                e164: who.e164,
                enable,
                disable,
                originBrand: appId,
                source: "api",
              })))
            : {
              applied: { enabled: [] as DomainId[], disabled: [] as DomainId[] },
              blocked: [] as Array<{ domain: DomainId; reason: string }>,
              enabledDomains: beforeDomains.enabledDomains,
              availableDomains: beforeDomains.availableDomains,
            };
          if (result.blocked.length > 0 && result.applied.enabled.length === 0 && result.applied.disabled.length === 0) {
            const reviewBlocked = result.blocked.every(item => item.reason === "held");
            return json(403, {
              ok: false,
              error: reviewBlocked ? "review" : "domain_not_allowed",
              ...(reviewBlocked ? { message: REVIEW_MESSAGE } : {}),
              blocked: result.blocked,
              enabledDomains: result.enabledDomains,
              availableDomains: result.availableDomains,
            });
          }
          if (!hasExtended) {
            return json(200, {
              ok: true,
              enabledDomains: result.enabledDomains,
              availableDomains: result.availableDomains,
              blocked: result.blocked,
            });
          }
          const extendedResult = await o.store.withLock(`join:${who.e164}`, async () => {
            const lockedDomains = await accounts.memberDomains(person.id, who.e164);
            const lockedMinorSignal = await o.store.minorSignalOpen(person.id);
            const lockedIsAdult = !lockedMinorSignal && lockedDomains.availableDomains.includes("career") && lockedDomains.availableDomains.includes("love");
            if (!lockedIsAdult && (parsedWorkModes !== undefined || rawExchangeEnabled === true)) {
              return {
                blockedResponse: json(403, {
                  ok: false,
                  error: "domain_not_allowed",
                  blocked: [{ domain: "career", reason: "minor_restricted" }],
                  enabledDomains: lockedDomains.enabledDomains,
                  availableDomains: lockedDomains.availableDomains,
                }),
              };
            }
            if (!lockedIsAdult && parsedTags !== undefined) {
              for (const tagId of parsedTags) {
                const node = getTagNode(tagId);
                if (!node || !node.teenAllowed || !node.allAgesSafe) {
                  return {
                    blockedResponse: json(403, {
                      ok: false,
                      error: "domain_not_allowed",
                      blocked: [{ domain: "friendship", reason: "minor_restricted" }],
                      enabledDomains: lockedDomains.enabledDomains,
                      availableDomains: lockedDomains.availableDomains,
                    }),
                  };
                }
              }
            }
            let nextWorkModes: MemberWorkModes | undefined;
            if (lockedIsAdult) {
              const saved = parsedWorkModes
                ? await o.store.setWorkModes({ personId: person.id, modes: parsedWorkModes, at: now() })
                : await o.store.getWorkModes(person.id);
              nextWorkModes = {
                jobsSeeking: saved?.jobsSeeking ?? DEFAULT_MEMBER_WORK_MODES.jobsSeeking,
                jobsOffering: saved?.jobsOffering ?? DEFAULT_MEMBER_WORK_MODES.jobsOffering,
                gigsSeeking: saved?.gigsSeeking ?? DEFAULT_MEMBER_WORK_MODES.gigsSeeking,
                gigsOffering: saved?.gigsOffering ?? DEFAULT_MEMBER_WORK_MODES.gigsOffering,
                cofounderOpen: saved?.cofounderOpen ?? DEFAULT_MEMBER_WORK_MODES.cofounderOpen,
              };
            }
            const latestMemberships = await o.store.memberships(person.id);
            const hostMembership =
              latestMemberships.find(m => m.state !== "removed" && m.state !== "invited" && typeof m.profile?.lanesPreferences === "object" && m.profile.lanesPreferences !== null)
              ?? latestMemberships.find(m => m.app === "ntwrk" && m.state !== "removed" && m.state !== "invited")
              ?? latestMemberships.find(m => m.app === "friendship" && m.state !== "removed" && m.state !== "invited")
              ?? latestMemberships.find(m => m.state !== "removed" && m.state !== "invited");
            const prevPrefs = (hostMembership?.profile?.lanesPreferences ?? {}) as { exchangeEnabled?: unknown; publicTags?: unknown };
            const nextExchangeEnabled = lockedIsAdult
              ? (rawExchangeEnabled !== undefined ? rawExchangeEnabled : prevPrefs.exchangeEnabled === true)
              : false;
            const nextTags = parsedTags !== undefined
              ? parsedTags
              : filterVisiblePublicTags(prevPrefs.publicTags, lockedIsAdult);
            if (hostMembership && (rawExchangeEnabled !== undefined || parsedTags !== undefined)) {
              await o.store.putMembership({
                ...hostMembership,
                profile: {
                  ...hostMembership.profile,
                  lanesPreferences: {
                    ...(lockedIsAdult ? { exchangeEnabled: nextExchangeEnabled } : {}),
                    publicTags: nextTags,
                  },
                },
              });
            }
            return { lockedIsAdult, nextWorkModes, nextExchangeEnabled, nextTags };
          });
          if (extendedResult.blockedResponse) return extendedResult.blockedResponse;
          return json(200, {
            ok: true,
            enabledDomains: result.enabledDomains,
            availableDomains: result.availableDomains,
            blocked: result.blocked,
            ...(extendedResult.lockedIsAdult ? { workModes: extendedResult.nextWorkModes, exchangeEnabled: extendedResult.nextExchangeEnabled } : {}),
            tags: extendedResult.nextTags,
          });
        });

      case "POST /api/me/home":
        if (!o.onHome) return json(404, { ok: false, error: "not_found" });
        return withSession(async who => {
          const input = parseHome(b);
          if (!input) return json(400, { ok: false, error: "invalid" });
          const c = await accounts.canJoin(app, who);
          const live = c.reason === "member" && c.person && c.membership;
          if (!live || (who.personId !== null && who.personId !== live.personId) || !["active", "onboarding"].includes(live.state)) return json(403, { ok: false, error: "review" });
          const home = await o.onHome!({ app, personId: live.personId, memberId: live.memberId, e164: who.e164 }, input);
          if (home === "runtime_change_unsupported") return json(409, { ok: false, error: "home_runtime_conflict" });
          return home ? json(200, { ok: true, home }) : json(403, { ok: false, error: "review" });
        });

      case "POST /api/me/resume":
        // End an availability pause (set by text, by the agent or here). It is not START: a STOP stays a STOP.
        if (!o.onResume) return json(404, { ok: false, error: "not_found" });
        return withSession(async who => {
          const c = await accounts.canJoin(app, who);
          const live = c.reason === "member" && c.membership && c.person ? c.membership : undefined;
          if (!live) return json(c.reason === "review" ? 403 : 400, { ok: false, error: c.reason === "review" ? "review" : "not_member", ...(c.reason === "review" ? { message: REVIEW_MESSAGE } : {}) });
          await o.onResume!({ app, personId: live.personId, memberId: live.memberId, e164: who.e164 });
          return json(200, { ok: true });
        });

      case "POST /api/employer/verify/start":
        if (!o.onEmployerVerifyStart || !isCareerDomain(appId)) return json(404, { ok: false, error: "not_found" });
        return withSession(async who => {
          const company = typeof b.company === "string" ? b.company.trim() : "";
          const email = typeof b.email === "string" ? b.email.trim() : "";
          const companyDomain = typeof b.companyDomain === "string" && b.companyDomain.trim() ? b.companyDomain.trim() : undefined;
          if (!company || company.length > 80 || !email || email.length > 254 || (companyDomain && companyDomain.length > 253)) {
            return json(400, { ok: false, error: "invalid" });
          }
          const c = await accounts.canJoin(app, who);
          const live = c.reason === "member" && c.membership && c.person ? c.membership : undefined;
          if (!live || (who.personId !== null && who.personId !== live.personId) || live.state !== "active") {
            return json(c.reason === "review" ? 403 : 400, { ok: false, error: c.reason === "review" ? "review" : "not_member", ...(c.reason === "review" ? { message: REVIEW_MESSAGE } : {}) });
          }
          const r = await o.onEmployerVerifyStart!(
            { app, personId: live.personId, memberId: live.memberId, e164: who.e164 },
            { company, email, ...(companyDomain ? { companyDomain } : {}) },
          );
          if (!r.ok) {
            const status = r.error === "rate_limited" ? 429
              : r.error === "email_transport_unavailable" || r.error === "email_send_failed" ? 503
              : r.error === "adults_only" || r.error === "review" ? 403
              : r.error === "opt_in" || r.error === "not_ready" ? 409
              : 400;
            return json(status, { ok: false, error: r.error });
          }
          return json(200, r);
        });

      case "POST /api/employer/verify/confirm":
        if (!o.onEmployerVerifyConfirm || !isCareerDomain(appId)) return json(404, { ok: false, error: "not_found" });
        return withSession(async who => {
          const email = typeof b.email === "string" ? b.email.trim() : "";
          const code = typeof b.code === "string" ? b.code.trim() : "";
          if (!email || email.length > 254 || !/^\d{6}$/.test(code)) {
            return json(400, { ok: false, error: "invalid_code" });
          }
          const c = await accounts.canJoin(app, who);
          const live = c.reason === "member" && c.membership && c.person ? c.membership : undefined;
          if (!live || (who.personId !== null && who.personId !== live.personId) || live.state !== "active") {
            return json(c.reason === "review" ? 403 : 400, { ok: false, error: c.reason === "review" ? "review" : "not_member", ...(c.reason === "review" ? { message: REVIEW_MESSAGE } : {}) });
          }
          const r = await o.onEmployerVerifyConfirm!(
            { app, personId: live.personId, memberId: live.memberId, e164: who.e164 },
            { email, code },
          );
          if (!r.ok) {
            const status = r.error === "too_many_attempts" ? 429
              : r.error === "adults_only" || r.error === "review" ? 403
              : r.error === "opt_in" || r.error === "not_ready" ? 409
              : 400;
            return json(status, { ok: false, error: r.error });
          }
          return json(200, r);
        });

      case "POST /api/join":
        return withSession(async who => {
          // Updated forms bind the reviewed fields to the displayed account. Check before
          // recording age, creating a person or accepting consent; another tab may change cookies.
          const markerSupplied = b.signupView !== undefined;
          const personId = who.personId ?? (markerSupplied ? (await accounts.personFor(who.e164))?.id ?? null : null);
          const markerMatches = markerSupplied && b.signupView === signupAccountView(appId, accounts.phoneHash(who.e164), personId);
          const accountView = stepEnrollment(enrollmentInitial, {
            type: "checkAccountView",
            viewMatches: signupAccountViewMatches(markerSupplied, markerMatches),
          });
          if (accountView.phase === "AccountChanged")
            return json(409, { ok: false, error: "account_changed" });
          if (b.domains !== undefined && (!Array.isArray(b.domains) || b.domains.some(d => !isDomainId(d)))) {
            return json(400, { ok: false, error: "invalid_domain" });
          }
          const input = parseJoin(b);
          const enrollment = stepEnrollment(accountView, { type: "decodeProfile", decoded: input !== undefined });
          if (!input || enrollment.phase !== "AwaitingConsent") return json(400, { ok: false, error: "invalid" });
          const inviteToken = b.inviteToken === undefined || typeof b.inviteToken === "string" ? b.inviteToken : null;
          try {
            const r = await accounts.join(app, who, input, enrollment, inviteToken, typeof b.signupView === "string" ? b.signupView : undefined);
            if (!r.ok && r.error === "account_changed") return json(409, { ok: false, error: r.error });
            if (!r.ok) {
              const response = json(400, { ok: false, error: r.error, ...(r.error === "invite_only" ? { message: app.brand.inviteOnly } : r.error === "under_age" ? { message: app.brand.underAge } : r.error === "review" ? { message: REVIEW_MESSAGE } : r.error === "invalid_birthdate" ? { message: INVALID_BIRTHDATE_MESSAGE } : {}) });
              if ((r.error === "under_age" || r.sessionEnded) && who.personId === null) {
                response.headers.append("set-cookie", cookie(appId, "", 0));
                response.headers.append("set-cookie", identityCookie(appId, "", 0));
              }
              return response;
            }
            return json(200, { ok: true, membership: publicMembership(r.membership) });
          } catch (e) {
            log(`[platform] join failed on ${appId}: ${(e as Error).message}`);
            return json(500, { ok: false, error: "join_failed" });
          }
        });

      case "GET /api/me/export":
        return withSession(async who => (await accounts.held(who.e164) || await accounts.banned(who.e164)
          || (who.personId !== null && await o.store.isBanned(accounts.phoneHash(who.e164), who.personId)))
          ? json(403, { ok: false, error: "review", message: REVIEW_MESSAGE })
          : json(200, await accounts.exportApp(app, who), { "content-disposition": `attachment; filename="${appId}-export.json"` }));

      case "POST /api/me/stop":
        return withSession(async who => { await accounts.stop(app, who); return json(200, { ok: true }); });

      case "POST /api/me/phone/start": {
        const t0 = performance.now();
        try {
          return await withSession(async (who, a) => {
            const e164 = normalizePhone(b.phone);
            if (!e164) return json(400, { ok: false, error: "invalid_phone" });
            const otpRefusal: { waitMs?: number } = {};
            const r = await accounts.startNumberChange(app, who, e164, sessions.fresh(a.session), async () => {
              const sent = await otp.start(app, e164, ip, await accounts.banned(e164));
              if (!sent.ok) otpRefusal.waitMs = sent.retryAfterMs;
              return sent.ok;
            });
            if (!r.ok) {
              const status = r.error === "rate_limited" ? 429 : r.error === "review" || r.error === "reauth" ? 403 : 400;
              const message = r.error === "review" ? REVIEW_MESSAGE : r.error === "reauth" ? REAUTH_CHANGE_MESSAGE : undefined;
              const retry = r.error === "rate_limited"
                ? { "retry-after": String(phoneChangeRetryAfterSeconds(otpRefusal.waitMs === undefined, now(), otpRefusal.waitMs ?? 0)) } : undefined;
              return json(status, { ok: false, error: r.error, ...(message ? { message } : {}) }, retry);
            }
            return json(200, { ok: true });
          });
        } finally {
          await pad(t0, o.minStartMs ?? 700);
        }
      }

      case "POST /api/me/phone/confirm": {
        const t0 = performance.now();
        try {
          return await withSession(async who => {
            const code = typeof b.code === "string" ? b.code.trim() : "";
            if (!/^\d{4,10}$/.test(code)) return json(400, { ok: false, error: "invalid_code" });
            const r = await accounts.confirmNumberChange(who, (forApp, e164) => otp.verify(forApp, e164, code, ip));
            if (!r.ok) {
              const status = r.error === "review" ? 403 : r.error === "no_pending_change" || r.error === "number_in_use" ? 409 : r.error === "rate_limited" ? 429 : 400;
              return json(status, { ok: false, error: r.error, ...(r.error === "review" ? { message: REVIEW_MESSAGE } : {}) });
            }
            log(`[platform] number change confirmed on ${appId}`);
            if (signInAfterMove(!!cloud) === "CloudSignInAgain") {
              const response = json(200, { ok: true, phoneMasked: maskPhone(r.e164) }, { "set-cookie": cookie(appId, "", 0) });
              response.headers.append("set-cookie", identityCookie(appId, "", 0));
              return response;
            }
            const { token } = await sessions.create(appId, r.e164, r.personId);
            return json(200, { ok: true, phoneMasked: maskPhone(r.e164) }, { "set-cookie": cookie(appId, token, SESSION_TTL_MS / 1000) });
          });
        } finally {
          await pad(t0, o.minVerifyMs ?? 300);
        }
      }

      case "POST /api/me/delete":
        return withSession(async (who, a) => {
          if ((b.scope === "app" || b.scope === "all") && (await accounts.held(who.e164))) return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
          if (b.scope === "app") return await accounts.leave(app, who) ? json(200, { ok: true })
            : json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
          if (b.scope === "all") {
            // Step-up: a cookie from an older login cannot delete everything. A Cloud session starts at the Cloud
            // phone proof's issuedAt, so a new Cloud sign-in (the site's reauth path) is the fresh step-up there.
            if (!sessions.fresh(a.session)) return json(403, { ok: false, error: "reauth", message: REAUTH_MESSAGE });
            if (!await accounts.deleteAll(who)) return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
            const response = json(200, { ok: true }, { "set-cookie": cookie(appId, "", 0) });
            response.headers.append("set-cookie", identityCookie(appId, "", 0));
            return response;
          }
          return json(400, { ok: false, error: "invalid" });
        });
    }

    // 1-tap Connected Sources (/connect: Google Gmail + Calendar + staged profile suggestions)
    const resolveConnectedSourcesActor = async (who: Who) => {
      const phoneHeld = await accounts.held(who.e164);
      const person = phoneHeld ? undefined : await accounts.personFor(who.e164);
      const banned = await accounts.banned(who.e164, person);
      if (!phoneHeld && !banned && who.personId !== null && who.personId !== (person?.id ?? null)) {
        return { kind: "unauthorized" as const };
      }
      const safetyHeld = person ? await accounts.hasActiveSafetyHoldOrQuarantine(person.id) : false;
      const suppressed = await o.store.isSuppressed(accounts.phoneHash(who.e164));
      const memberships = person ? await o.store.memberships(person.id) : [];
      const hasAccount = Boolean(person && memberships.some(m => m.state !== "removed" && m.state !== "invited"));
      if (phoneHeld || banned || safetyHeld || suppressed) {
        return { kind: "held" as const, hasAccount };
      }
      if (!person || !hasAccount) {
        return { kind: "not_member" as const };
      }
      const { availableDomains } = await accounts.memberDomains(person.id, who.e164);
      const minorSignal = await o.store.minorSignalOpen(person.id);
      const isAdult = !minorSignal && availableDomains.includes("career") && availableDomains.includes("love");
      if (!isAdult) {
        return { kind: "under_age" as const };
      }
      const stopped = resolveConsent(await o.store.lastConsent(who.e164, appId)) === "opted_out";
      return { kind: "ok" as const, personId: person.id, stopped };
    };
    const siteOriginOf = (): string => {
      const proto = dev && isLoopbackHostname(url.hostname) ? url.protocol : "https:";
      return `${proto}//${host}`;
    };
    const decodePathId = (raw: string): string | null => {
      try { return decodeURIComponent(raw); } catch { return null; }
    };

    if (req.method === "GET" && path === "/api/sources") {
      if (!o.onListSources) return json(404, { ok: false, error: "not_found" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(200, { ok: true, hasAccount: actor.hasAccount, held: true, adultsOnly: false, sources: [], pendingBatches: [] });
        if (actor.kind === "not_member") return json(200, { ok: true, hasAccount: false, held: false, adultsOnly: false, sources: [], pendingBatches: [] });
        if (actor.kind === "under_age") return json(200, { ok: true, hasAccount: true, held: false, adultsOnly: true, sources: [], pendingBatches: [] });
        const listed = await o.onListSources!({ personId: actor.personId, app: appId });
        return json(200, { ok: true, hasAccount: true, held: false, adultsOnly: false, sources: listed.sources, pendingBatches: listed.pendingBatches });
      });
    }

    if (req.method === "POST" && path === "/api/sources/google/start") {
      if (!o.onStartGoogleSource) return json(404, { ok: false, error: "not_found" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        if (actor.stopped) return json(403, { ok: false, error: "stopped" });
        const capabilities = Array.isArray(b.capabilities) && b.capabilities.every(c => typeof c === "string")
          ? (b.capabilities as string[])
          : ["google.calendar.read", "google.gmail.triage"];
        const syncMode = typeof b.syncMode === "string" ? b.syncMode : "continuous_proposals";
        const returnPath = typeof b.returnPath === "string" ? b.returnPath : "/connect";
        const started = await o.onStartGoogleSource!(
          { personId: actor.personId, e164: who.e164, app: appId, siteOrigin: siteOriginOf() },
          { capabilities, syncMode, returnPath },
        );
        if (!started.ok) {
          return json(started.error === "google_connect_unavailable" ? 503 : 400, { ok: false, error: started.error });
        }
        return json(200, { ok: true, source: started.source, url: started.url });
      });
    }

    if (req.method === "POST" && (path === "/api/sources/google/complete" || path === "/api/sources/google/sync")) {
      const isComplete = path === "/api/sources/google/complete";
      const handler = isComplete ? o.onCompleteGoogleSource : o.onSyncGoogleSource;
      if (!handler) return json(404, { ok: false, error: "not_found" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        if (actor.stopped) return json(403, { ok: false, error: "stopped" });
        if (b.connectionId !== undefined && typeof b.connectionId !== "string") {
          return json(400, { ok: false, error: "invalid" });
        }
        if (b.timezone !== undefined && typeof b.timezone !== "string") {
          return json(400, { ok: false, error: "invalid" });
        }
        const connectionId = typeof b.connectionId === "string" && b.connectionId.trim() ? b.connectionId.trim() : undefined;
        const timezone = typeof b.timezone === "string" && b.timezone.trim() ? b.timezone.trim() : undefined;
        const res = await handler(
          { personId: actor.personId, e164: who.e164, app: appId },
          { ...(connectionId !== undefined ? { connectionId } : {}), ...(timezone !== undefined ? { timezone } : {}) },
        );
        if (!res.ok) {
          return json(res.error === "not_connected" ? 404 : 400, { ok: false, error: res.error });
        }
        return json(200, {
          ok: true,
          status: res.status,
          source: res.source,
          batchId: res.batchId,
          suggestionCount: res.suggestionCount,
          ...(res.scanError ? { scanError: res.scanError } : {}),
        });
      });
    }

    const syncModeMatch = req.method === "POST" ? /^\/api\/sources\/([^/]+)\/sync-mode$/.exec(path) : null;
    if (syncModeMatch) {
      if (!o.onUpdateSourceSyncMode) return json(404, { ok: false, error: "not_found" });
      const sourceId = decodePathId(syncModeMatch[1]!);
      if (!sourceId) return json(400, { ok: false, error: "invalid" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        if (actor.stopped) return json(403, { ok: false, error: "stopped" });
        if (typeof b.syncMode !== "string") return json(400, { ok: false, error: "invalid" });
        const updated = await o.onUpdateSourceSyncMode!({ personId: actor.personId, sourceId }, b.syncMode);
        if (!updated) return json(404, { ok: false, error: "not_found" });
        return json(200, { ok: true, source: updated });
      });
    }

    const deleteSourceMatch = isDeleteSourcePath ? /^\/api\/sources\/([^/]+)$/.exec(path) : null;
    if (deleteSourceMatch) {
      if (!o.onDisconnectSource) return json(404, { ok: false, error: "not_found" });
      const sourceId = decodePathId(deleteSourceMatch[1]!);
      if (!sourceId) return json(400, { ok: false, error: "invalid" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        const disconnected = await o.onDisconnectSource!({ personId: actor.personId, e164: who.e164, sourceId });
        if (!disconnected) return json(404, { ok: false, error: "not_found" });
        return json(200, { ok: true });
      });
    }

    if (req.method === "POST" && path === "/api/verify/identity/start") {
      if (!o.onStartIdentityVerification) return json(404, { ok: false, error: "not_found" });
      return withSession(async who => {
        const phoneHeld = await accounts.held(who.e164);
        const person = phoneHeld ? undefined : await accounts.personFor(who.e164);
        const banned = await accounts.banned(who.e164, person);
        const safetyHeld = person ? await accounts.hasActiveSafetyHoldOrQuarantine(person.id) : false;
        const suppressed = await o.store.isSuppressed(accounts.phoneHash(who.e164));
        if (phoneHeld || safetyHeld || suppressed || banned) {
          return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        }
        if (!person) return json(403, { ok: false, error: "not_member" });
        if (who.personId !== null && who.personId !== person.id) return json(401, { ok: false, error: "unauthorized" });
        const membership = await o.store.getMembership(person.id, appId);
        if (!membership || membership.state === "removed" || membership.state === "invited") {
          return json(403, { ok: false, error: "not_member" });
        }
        if (membership.review !== null) {
          return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        }
        if (resolveConsent(await o.store.lastConsent(who.e164, appId)) === "opted_out") {
          return json(403, { ok: false, error: "stopped" });
        }
        let normalizedReturnUrl: string | undefined;
        if (Object.hasOwn(b, "returnUrl") && b.returnUrl !== undefined) {
          if (typeof b.returnUrl !== "string") {
            return json(400, { ok: false, error: "invalid_return_url" });
          }
          const rawReturn = b.returnUrl.trim();
          let hasControl = false;
          for (let i = 0; i < rawReturn.length; i += 1) {
            const code = rawReturn.charCodeAt(i);
            if (code <= 0x1f || code === 0x7f) {
              hasControl = true;
              break;
            }
          }
          if (!rawReturn || hasControl) {
            return json(400, { ok: false, error: "invalid_return_url" });
          }
          const siteOrigin = siteOriginOf();
          const allowedOrigins = new Set<string>([
            siteOrigin,
            `https://${app.domain}`,
            `https://www.${app.domain}`,
          ]);
          let parsedReturn: URL;
          try {
            if (rawReturn.startsWith("/")) {
              if (rawReturn.startsWith("//") || rawReturn.includes("\\")) {
                return json(400, { ok: false, error: "invalid_return_url" });
              }
              parsedReturn = new URL(rawReturn, siteOrigin);
            } else {
              parsedReturn = new URL(rawReturn);
            }
          } catch {
            return json(400, { ok: false, error: "invalid_return_url" });
          }
          if (
            !allowedOrigins.has(parsedReturn.origin)
            || parsedReturn.username !== ""
            || parsedReturn.password !== ""
          ) {
            return json(400, { ok: false, error: "invalid_return_url" });
          }
          normalizedReturnUrl = parsedReturn.toString();
        }
        const forwardBody = normalizedReturnUrl !== undefined
          ? { ...b, returnUrl: normalizedReturnUrl }
          : b;
        const forwardHeaders = new Headers(req.headers);
        forwardHeaders.delete("content-length");
        const forwardReq = new Request(req.url, {
          method: "POST",
          headers: forwardHeaders,
          body: JSON.stringify(forwardBody),
        });
        return o.onStartIdentityVerification!(forwardReq, {
          personId: person.id,
          appId,
          ...(membership.memberId ? { memberId: membership.memberId } : {}),
        });
      });
    }

    const batchGetMatch = req.method === "GET" ? /^\/api\/profile-suggestions\/([^/]+)$/.exec(path) : null;
    if (batchGetMatch) {
      if (!o.onGetSuggestionBatch) return json(404, { ok: false, error: "not_found" });
      const batchId = decodePathId(batchGetMatch[1]!);
      if (!batchId) return json(400, { ok: false, error: "invalid" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        const batch = await o.onGetSuggestionBatch!({ personId: actor.personId, app: appId, batchId });
        if (!batch) return json(404, { ok: false, error: "not_found" });
        return json(200, { ok: true, batch });
      });
    }

    const batchDecideMatch = req.method === "POST" ? /^\/api\/profile-suggestions\/([^/]+)\/decide$/.exec(path) : null;
    if (batchDecideMatch) {
      if (!o.onDecideSuggestionBatch) return json(404, { ok: false, error: "not_found" });
      const batchId = decodePathId(batchDecideMatch[1]!);
      if (!batchId) return json(400, { ok: false, error: "invalid" });
      return withSession(async who => {
        const actor = await resolveConnectedSourcesActor(who);
        if (actor.kind === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
        if (actor.kind === "held") return json(403, { ok: false, error: "review", message: REVIEW_MESSAGE });
        if (actor.kind === "not_member") return json(403, { ok: false, error: "not_member" });
        if (actor.kind === "under_age") return json(403, { ok: false, error: "adults_only" });
        if (actor.stopped) return json(403, { ok: false, error: "stopped" });
        const revision = b.revision;
        const decisions = b.decisions;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || !Array.isArray(decisions) || !decisions.length || decisions.length > 50) {
          return json(400, { ok: false, error: "invalid" });
        }
        const parsedDecisions: Array<{ suggestionId: string; action: "accept" | "reject"; editedValue?: string; scope?: "agent_private" | "matchable" }> = [];
        for (const raw of decisions) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(400, { ok: false, error: "invalid" });
          const r = raw as Record<string, unknown>;
          if (typeof r.suggestionId !== "string" || (r.action !== "accept" && r.action !== "reject")) return json(400, { ok: false, error: "invalid" });
          if (r.editedValue !== undefined && typeof r.editedValue !== "string") return json(400, { ok: false, error: "invalid" });
          if (r.scope !== undefined && r.scope !== "agent_private" && r.scope !== "matchable") return json(400, { ok: false, error: "invalid" });
          parsedDecisions.push({
            suggestionId: r.suggestionId,
            action: r.action,
            ...(typeof r.editedValue === "string" ? { editedValue: r.editedValue } : {}),
            ...(r.scope === "agent_private" || r.scope === "matchable" ? { scope: r.scope } : {}),
          });
        }
        const decided = await o.onDecideSuggestionBatch!(
          { personId: actor.personId, app: appId, batchId },
          { revision, decisions: parsedDecisions },
        );
        if (!decided.ok) {
          const status = decided.error === "conflict" ? 409 : decided.error === "not_found" ? 404 : 400;
          return json(status, { ok: false, error: decided.error });
        }
        return json(200, { ok: true, accepted: decided.accepted, rejected: decided.rejected });
      });
    }

    return json(404, { ok: false, error: "not_found" });
  }

  return {
    accounts, otp, sessions,
    cloudAuthorityRequired: () => productionCloud,
    async beginCloudOAuth(app,requestId) {
      if(!productionCloud || requestId.length!==22 || !/^[A-Za-z0-9_-]{22}$/.test(requestId))return;
      return startCloudHandoff(app,`/oauth/cloud-return?rid=${requestId}`);
    },
    async authenticatedSiteSession(app, req, browserCookieName = cookieName(app)) {
      const jar=parseCookies(req.headers.get("cookie")),token=jar.get(browserCookieName);
      if(!token)return;
      const status=await cloudSessionStatus(app,jar,token);
      if(status==="unavailable")return "unavailable";
      if(status!=="valid")return;
      return sessions.authenticate(app,token,false);
    },
    async cloudGrantAuthority(app,req,resource) {
      if(!grantResourceMatches(productionCloud,resource,`${cloudSites[app]}/mcp`,`${cloudSites[app]}/mcp/openai`))return;
      const jar=parseCookies(req.headers.get("cookie")),token=jar.get(cookieName(app));
      if(!token)return;
      const status=await cloudSessionStatus(app,jar,token);
      if(status==="unavailable")return "unavailable";
      if(status!=="valid")return;
      const session=await sessions.authenticate(app,token,false),identity=unseal("cloud-identity",jar.get(identityName(app)));
      if(!session || !identity || !Number.isSafeInteger(identity.expiresAt) || typeof identity.issuedAt!=="number")return;
      const authority={version:1 as const,app,resource,phoneKey:accounts.phoneHash(session.session.e164),issuedAt:identity.issuedAt,
        expiresAt:grantExpiresAt(session.session.expiresAt,identity.expiresAt as number)};
      return {...authority,sealed:seal("cloud-grant",{...authority,delegation:identity})};
    },
    async validateCloudGrant(grant) {
      const authority=grant.cloudAuthority;
      if (!productionDelegation || !authority) return "invalid";
      const envelope = stepAuthority(authorityInitial, {
        type: "checkGrantEnvelope",
        envelopeValid: authority.version===1 && toAppId(authority.app)===grant.app && authority.resource===grant.resource
          && authority.phoneKey===grant.phoneKey && Number.isSafeInteger(authority.issuedAt) && cloudIssuedAtWithinSkew(authority.issuedAt*1000, now())
          && Number.isSafeInteger(authority.expiresAt)
          && typeof authority.sealed==="string" && authority.sealed.length<=16000,
        grantLive: !(authority.expiresAt<=now()),
      });
      if (!canCheckGrantDelegation(envelope)) return authorityStatus(envelope);
      const value=unseal("cloud-grant",authority.sealed);
      const sealedFieldsMatch = !!value && ["version","app","resource","phoneKey","issuedAt","expiresAt"]
        .every(key=>value[key]===authority[key as keyof CloudGrantAuthority]);
      const delegation = sealedFieldsMatch && value.delegation && typeof value.delegation === "object"
        ? value.delegation as Record<string, unknown> : undefined;
      const phone = delegation?.e164;
      const bound = stepAuthority(envelope, {
        type: "checkGrantDelegation", delegationBound: typeof phone === "string" && accounts.phoneHash(phone) === grant.phoneKey,
      });
      if (!canCheckGrantOwner(bound) || !delegation || typeof phone !== "string") return authorityStatus(bound);
      const owner=await accounts.byPhoneHash(grant.phoneKey);
      const owned = stepAuthority(bound, {
        type: "checkGrantOwner",
        ownerCurrent: grant.personId === null || grant.personId === owner?.person.id,
        phoneEligible: !await accounts.held(phone) && !await accounts.banned(phone) && !await o.store.isSuppressed(grant.phoneKey),
      });
      if (!canFinishCloudCheck(owned)) return authorityStatus(owned);
      const answer = cloudResponse[await productionDelegation.validate(grant.app, delegation)];
      return authorityStatus(stepAuthority(owned, {type: "finishCloudCheck", answer, proofLive: now() < authority.expiresAt}));
    },
    async fetch(req: Request, server?: PeerInfo) {
      const url = new URL(req.url);
      if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return undefined;
      try {
        let peer: string | undefined;
        try { peer = server?.requestIP(req)?.address; } catch { /* not a served request (tests) */ }
        return await handle(req, url, peer);
      } catch (e) {
        if (e instanceof CloudAuthUnavailableError) return json(503, {ok: false, error: "cloud_auth_unavailable"});
        log(`[platform] ${req.method} ${url.pathname} failed: ${(e as Error).message}`);
        return json(500, { ok: false, error: "server" });
      }
    },
  };
}
