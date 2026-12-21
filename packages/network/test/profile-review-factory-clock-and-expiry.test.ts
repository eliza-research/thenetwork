import { createHash, randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { cloudJson, parseCloudJson } from "@thenetwork/core/svc/cloud";
import { SVC_ID_HEADER, svcSign } from "@thenetwork/core/svc/svc-auth";
import { PROFILE_REVIEW_DISCONNECT_PROOF_PATH, parseProfileReviewDisconnectProofRequest, type ProfileReviewDisconnectRequest } from "@thenetwork/core/svc/profile-review-disconnect";
import { PROFILE_REVIEW_OWNER_PATH, parseProfileReviewOwnerRequest } from "@thenetwork/core/svc/profile-review-owner";
import { PROFILE_REVIEW_SOURCE_PATH, parseProfileReviewSourceRequest } from "@thenetwork/core/svc/profile-review-source";
import { PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH, parseProfileReviewWithdrawalProofRequest, type ProfileReviewWithdrawalRequest } from "@thenetwork/core/svc/profile-review-withdrawal";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { profileReviewFactory } from "../service/profile-review-factory.ts";

const SECRET = "synthetic-profile-review-factory-secret-32b";
const ORIGIN = "http://127.0.0.1:18080";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const BASE_NOW = Date.UTC(2026, 10, 20, 18, 0);
const USER_ID = randomUUID();
const ORG_ID = randomUUID();
const CHAT_ID = `personal:${randomUUID()}`;
const WINDOW_START = BASE_NOW - 86_400_000;
const WINDOW_END = BASE_NOW;
const AUTHORITY = { version: 1 as const, routeId: "prf-route", generation: "g1", audience: "prf-aud", realmId: "prf-realm" };
const POLICY = { authority: AUTHORITY, admitUntil: BASE_NOW + 120_000, drainUntil: BASE_NOW + 180_000 };

describe("profileReviewFactory clock & collect pendingExpiresAt guards", () => {
  test("collect authorization bounds transaction validity by turn.pendingExpiresAt when earlier than proof.expiresAt", async () => {
    let clock = BASE_NOW;
    const personId = randomUUID();
    const batchId = randomUUID();
    const connectionId = randomUUID();
    const pendingExpiresAt = BASE_NOW + 2_000;
    const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
    const bodyText = `collect ${batchId} gmail from ${iso(WINDOW_START)} until ${iso(WINDOW_END)} timezone UTC fields interest retain keep`;
    const commandSha256 = sha256(bodyText);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const raw = String(init?.body ?? "");
      const headers = new Headers(init?.headers);
      const reqId = headers.get(SVC_ID_HEADER) ?? "";
      if (url.pathname === PROFILE_REVIEW_OWNER_PATH) {
        const selector = parseProfileReviewOwnerRequest(parseCloudJson(raw))!;
        const proof = {
          ...selector,
          purpose: "network-profile-review-owner-v1",
          selectorSha256: sha256(raw),
          userId: USER_ID,
          organizationId: ORG_ID,
          chatId: CHAT_ID,
          issuedAt: clock,
          expiresAt: clock + 15_000,
        };
        const respBody = cloudJson(proof);
        return new Response(respBody, {
          status: 200,
          headers: await svcSign(SECRET, { method: "POST", path: url.pathname, id: `${reqId}:proof`, body: respBody, nowS: Math.floor(clock / 1000) }),
        });
      }
      if (url.pathname === PROFILE_REVIEW_SOURCE_PATH) {
        const req = parseProfileReviewSourceRequest(parseCloudJson(raw))!;
        const proof = {
          version: 1,
          purpose: "network-profile-learning-source-v1",
          requestSha256: sha256(raw),
          requestNonce: req.review.requestNonce,
          userId: USER_ID,
          organizationId: ORG_ID,
          personId: req.personId,
          app: req.review.app,
          chatId: CHAT_ID,
          issuedAt: clock,
          expiresAt: clock + 4_500,
          pendingExpiresAt: clock + 4_500,
        };
        const respBody = cloudJson(proof);
        return new Response(respBody, {
          status: 200,
          headers: await svcSign(SECRET, { method: "POST", path: url.pathname, id: `${reqId}:proof`, body: respBody, nowS: Math.floor(clock / 1000) }),
        });
      }
      return new Response(null, { status: 404 });
    };

    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("from platform.inbound")) {
        return [{
          request_hash: sha256("req"),
          arrived_at: new Date(BASE_NOW - 1_000),
          network_authority: AUTHORITY,
          response: { outcome: "open", app: "friendship", memberId: "m-1" },
          body: bodyText,
        }];
      }
      return [];
    }) as unknown as SQL;

    const callbacks = profileReviewFactory({
      origin: ORIGIN,
      secret: SECRET,
      routePolicy: POLICY,
      now: () => clock,
      development: true,
      fetch: mockFetch,
    });

    const bound = await callbacks.profileSuggestionIdentity({
      channel: "blooio",
      messageId: "msg-1",
      app: "friendship",
      personId,
      memberId: "m-1",
      batchId,
      action: "collect",
      commandSha256,
      networkAuthority: AUTHORITY,
      pendingExpiresAt,
      collectionProposal: {
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        timezone: "UTC",
        allowedKinds: ["interest"],
        retainOnDisconnect: true,
        expiresAt: pendingExpiresAt,
        suggestions: [{ source: "gmail", observedAt: WINDOW_START + 1_000, kind: "interest", value: "hiking", tags: [], connectionId }],
      } as never,
    }, fakeTx);

    expect(bound).not.toBeNull();
    const auth = await callbacks.profileSuggestionAuthorization(
      { userId: USER_ID, organizationId: ORG_ID, chatId: CHAT_ID, personId, app: "friendship" },
      { source: "gmail", connectionId, windowStart: WINDOW_START, windowEnd: WINDOW_END, timezone: "UTC", allowedKinds: ["interest"], retainOnDisconnect: true },
      fakeTx,
    );
    expect(auth).not.toBe(false);
    expect(bound!.valid?.()).toBe(true);

    // Advance past turn.pendingExpiresAt (+2s), while still before proof.expiresAt (+4.5s)
    clock = pendingExpiresAt + 1;
    expect(bound!.valid?.()).toBe(false);
  });

  test("revokedOwner and withdrawalOwner sample o.now() once after proof parsing instead of mixing inconsistent clock reads", async () => {
    const personId = randomUUID();
    const connectionId = randomUUID();
    const withdrawalId = randomUUID();
    const nonce1 = randomUUID();
    const nonce2 = randomUUID();

    const makeFetch = (path: string, clockVal: number): typeof fetch => async (_input, init) => {
      const raw = String(init?.body ?? "");
      const headers = new Headers(init?.headers);
      const reqId = headers.get(SVC_ID_HEADER) ?? "";
      const parsed = path === PROFILE_REVIEW_DISCONNECT_PROOF_PATH
        ? parseProfileReviewDisconnectProofRequest(parseCloudJson(raw))!
        : parseProfileReviewWithdrawalProofRequest(parseCloudJson(raw))!;
      const proof = path === PROFILE_REVIEW_DISCONNECT_PROOF_PATH
        ? {
            ...parsed.request,
            purpose: "network-profile-review-revoked-owner-v1",
            requestSha256: parsed.requestSha256,
            userId: USER_ID,
            organizationId: ORG_ID,
            chatId: CHAT_ID,
            connectionState: "revoked",
            revokedAt: clockVal - 1_000,
            issuedAt: clockVal,
            expiresAt: clockVal + 10_000,
          }
        : {
            ...parsed.request,
            purpose: "network-profile-review-withdrawal-v2",
            requestSha256: parsed.requestSha256,
            userId: USER_ID,
            organizationId: ORG_ID,
            chatId: CHAT_ID,
            cutoffAt: clockVal - 1_000,
            issuedAt: clockVal,
            expiresAt: clockVal + 10_000,
            channel: "blooio",
            messageId: "msg-wd-1",
            commandSha256: sha256("withdraw"),
          };
      const respBody = cloudJson(proof);
      return new Response(respBody, {
        status: 200,
        headers: await svcSign(SECRET, { method: "POST", path, id: `${reqId}:proof`, body: respBody, nowS: Math.floor(clockVal / 1000) }),
      });
    };

    // Calls to o.now():
    // 1: before (in revokedOwner), 2: before (in transport), 3: after (in transport -> result.now = BASE_NOW)
    // 4: first check after proof parse -> returns BASE_NOW + 15_000 (EXPIRED! >= proof.expiresAt)
    // 5..6: if buggy code calls o.now() 3 times, 2nd & 3rd calls see BASE_NOW (< proof.expiresAt and < admitUntil) and falsely accept!
    const disconnectTicks = [BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW + 15_000, BASE_NOW, BASE_NOW];
    let di = 0;
    const cb1 = profileReviewFactory({
      origin: ORIGIN,
      secret: SECRET,
      routePolicy: POLICY,
      now: () => disconnectTicks[Math.min(di++, disconnectTicks.length - 1)]!,
      development: true,
      fetch: makeFetch(PROFILE_REVIEW_DISCONNECT_PROOF_PATH, BASE_NOW),
    });
    const req1: ProfileReviewDisconnectRequest = {
      version: 1,
      operation: "disconnect",
      app: "friendship",
      personId,
      memberId: "m-1",
      connectionId,
      revokedEventId: "rev:1",
      requestNonce: nonce1,
    };
    expect(await cb1.profileSuggestionRevokedOwner(req1, sha256(cloudJson(req1)))).toBeNull();

    const withdrawalTicks = [BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW + 15_000, BASE_NOW, BASE_NOW];
    let wi = 0;
    const cb2 = profileReviewFactory({
      origin: ORIGIN,
      secret: SECRET,
      routePolicy: POLICY,
      now: () => withdrawalTicks[Math.min(wi++, withdrawalTicks.length - 1)]!,
      development: true,
      fetch: makeFetch(PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH, BASE_NOW),
    });
    const req2: ProfileReviewWithdrawalRequest = {
      version: 2,
      operation: "withdraw",
      app: "friendship",
      personId,
      memberId: "m-1",
      connectionId,
      withdrawalId,
      requestNonce: nonce2,
    };
    expect(await cb2.profileSuggestionWithdrawalOwner(req2, sha256(cloudJson(req2)))).toBeNull();
  });
});
