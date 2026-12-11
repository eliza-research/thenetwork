import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  calendarAuthorityLifetimeMs,
  calendarPreloadPath,
  calendarSchedulingPurpose,
  calendarSource,
} from "../../../packages/core/src/generated/calendarFreeBusy.ts";
import {
  DELIVER_PATH,
  TURN_PATH,
  type DeliverRequest,
  type TurnRequest,
} from "../../../packages/core/src/svc/contract.ts";
import {
  NETWORK_LOGIN_PATH,
  parseNetworkTarget,
  type NetworkDelegation,
} from "../../../packages/core/src/svc/network-delegation.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PROOF_PATH,
  parseProfileReviewDisconnectProofRequest,
} from "../../../packages/core/src/svc/profile-review-disconnect.ts";
import {
  PROFILE_REVIEW_OWNER_PATH,
  parseProfileReviewOwnerRequest,
} from "../../../packages/core/src/svc/profile-review-owner.ts";
import {
  PROFILE_REVIEW_SOURCE_PATH,
  parseProfileReviewSourceRequest,
} from "../../../packages/core/src/svc/profile-review-source.ts";
import {
  PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH,
  parseProfileReviewWithdrawalProofRequest,
} from "../../../packages/core/src/svc/profile-review-withdrawal.ts";
import { svcSign, svcVerify } from "../../../packages/core/src/svc/svc-auth.ts";
import type { CalendarInterval } from "../../../packages/core/src/calendar-free-busy.ts";
import { DELIVER_RECEIPT_PATH } from "../../../packages/network/service/cloud-channel.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";
import type { LoopbackTlsBundle } from "../tls.ts";

export interface ElizaCloudDeliveryRecord {
  id: string;
  request: DeliverRequest;
  providerMessageIds: string[];
  acceptedAt: string;
  history: boolean;
}

export interface ElizaCloudLoginCodeEntry {
  code: string;
  codeVerifier?: string;
  codeChallenge?: string;
  e164: string;
  userId?: string;
  organizationId?: string;
  stewardUserId?: string;
  agentId?: string;
  ttlMs?: number;
}

export interface ElizaCloudProfileIdentity {
  userId: string;
  organizationId: string;
  chatId: string;
  connectionId?: string;
}

export interface ElizaCloudTwinOptions {
  serviceSecret?: string;
  calendarSecret?: string;
  stagingServerToken?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
  /** Optional TLS bundle so HTTPS-only callers (e.g. calendarSchedulingBridgeFromEnv) can hit `httpsOrigin`. */
  tls?: LoopbackTlsBundle;
}

export interface ElizaCloudTwin {
  readonly server: TwinServer;
  readonly httpsServer?: TwinServer;
  readonly origin: string;
  readonly httpsOrigin?: string;
  readonly serviceSecret: string;
  readonly calendarSecret: string;
  readonly stagingServerToken: string;
  readonly deliveries: Map<string, ElizaCloudDeliveryRecord>;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Mark a phone number as opted out on Cloud's send fence (returns 403 opted_out). */
  setOptedOut(e164: string, optedOut: boolean): void;
  /** Register an OAuth/SSO bridge authorization code for prod + staging login exchange. */
  registerLoginCode(entry: ElizaCloudLoginCodeEntry): void;
  /** Revoke an issued prod proof or staging userId so validate returns 403 { ok: false }. */
  revokeLogin(proofOrUserId: string): void;
  /** Configure default or per-member Cloud identity returned in profile-review proofs. */
  setProfileIdentity(memberId: string, identity: ElizaCloudProfileIdentity): void;
  /** Configure calendar free/busy intervals returned by the signed calendar preload endpoint. */
  setCalendarBusy(memberId: string, busy: CalendarInterval[], connectionId?: string): void;
  /** Build and POST a signed `/internal/turn` request to a Network service origin. */
  sendSignedTurn(
    targetOrigin: string,
    turn: TurnRequest,
    opts?: { fetchImpl?: typeof fetch; secret?: string; path?: string },
  ): Promise<Response>;
  reset(): void;
  stop(): Promise<void>;
}

const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
const DEFAULT_USER_ID = "11111111-1111-4111-8111-111111111111";
const DEFAULT_ORG_ID = "22222222-2222-4222-8222-222222222222";
const DEFAULT_AGENT_UUID = "33333333-3333-4333-8333-333333333333";
const DEFAULT_CONN_ID = "44444444-4444-4444-8444-444444444444";

export async function createElizaCloudTwin(opts: ElizaCloudTwinOptions = {}): Promise<ElizaCloudTwin> {
  const clock = opts.clock ?? new SimClock();
  const serviceSecret = opts.serviceSecret ?? "twin-eliza-cloud-service-turn-secret-32ch!";
  const calendarSecret = opts.calendarSecret ?? "twin-eliza-cloud-calendar-fb-secret-32ch!";
  const stagingServerToken = opts.stagingServerToken ?? "twin-eliza-staging-server-token-32chars!";

  if (serviceSecret.length < 32 || calendarSecret.length < 32 || calendarSecret === serviceSecret) {
    throw new Error("ElizaCloudTwin requires distinct serviceSecret and calendarSecret of >= 32 chars");
  }

  interface ElizaCloudState {
    deliveries: Map<string, ElizaCloudDeliveryRecord>;
    optedOutPhones: Set<string>;
    loginCodes: Map<string, ElizaCloudLoginCodeEntry>;
    issuedProofs: Map<string, NetworkDelegation>;
    revokedTokens: Set<string>;
    profileIdentities: Map<string, ElizaCloudProfileIdentity>;
    calendarBusyByMember: Map<string, { busy: CalendarInterval[]; connectionId: string }>;
    deliverySeq: number;
  }

  const store = new NamespaceStore<ElizaCloudState>(
    () => ({
      deliveries: new Map(),
      optedOutPhones: new Set(),
      loginCodes: new Map(),
      issuedProofs: new Map(),
      revokedTokens: new Set(),
      profileIdentities: new Map(),
      calendarBusyByMember: new Map(),
      deliverySeq: 1,
    }),
    (st) => {
      st.deliveries.clear();
      st.optedOutPhones.clear();
      st.loginCodes.clear();
      st.issuedProofs.clear();
      st.revokedTokens.clear();
      st.profileIdentities.clear();
      st.calendarBusyByMember.clear();
      st.deliverySeq = 1;
    },
  );

  const identityFor = (st: ElizaCloudState, memberId: string): ElizaCloudProfileIdentity =>
    st.profileIdentities.get(memberId) ?? {
      userId: DEFAULT_USER_ID,
      organizationId: DEFAULT_ORG_ID,
      chatId: `personal:${DEFAULT_AGENT_UUID}`,
      connectionId: DEFAULT_CONN_ID,
    };

  const handleRequest = async (req: Request, url: URL, bodyText: string, namespace: string): Promise<Response> => {
    const st = store.get(namespace);
    const p = url.pathname;
    const nowMs = clock.now();
    const nowS = Math.floor(nowMs / 1000);

    if (req.method === "GET" && (p === "/authorize" || p === "/network/sign-in")) {
      const state = url.searchParams.get("state") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? url.searchParams.get("callback") ?? "";
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Eliza Cloud Sign In</title></head><body><h1>Eliza Cloud Sign In</h1><form method="GET" action="${redirectUri.replace(/"/g, "&quot;")}"><input type="hidden" name="state" value="${state.replace(/"/g, "&quot;")}" /><button type="submit">Continue</button></form></body></html>`;
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (req.method === "POST" && (p === DELIVER_PATH || p === DELIVER_RECEIPT_PATH)) {
      const auth = await svcVerify(serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
      if (!auth.ok) {
        return jsonResponse({ ok: false, error: "invalid", retryable: false, reason: auth.reason }, 401);
      }

      let payload: DeliverRequest;
      try {
        payload = JSON.parse(bodyText) as DeliverRequest;
      } catch {
        return jsonResponse({ ok: false, error: "invalid", retryable: false }, 400);
      }
      if (!payload || typeof payload.id !== "string" || payload.id !== auth.id) {
        return jsonResponse({ ok: false, error: "invalid", retryable: false }, 400);
      }

      const existing = st.deliveries.get(payload.id);
      if (p === DELIVER_RECEIPT_PATH) {
        if (!existing) {
          return jsonResponse({ ok: false, error: "rejected", retryable: true }, 422);
        }
        return jsonResponse({
          ok: true,
          replayed: true,
          providerMessageIds: existing.providerMessageIds,
          acceptedAt: existing.acceptedAt,
          history: existing.history,
        });
      }

      if (existing) {
        return jsonResponse({
          ok: true,
          replayed: true,
          providerMessageIds: existing.providerMessageIds,
          acceptedAt: existing.acceptedAt,
          history: existing.history,
        });
      }

      if (st.optedOutPhones.has(payload.to)) {
        return jsonResponse({ ok: false, error: "opted_out", retryable: false }, 403);
      }

      const record: ElizaCloudDeliveryRecord = {
        id: payload.id,
        request: payload,
        providerMessageIds: [`msg_cloud_twin_${st.deliverySeq++}`],
        acceptedAt: new Date(nowMs).toISOString(),
        history: true,
      };
      st.deliveries.set(payload.id, record);
      return jsonResponse({
        ok: true,
        replayed: false,
        providerMessageIds: record.providerMessageIds,
        acceptedAt: record.acceptedAt,
        history: record.history,
      });
    }

    const isProdExchange = p === `${NETWORK_LOGIN_PATH}/exchange` || p === "/api/internal/network/login/exchange";
    const isProdValidate = p === `${NETWORK_LOGIN_PATH}/validate` || p === "/api/internal/network/login/validate";
    if (req.method === "POST" && (isProdExchange || isProdValidate)) {
      const auth = await svcVerify(serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
      if (!auth.ok) {
        return jsonResponse({ ok: false, error: "unauthorized", reason: auth.reason }, 401);
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
      const target = parseNetworkTarget(payload.target);
      if (!target) {
        return jsonResponse({ ok: false, error: "invalid_target" }, 400);
      }

      if (isProdExchange) {
        const code = typeof payload.code === "string" ? payload.code : "";
        const codeVerifier = typeof payload.codeVerifier === "string" ? payload.codeVerifier : "";
        const entry = st.loginCodes.get(code);
        const verifierMatches = entry
          ? (entry.codeChallenge
            ? createHash("sha256").update(codeVerifier).digest("hex") === entry.codeChallenge ||
              createHash("sha256").update(codeVerifier).digest("base64url") === entry.codeChallenge
            : entry.codeVerifier !== undefined && entry.codeVerifier === codeVerifier)
          : false;
        if (!entry || !verifierMatches) {
          return jsonResponse({ ok: false, error: "invalid_grant" }, 403);
        }
        st.loginCodes.delete(code);
        const identity: NetworkDelegation = {
          ...target,
          version: 1,
          userId: entry.userId ?? DEFAULT_USER_ID,
          organizationId: entry.organizationId ?? DEFAULT_ORG_ID,
          stewardUserId: entry.stewardUserId ?? entry.userId ?? DEFAULT_USER_ID,
          e164: entry.e164,
          agentId: entry.agentId ?? `personal:${DEFAULT_AGENT_UUID}`,
          issuedAt: nowS,
          expiresAt: nowMs + (entry.ttlMs ?? 3600_000),
        };
        const proof = `ensd_${randomBytes(24).toString("hex")}`;
        st.issuedProofs.set(proof, identity);
        return jsonResponse({ ok: true, identity, proof });
      }

      const proof = typeof payload.proof === "string" ? payload.proof : "";
      const stored = st.issuedProofs.get(proof);
      if (!stored || st.revokedTokens.has(proof) || st.revokedTokens.has(stored.userId) || stored.expiresAt <= nowMs) {
        return jsonResponse({ ok: false }, 403);
      }
      return jsonResponse({ ok: true, identity: stored });
    }

    if (req.method === "POST" && (p === "/api/auth/sso-bridge/network-exchange" || p === "/api/auth/sso-bridge/network-validate")) {
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${stagingServerToken}`) {
        return jsonResponse({ ok: false, code: "unauthorized" }, 401);
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return jsonResponse({ ok: false, code: "invalid_json" }, 400);
      }

      if (p === "/api/auth/sso-bridge/network-exchange") {
        const code = typeof payload.code === "string" ? payload.code : "";
        const codeVerifier = typeof payload.codeVerifier === "string" ? payload.codeVerifier : "";
        const entry = st.loginCodes.get(code);
        const verifierMatches = entry
          ? (entry.codeChallenge
            ? createHash("sha256").update(codeVerifier).digest("hex") === entry.codeChallenge ||
              createHash("sha256").update(codeVerifier).digest("base64url") === entry.codeChallenge
            : entry.codeVerifier !== undefined && entry.codeVerifier === codeVerifier)
          : false;
        if (!entry || !verifierMatches) {
          return jsonResponse({ ok: false }, 403);
        }
        st.loginCodes.delete(code);
        return jsonResponse({
          userId: entry.userId ?? DEFAULT_USER_ID,
          organizationId: entry.organizationId ?? DEFAULT_ORG_ID,
          stewardUserId: entry.stewardUserId ?? entry.userId ?? DEFAULT_USER_ID,
          e164: entry.e164,
          issuedAt: nowS,
          expiresAt: nowMs + (entry.ttlMs ?? 3600_000),
        });
      }

      const userId = typeof payload.userId === "string" ? payload.userId : "";
      const expiresAt = typeof payload.expiresAt === "number" ? payload.expiresAt : 0;
      if (!userId || st.revokedTokens.has(userId) || expiresAt <= nowMs) {
        return jsonResponse({ ok: false }, 403);
      }
      return jsonResponse({ ok: true });
    }

    if (
      req.method === "POST" &&
      (p === PROFILE_REVIEW_OWNER_PATH ||
        p === PROFILE_REVIEW_SOURCE_PATH ||
        p === PROFILE_REVIEW_DISCONNECT_PROOF_PATH ||
        p === PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH)
    ) {
      const auth = await svcVerify(serviceSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
      if (!auth.ok) {
        return jsonResponse({ error: "unauthorized", reason: auth.reason }, 401);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }

      let proofObj: Record<string, unknown> | undefined;
      if (p === PROFILE_REVIEW_OWNER_PATH) {
        const reqObj = parseProfileReviewOwnerRequest(parsed);
        if (!reqObj) return jsonResponse({ error: "invalid_owner_request" }, 400);
        const ident = identityFor(st, reqObj.memberId);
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
        if (!reqObj) return jsonResponse({ error: "invalid_source_request" }, 400);
        const ident = identityFor(st, reqObj.review.memberId);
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
        if (!reqObj) return jsonResponse({ error: "invalid_disconnect_request" }, 400);
        const ident = identityFor(st, reqObj.request.memberId);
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
        if (!reqObj) return jsonResponse({ error: "invalid_withdrawal_request" }, 400);
        const ident = identityFor(st, reqObj.request.memberId);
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

      const replyBody = JSON.stringify(proofObj);
      const replyHeaders = await svcSign(serviceSecret, {
        method: "POST",
        path: p,
        id: `${auth.id}:proof`,
        body: replyBody,
        nowS,
      });
      return new Response(replyBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...replyHeaders,
        },
      });
    }

    if (req.method === "POST" && p === calendarPreloadPath) {
      const auth = await svcVerify(calendarSecret, { method: "POST", path: p, headers: req.headers, body: bodyText, nowS });
      if (!auth.ok) {
        return jsonResponse({ error: "calendar_authority_unavailable", reason: auth.reason }, 401);
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const nonce = typeof payload.nonce === "string" ? payload.nonce : "";
      if (!nonce || auth.id !== `calendar-read:${nonce}`) {
        return jsonResponse({ error: "nonce_mismatch" }, 400);
      }
      const app = typeof payload.app === "string" ? payload.app : "";
      const personId = typeof payload.personId === "string" ? payload.personId : "";
      const memberId = typeof payload.memberId === "string" ? payload.memberId : "";
      const coverage = payload.coverage as CalendarInterval | undefined;
      if (!app || !personId || !memberId || !coverage) {
        return jsonResponse({ error: "invalid_calendar_request" }, 400);
      }

      const calState = st.calendarBusyByMember.get(memberId);
      const connectionId = calState?.connectionId ?? identityFor(st, memberId).connectionId ?? DEFAULT_CONN_ID;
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
          expiresAt: nowMs + 3600_000,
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
      const replyHeaders = await svcSign(calendarSecret, {
        method: "POST",
        path: p,
        id: `${auth.id}:proof`,
        body: replyBody,
        nowS,
      });
      return new Response(replyBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...replyHeaders,
        },
      });
    }

    return jsonResponse({ error: `Unknown Eliza Cloud path: ${req.method} ${p}` }, 404);
  };

  const stateSnapshot = (service: string, srv: TwinServer | undefined, ns?: string) => {
    const st = store.get(ns);
    return {
      service,
      namespace: ns ?? "default",
      recordedRequests: srv?.records().length ?? 0,
      armedFaults: srv?.faults.list().length ?? 0,
      deliveries: st.deliveries.size,
      optedOutPhones: st.optedOutPhones.size,
      loginCodes: st.loginCodes.size,
      issuedProofs: st.issuedProofs.size,
      revokedTokens: st.revokedTokens.size,
      profileIdentities: st.profileIdentities.size,
      calendarBusyMembers: st.calendarBusyByMember.size,
    };
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "eliza-cloud",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => stateSnapshot("eliza-cloud", server, ns),
    handler: ({ req, url, bodyText, namespace }) => handleRequest(req, url, bodyText, namespace),
  });

  let httpsServer: TwinServer | undefined;
  httpsServer = opts.tls
    ? await createTwinServer({
        service: "eliza-cloud-https",
        clock,
        traffic: opts.traffic,
        tls: opts.tls,
        onReset: (ns) => store.reset(ns),
        listNamespaces: () => store.namespaces(),
        getState: (ns) => stateSnapshot("eliza-cloud-https", httpsServer, ns),
        handler: ({ req, url, bodyText, namespace }) => handleRequest(req, url, bodyText, namespace),
      })
    : undefined;

  return {
    server,
    httpsServer,
    origin: server.origin,
    httpsOrigin: httpsServer?.origin,
    serviceSecret,
    calendarSecret,
    stagingServerToken,
    deliveries: store.defaultState.deliveries,
    fault(rule) {
      server.fault(rule);
      httpsServer?.fault(rule);
    },
    clearFaults() {
      server.clearFaults();
      httpsServer?.clearFaults();
    },
    setOptedOut(e164, optedOut) {
      if (optedOut) store.defaultState.optedOutPhones.add(e164);
      else store.defaultState.optedOutPhones.delete(e164);
    },
    registerLoginCode(entry) {
      store.defaultState.loginCodes.set(entry.code, { ...entry });
    },
    revokeLogin(proofOrUserId) {
      store.defaultState.revokedTokens.add(proofOrUserId);
    },
    setProfileIdentity(memberId, identity) {
      store.defaultState.profileIdentities.set(memberId, { ...identity });
    },
    setCalendarBusy(memberId, busy, connectionId = DEFAULT_CONN_ID) {
      store.defaultState.calendarBusyByMember.set(memberId, { busy: busy.map((b) => ({ ...b })), connectionId });
    },
    async sendSignedTurn(targetOrigin, turn, sendOpts = {}) {
      const path = sendOpts.path ?? TURN_PATH;
      const body = JSON.stringify(turn);
      const nowS = Math.floor(clock.now() / 1000);
      const id = turn.messageId || `turn_${randomUUID()}`;
      const headers = await svcSign(sendOpts.secret ?? serviceSecret, {
        method: "POST",
        path,
        id,
        body,
        nowS,
      });
      const fetchFn = sendOpts.fetchImpl ?? fetch;
      return fetchFn(`${targetOrigin.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
        },
        body,
      });
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      httpsServer?.clearFaults();
      httpsServer?.clearTraffic();
      store.reset();
    },
    async stop() {
      await Promise.all([server.stop(), httpsServer?.stop()]);
    },
  };
}
