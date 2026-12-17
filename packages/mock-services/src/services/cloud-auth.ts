/**
 * Eliza Cloud 6-Surface Digital Twin (PKCE S256 SSO, Delegation, Signed Delivery,
 * Calendar Free/Busy Preload, and Profile-Review Proofs).
 *
 * Wire-compatible with:
 * - `packages/platform/src/cloud-delegation.ts` (`NETWORK_LOGIN_PATH/{exchange,validate}`)
 * - `packages/platform/src/api.ts` (`/api/auth/sso-bridge/network-exchange`, `/network-validate`)
 * - `packages/network/service/cloud-channel.ts` (`DELIVER_PATH`, `DELIVER_RECEIPT_PATH`)
 * - `packages/network/service/calendar-scheduling.ts` (`calendarPreloadPath`)
 * - `packages/network/service/profile-review-*.ts` (`PROFILE_REVIEW_*_PATH`)
 *
 * Supports BOTH `/cloud/*` prefix mounting AND root mounting (`rootMounted: true`) for
 * exact-origin callers (`NETWORK_CLOUD_DELIVERY_ORIGIN`, `NETWORK_CLOUD_AUTH_API_ORIGIN`).
 */

import { createHash } from "node:crypto";
import type { CalendarInterval } from "../../../core/src/calendar-free-busy.ts";
import {
  calendarAuthorityLifetimeMs,
  calendarPreloadPath,
  calendarSchedulingPurpose,
  calendarSource,
} from "../../../core/src/generated/calendarFreeBusy.ts";
import { DELIVER_PATH, type DeliverRequest } from "../../../core/src/svc/contract.ts";
import { NETWORK_LOGIN_PATH, networkTarget, parseNetworkDelegation, parseNetworkTarget, type NetworkDelegation } from "../../../core/src/svc/network-delegation.ts";
import { publicAppId, toAppId } from "../../../core/src/types.ts";
import { cloudJson, parseCloudJson } from "../../../core/src/svc/cloud.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PROOF_PATH,
  parseProfileReviewDisconnectProofRequest,
} from "../../../core/src/svc/profile-review-disconnect.ts";
import {
  PROFILE_REVIEW_OWNER_PATH,
  parseProfileReviewOwnerRequest,
} from "../../../core/src/svc/profile-review-owner.ts";
import {
  PROFILE_REVIEW_SOURCE_PATH,
  parseProfileReviewSourceRequest,
} from "../../../core/src/svc/profile-review-source.ts";
import {
  PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH,
  parseProfileReviewWithdrawalProofRequest,
} from "../../../core/src/svc/profile-review-withdrawal.ts";
import { svcSign, svcVerify } from "../../../core/src/svc/svc-auth.ts";
import { jsonResponse, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export const DELIVER_RECEIPT_PATH = `${DELIVER_PATH}/receipt`;
const DEFAULT_USER_ID = "11111111-1111-4111-8111-111111111111";
const DEFAULT_ORG_ID = "22222222-2222-4222-8222-222222222222";
const DEFAULT_AGENT_UUID = "33333333-3333-4333-8333-333333333333";
const DEFAULT_CONN_ID = "44444444-4444-4444-8444-444444444444";

export const DEFAULT_CLOUD_SERVICE_SECRET = "twin-eliza-cloud-service-turn-secret-32ch!";
export const DEFAULT_CLOUD_CALENDAR_SECRET = "twin-eliza-cloud-calendar-fb-secret-32ch!";
export const DEFAULT_CLOUD_STAGING_TOKEN = "twin-eliza-staging-server-token-32chars!";

export interface CloudAuthCodeRecord {
  code: string;
  challenge: string;
  state: string;
  networkSite: string;
  signed: boolean;
  userId: string;
  organizationId: string;
  stewardUserId: string;
  e164: string;
  createdAtMs: number;
  expiresAtMs: number;
  consumed: boolean;
}

export interface CloudDelegationProofRecord {
  proof: string;
  identity: Record<string, unknown>;
  revoked: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CloudDeliveryRecord {
  id: string;
  request: DeliverRequest;
  providerMessageIds: string[];
  acceptedAt: string;
}

export interface CloudProfileIdentity {
  userId: string;
  organizationId: string;
  chatId: string;
  connectionId?: string;
}

export interface CloudAuthTwinState {
  serviceSecret: string;
  calendarSecret: string;
  stagingServerToken: string;
  codes: Map<string, CloudAuthCodeRecord>;
  proofs: Map<string, CloudDelegationProofRecord>;
  deliveries: Map<string, CloudDeliveryRecord>;
  optedOutPhones: Set<string>;
  calendarBusyByMember: Map<string, { busy: CalendarInterval[]; connectionId: string }>;
  profileIdentities: Map<string, CloudProfileIdentity>;
}

const cloudAuthStates = new WeakMap<MockSessionState, CloudAuthTwinState>();

export function createCloudAuthTwinState(): CloudAuthTwinState {
  return {
    serviceSecret: DEFAULT_CLOUD_SERVICE_SECRET,
    calendarSecret: DEFAULT_CLOUD_CALENDAR_SECRET,
    stagingServerToken: DEFAULT_CLOUD_STAGING_TOKEN,
    codes: new Map(),
    proofs: new Map(),
    deliveries: new Map(),
    optedOutPhones: new Set(),
    calendarBusyByMember: new Map(),
    profileIdentities: new Map(),
  };
}

export function getCloudAuthTwinState(state: MockSessionState): CloudAuthTwinState {
  const attached = (state as { cloudAuthState?: CloudAuthTwinState }).cloudAuthState;
  if (attached) return attached;
  let s = cloudAuthStates.get(state);
  if (!s) {
    s = createCloudAuthTwinState();
    cloudAuthStates.set(state, s);
  }
  return s;
}

export function configureCloudAuthSecrets(
  state: MockSessionState,
  opts: { serviceSecret?: string; calendarSecret?: string; stagingServerToken?: string },
): void {
  const st = getCloudAuthTwinState(state);
  if (opts.serviceSecret) st.serviceSecret = opts.serviceSecret;
  if (opts.calendarSecret) st.calendarSecret = opts.calendarSecret;
  if (opts.stagingServerToken) st.stagingServerToken = opts.stagingServerToken;
}

export function setCloudCalendarBusy(
  state: MockSessionState,
  memberId: string,
  busy: CalendarInterval[],
  connectionId = DEFAULT_CONN_ID,
): void {
  getCloudAuthTwinState(state).calendarBusyByMember.set(memberId, {
    busy: busy.map((b) => ({ ...b })),
    connectionId,
  });
}

export function setCloudOptedOut(state: MockSessionState, e164: string, optedOut: boolean): void {
  const st = getCloudAuthTwinState(state);
  if (optedOut) st.optedOutPhones.add(e164);
  else st.optedOutPhones.delete(e164);
}

export function summarizeCloudAuthState(state: MockSessionState): Record<string, unknown> {
  const st = getCloudAuthTwinState(state);
  return {
    issuedCodes: st.codes.size,
    activeProofs: [...st.proofs.values()].filter((p) => !p.revoked).length,
    deliveries: st.deliveries.size,
    optedOutPhones: st.optedOutPhones.size,
    calendarMembers: st.calendarBusyByMember.size,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function deterministicUuid(tag: string): string {
  const h = sha256Hex(tag);
  const variantByte = ((Number.parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variantByte}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

function makeHexCode(seed: string, seq: number): string {
  return `enso_${sha256Hex(`cloud-code:${seed}:${seq}`)}`;
}

function makeDelegationProof(seed: string, seq: number): string {
  return `ensd_${sha256Hex(`cloud-proof:${seed}:${seq}`)}`;
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const hex = sha256Hex(verifier);
  const b64url = createHash("sha256").update(verifier).digest("base64url");
  return challenge === hex || challenge === b64url;
}

function parseSafeCallbackUrl(rawTarget: string, pathOverride?: string): URL | null {
  try {
    const parsed = pathOverride ? new URL(pathOverride, rawTarget) : new URL(rawTarget);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function handleCloudAuthRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
  opts: { rootMounted?: boolean } = {},
): Promise<ServiceResult | null> {
  const rawPath = url.pathname.replace(/\/+$/, "") || "/";
  let p: string;
  if (rawPath.startsWith("/cloud/")) {
    p = rawPath.slice("/cloud".length) || "/";
  } else if (opts.rootMounted) {
    p = rawPath;
  } else {
    return null;
  }

  const nowMs = ctx.registry.clock.now();
  const nowS = Math.floor(nowMs / 1000);
  const st = getCloudAuthTwinState(ctx.state);
  const identityFor = (memberId: string): CloudProfileIdentity =>
    st.profileIdentities.get(memberId) ?? {
      userId: DEFAULT_USER_ID,
      organizationId: DEFAULT_ORG_ID,
      chatId: `personal:${DEFAULT_AGENT_UUID}`,
      connectionId: DEFAULT_CONN_ID,
    };

  // ---- Surface 1: Signed Cloud Delivery & Receipt (422 absence contract) ----
  if (req.method === "POST" && (p === DELIVER_PATH || p === DELIVER_RECEIPT_PATH)) {
    const bodyText = await req.text();
    const auth = await svcVerify(st.serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
    if (!auth.ok) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid", retryable: false, reason: auth.reason }, 401) };
    }
    let payload: DeliverRequest;
    try {
      payload = JSON.parse(bodyText) as DeliverRequest;
    } catch {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid", retryable: false }, 400) };
    }
    if (!payload || typeof payload.id !== "string" || payload.id !== auth.id) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid", retryable: false }, 400) };
    }
    const existing = st.deliveries.get(payload.id);
    if (p === DELIVER_RECEIPT_PATH) {
      if (!existing) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "rejected", retryable: true }, 422) };
      }
      return {
        service: "cloud_auth",
        response: jsonResponse({
          ok: true,
          replayed: true,
          history: true,
          providerMessageIds: existing.providerMessageIds,
          acceptedAt: existing.acceptedAt,
        }),
      };
    }
    if (existing) {
      return {
        service: "cloud_auth",
        response: jsonResponse({
          ok: true,
          replayed: true,
          history: true,
          providerMessageIds: existing.providerMessageIds,
          acceptedAt: existing.acceptedAt,
        }),
      };
    }
    const targetPhone = typeof (payload as { to?: unknown }).to === "string" ? (payload as { to: string }).to : "";
    if (targetPhone && st.optedOutPhones.has(targetPhone)) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "opted_out", retryable: false }, 403) };
    }
    ctx.state.seq += 1;
    const providerMessageIds = [`cld_msg_${ctx.state.seed}_${ctx.state.seq}`];
    const acceptedAt = new Date(nowMs).toISOString();
    st.deliveries.set(payload.id, { id: payload.id, request: payload, providerMessageIds, acceptedAt });
    return {
      service: "cloud_auth",
      response: jsonResponse({ ok: true, replayed: false, history: true, providerMessageIds, acceptedAt }),
      responseSummary: { deliveryId: payload.id, providerMessageIds },
    };
  }

  // ---- Surface 2: Calendar Free/Busy Preload (signed with calendarSecret) ----
  if (req.method === "POST" && p === calendarPreloadPath) {
    const bodyText = await req.text();
    const auth = await svcVerify(st.calendarSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
    if (!auth.ok) {
      return { service: "cloud_auth", response: jsonResponse({ error: "calendar_authority_unavailable", reason: auth.reason }, 401) };
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      return { service: "cloud_auth", response: jsonResponse({ error: "invalid_json" }, 400) };
    }
    const nonce = typeof payload.nonce === "string" ? payload.nonce : "";
    if (!nonce || auth.id !== `calendar-read:${nonce}`) {
      return { service: "cloud_auth", response: jsonResponse({ error: "nonce_mismatch" }, 400) };
    }
    const app = typeof payload.app === "string" ? payload.app : "";
    const personId = typeof payload.personId === "string" ? payload.personId : "";
    const memberId = typeof payload.memberId === "string" ? payload.memberId : "";
    const coverage = payload.coverage as CalendarInterval | undefined;
    if (!app || !personId || !memberId || !coverage) {
      return { service: "cloud_auth", response: jsonResponse({ error: "invalid_calendar_request" }, 400) };
    }
    const calState = st.calendarBusyByMember.get(memberId);
    const connectionId = calState?.connectionId ?? identityFor(memberId).connectionId ?? DEFAULT_CONN_ID;
    const busy = (calState?.busy ?? [])
      .map((b) => ({ start: Math.max(b.start, coverage.start), end: Math.min(b.end, coverage.end) }))
      .filter((b) => b.start < b.end);
    const replyObj = {
      app,
      personId,
      memberId,
      purpose: calendarSchedulingPurpose,
      requestSha256: sha256Hex(bodyText),
      issuedAt: nowMs,
      expiresAt: nowMs + calendarAuthorityLifetimeMs,
      grant: {
        app,
        memberId,
        purpose: calendarSchedulingPurpose,
        provider: calendarSource,
        connectionId,
        active: true,
        grantedAt: Math.max(0, nowMs - 60_000),
        expiresAt: nowMs + 3_600_000,
      },
      observation: {
        app,
        memberId,
        purpose: calendarSchedulingPurpose,
        provider: calendarSource,
        connectionId,
        observedAt: nowMs,
        coverage,
        busy,
      },
    };
    const replyBody = JSON.stringify(replyObj);
    const replyHeaders = await svcSign(st.calendarSecret, {
      method: "POST",
      path: p,
      id: `${auth.id}:proof`,
      body: replyBody,
      nowS,
    });
    return {
      service: "cloud_auth",
      response: new Response(replyBody, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...replyHeaders },
      }),
      responseSummary: { memberId, busyCount: busy.length },
    };
  }

  // ---- Surfaces 3-6: Profile Review Owner / Source / Disconnect / Withdrawal Proofs ----
  if (
    req.method === "POST" &&
    (p === PROFILE_REVIEW_OWNER_PATH ||
      p === PROFILE_REVIEW_SOURCE_PATH ||
      p === PROFILE_REVIEW_DISCONNECT_PROOF_PATH ||
      p === PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH)
  ) {
    const bodyText = await req.text();
    const auth = await svcVerify(st.serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
    if (!auth.ok) {
      return { service: "cloud_auth", response: jsonResponse({ error: "unauthorized", reason: auth.reason }, 401) };
    }
    let parsed: unknown;
    try {
      parsed = parseCloudJson(bodyText);
    } catch {
      return { service: "cloud_auth", response: jsonResponse({ error: "invalid_json" }, 400) };
    }
    let proofObj: Record<string, unknown> | undefined;
    if (p === PROFILE_REVIEW_OWNER_PATH) {
      const reqObj = parseProfileReviewOwnerRequest(parsed);
      if (!reqObj) return { service: "cloud_auth", response: jsonResponse({ error: "invalid_owner_request" }, 400) };
      const ident = identityFor(reqObj.memberId);
      proofObj = {
        ...reqObj,
        purpose: "network-profile-review-owner-v1",
        selectorSha256: sha256Hex(bodyText),
        userId: ident.userId,
        organizationId: ident.organizationId,
        chatId: ident.chatId,
        issuedAt: nowMs,
        expiresAt: nowMs + 15_000,
      };
    } else if (p === PROFILE_REVIEW_SOURCE_PATH) {
      const reqObj = parseProfileReviewSourceRequest(parsed);
      if (!reqObj) return { service: "cloud_auth", response: jsonResponse({ error: "invalid_source_request" }, 400) };
      const ident = identityFor(reqObj.review.memberId);
      proofObj = {
        version: 1,
        purpose: "network-profile-learning-source-v1",
        requestSha256: sha256Hex(bodyText),
        requestNonce: reqObj.review.requestNonce,
        userId: ident.userId,
        organizationId: ident.organizationId,
        personId: reqObj.personId,
        app: reqObj.review.app,
        chatId: ident.chatId,
        issuedAt: nowMs,
        expiresAt: nowMs + 4_000,
        pendingExpiresAt: nowMs + 60_000,
      };
    } else if (p === PROFILE_REVIEW_DISCONNECT_PROOF_PATH) {
      const reqObj = parseProfileReviewDisconnectProofRequest(parsed);
      if (!reqObj) return { service: "cloud_auth", response: jsonResponse({ error: "invalid_disconnect_request" }, 400) };
      const ident = identityFor(reqObj.request.memberId);
      proofObj = {
        ...reqObj.request,
        purpose: "network-profile-review-revoked-owner-v1",
        requestSha256: reqObj.requestSha256,
        userId: ident.userId,
        organizationId: ident.organizationId,
        chatId: ident.chatId,
        connectionState: "revoked",
        revokedAt: Math.max(0, nowMs - 1_000),
        issuedAt: nowMs,
        expiresAt: nowMs + 15_000,
      };
    } else if (p === PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH) {
      const reqObj = parseProfileReviewWithdrawalProofRequest(parsed);
      if (!reqObj) return { service: "cloud_auth", response: jsonResponse({ error: "invalid_withdrawal_request" }, 400) };
      const ident = identityFor(reqObj.request.memberId);
      proofObj = {
        ...reqObj.request,
        purpose: "network-profile-review-withdrawal-v2",
        requestSha256: reqObj.requestSha256,
        userId: ident.userId,
        organizationId: ident.organizationId,
        chatId: ident.chatId,
        cutoffAt: Math.max(0, nowMs - 1_000),
        issuedAt: nowMs,
        expiresAt: nowMs + 15_000,
        channel: "blooio",
        messageId: `msg_withdraw_${reqObj.request.withdrawalId.slice(0, 8)}`,
        commandSha256: sha256Hex(`withdraw:${reqObj.request.withdrawalId}`),
      };
    }
    if (!proofObj) return { service: "cloud_auth", response: jsonResponse({ error: "unknown_proof" }, 404) };
    const replyBody = cloudJson(proofObj);
    const replyHeaders = await svcSign(st.serviceSecret, {
      method: "POST",
      path: p,
      id: `${auth.id}:proof`,
      body: replyBody,
      nowS,
    });
    return {
      service: "cloud_auth",
      response: new Response(replyBody, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...replyHeaders },
      }),
    };
  }

  const seed = JSON.stringify([ctx.state.seed, ctx.state.sessionId]);
  const login = await handleCloudLogin(req, url, { state: st, path: p, nowMs, seed });
  if (login) return login;

  return {
    service: "cloud_auth",
    response: jsonResponse({ error: `Unhandled Cloud Auth route ${req.method} ${rawPath}` }, 404),
  };
}

export type CloudLoginState = Pick<CloudAuthTwinState, "serviceSecret" | "stagingServerToken" | "codes" | "proofs">;

export async function handleCloudLogin(
  req: Request,
  url: URL,
  input: { state: CloudLoginState; path: string; seed: string; nowMs: number; bodyText?: string },
): Promise<ServiceResult | null> {
  const { state: st, path: p, seed, nowMs } = input;
  const nowS = Math.floor(nowMs / 1000);
  if ((p === "/authorize" || p === "/network/sign-in") && (req.method === "GET" || req.method === "POST")) {
    const fields = req.method === "POST" ? new URLSearchParams(input.bodyText ?? await req.text()) : url.searchParams;
    const app = toAppId(fields.get("app"));
    const realm = fields.get("realm");
    const target = app && (realm === "canonical" || realm === "fresh-person-20261015")
      ? networkTarget(app, realm) : undefined;
    if ((fields.has("app") || fields.has("realm")) && !target) {
      return { service: "cloud_auth", response: jsonResponse({ error: "invalid_target" }, 400) };
    }
    const challenge = fields.get("challenge") ?? fields.get("code_challenge") ?? "";
    const stateParam = fields.get("state") ?? "";
    const networkSite = target?.origin ?? fields.get("networkSite") ?? fields.get("redirect_uri") ?? "http://127.0.0.1:5103";
    const phone = fields.get("phone") ?? "+12125550170";
    if (req.method === "POST" || fields.get("auto") === "1") {
      const callback = parseSafeCallbackUrl(networkSite, !target && fields.has("redirect_uri") ? undefined : "/api/auth/cloud/callback");
      if (!callback) return { service: "cloud_auth", response: jsonResponse({ error: "invalid_redirect_uri" }, 400) };
      if (fields.get("decision")?.toLowerCase() === "deny") {
        callback.searchParams.set("error", "access_denied");
        if (stateParam) callback.searchParams.set("state", stateParam);
        return {
          service: "cloud_auth",
          response: new Response(null, { status: 302, headers: { location: callback.href, "cache-control": "no-store" } }),
          responseSummary: { denied: true, callback: callback.pathname },
        };
      }
      if (!challenge || !stateParam || (target && ![challenge, stateParam].every(s => /^[a-f0-9]{64}$/.test(s)))) {
        return { service: "cloud_auth", response: jsonResponse({ error: "invalid_challenge_or_state" }, 400) };
      }
      const code = makeHexCode(seed, st.codes.size + 1);
      const owner = `${seed}:${phone}`;
      st.codes.set(code, {
        code,
        challenge,
        state: stateParam,
        networkSite,
        signed: Boolean(target),
        userId: deterministicUuid(`cloud-user:${owner}`),
        organizationId: deterministicUuid(`cloud-organization:${owner}`),
        stewardUserId: deterministicUuid(`cloud-steward:${owner}`),
        e164: phone,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + (target ? 60_000 : 300_000),
        consumed: false,
      });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", stateParam);
      return {
        service: "cloud_auth",
        response: new Response(null, { status: 303, headers: { location: callback.href, "cache-control": "no-store" } }),
        responseSummary: { redirect: callback.pathname, issuedCode: true },
      };
    }

    const formAction = url.pathname.startsWith("/cloud/") ? "/cloud/authorize" : "/authorize";
    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Eliza Cloud Sign-In (Twin)</title></head>
<body>
  <header role="banner"><h1>Sign in with Eliza Cloud</h1></header>
  <main>
    <p>Authorize your verified phone to continue to ${escapeHtml(networkSite)}.</p>
    <form method="POST" action="${formAction}" aria-label="Eliza Cloud authorization">
      <input type="hidden" name="challenge" value="${escapeHtml(challenge)}" />
      <input type="hidden" name="state" value="${escapeHtml(stateParam)}" />
      <input type="hidden" name="networkSite" value="${escapeHtml(networkSite)}" />
      ${target ? `<input type="hidden" name="app" value="${publicAppId(target.app)}" /><input type="hidden" name="realm" value="${target.realm}" />` : ""}
      <label for="cloud-phone">Verified phone</label>
      <input id="cloud-phone" name="phone" type="tel" value="${escapeHtml(phone)}" required />
      <button type="submit">Approve Cloud Sign-In</button>
    </form>
  </main>
</body>
</html>`;
    return {
      service: "cloud_auth",
      response: new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }),
    };
  }

  const signed = p === `${NETWORK_LOGIN_PATH}/exchange` || p === `${NETWORK_LOGIN_PATH}/validate`;
  const exchange = p === `${NETWORK_LOGIN_PATH}/exchange` ||
    p === "/api/auth/sso-bridge/network-exchange" ||
    p === "/api/auth/sso-bridge/network-delegation/exchange";
  const validate = p === `${NETWORK_LOGIN_PATH}/validate` ||
    p === "/api/auth/sso-bridge/network-validate" ||
    p === "/api/auth/sso-bridge/network-delegation/validate";
  if ((exchange || validate) && req.method === "POST") {
    const bodyText = input.bodyText ?? await req.text();
    if (signed) {
      const auth = await svcVerify(st.serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
      if (url.search || !auth.ok || !/^[0-9a-f-]{36}$/i.test(auth.id)) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "unauthorized" }, 401) };
      }
    } else if (req.headers.get("authorization") !== `Bearer ${st.stagingServerToken}`) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, code: "unauthorized" }, 401) };
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_request" }, 400) };
      }
      body = { ...parsed };
    } catch {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_json" }, 400) };
    }
    const target = signed ? parseNetworkTarget(body.target) : undefined;
    if (signed && !target) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_target" }, 400) };
    }

    if (exchange) {
      const rec = st.codes.get(strField(body, "code"));
      const codeVerifier = strField(body, "codeVerifier");
      if (!rec || rec.consumed || nowMs >= rec.expiresAtMs || rec.signed !== signed) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_or_expired_code" }, signed ? 403 : 401) };
      }
      rec.consumed = true;
      if ((target && (rec.networkSite !== target.origin || !/^[a-f0-9]{64}$/.test(codeVerifier))) ||
          !pkceMatches(codeVerifier, rec.challenge)) {
        return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_grant" }, signed ? 403 : 401) };
      }
      const proof = makeDelegationProof(seed, st.proofs.size + 1);
      const owner = {
        userId: rec.userId,
        organizationId: rec.organizationId,
        stewardUserId: rec.stewardUserId,
        e164: rec.e164,
        issuedAt: Math.floor(rec.createdAtMs / 1000),
        expiresAt: rec.createdAtMs + 300_000,
      };
      const identity: Record<string, unknown> = target
        ? ({
            ...target,
            ...owner,
            version: 1,
            agentId: `personal:${deterministicUuid(`cloud-agent:${owner.userId}`)}`,
          } satisfies NetworkDelegation)
        : owner;
      st.proofs.set(proof, {
        proof,
        identity,
        revoked: false,
        createdAtMs: nowMs,
        expiresAtMs: owner.expiresAt,
      });
      return {
        service: "cloud_auth",
        response: jsonResponse(target ? { ok: true, identity: { ...identity, app: publicAppId(target.app) }, proof } : { ok: true, ...identity, identity, proof }),
        responseSummary: { userId: rec.userId, issuedProof: true },
      };
    }

    const proof = strField(body, "proof");
    const rec = proof ? st.proofs.get(proof) : undefined;
    if (!rec || rec.revoked || nowMs >= rec.expiresAtMs ||
        (target ? !parseNetworkDelegation(rec.identity, target, nowMs) : rec.identity.app !== undefined)) {
      return { service: "cloud_auth", response: jsonResponse({ ok: false, error: "invalid_proof" }, 403) };
    }
    return {
      service: "cloud_auth",
      response: jsonResponse({ ok: true, identity: target ? { ...rec.identity, app: publicAppId(target.app) } : rec.identity }),
      responseSummary: { ok: true },
    };
  }

  return null;
}
