import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { cloudJson } from "../../core/src/svc/cloud.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PATH,
  type ProfileReviewDisconnectProof,
  type ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import {
  profileSuggestionDisconnectEndpoint,
  type ProfileSuggestionDisconnectDeps,
} from "../service/profile-suggestion-disconnect-endpoint.ts";

const NOW = Date.UTC(2026, 9, 20, 12);
const SECRET = "disconnect-hardening-secret-key-".repeat(2);

async function makeSignedRequest(secret = SECRET, nowMs = NOW) {
  const payload: ProfileReviewDisconnectRequest = {
    version: 1,
    operation: "disconnect",
    app: "friendship",
    personId: randomUUID(),
    memberId: "member-1",
    connectionId: randomUUID(),
    revokedEventId: "revoked:evt-1",
    requestNonce: randomUUID(),
  };
  const body = cloudJson(payload);
  const headers = await svcSign(secret, {
    method: "POST",
    path: PROFILE_REVIEW_DISCONNECT_PATH,
    id: `connection-cleanup:${payload.requestNonce}`,
    body,
    nowS: Math.floor(nowMs / 1000),
  });
  const req = new Request(`http://fixture.invalid${PROFILE_REVIEW_DISCONNECT_PATH}`, {
    method: "POST",
    headers,
    body,
  });
  const hash = createHash("sha256").update(body).digest("hex");
  return { req, payload, hash };
}

function makeProof(
  payload: ProfileReviewDisconnectRequest,
  hash: string,
  nowMs = NOW,
): ProfileReviewDisconnectProof {
  return {
    ...payload,
    purpose: "network-profile-review-revoked-owner-v1",
    requestSha256: hash,
    userId: randomUUID(),
    organizationId: randomUUID(),
    chatId: `personal:${randomUUID()}`,
    connectionState: "revoked",
    revokedAt: nowMs - 1_000,
    issuedAt: nowMs,
    expiresAt: nowMs + 10_000,
  };
}

test("rejects whitespace-only secret, non-positive/out-of-range clocks, and non-boolean truthy valid()", async () => {
  const wsSecret = " ".repeat(40);
  const { req: wsReq } = await makeSignedRequest(wsSecret);
  let resolveCalls = 0;
  const baseDeps = (overrides: Partial<ProfileSuggestionDisconnectDeps>): ProfileSuggestionDisconnectDeps => ({
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveRevokedOwner: async (r, h) => {
      resolveCalls++;
      return makeProof(r, h);
    },
    applyRevokedConnection: async () => ({ pending: 0, retainedAccepted: 0, linkedFacts: 0 }),
    ...overrides,
  });

  const wsRes = await profileSuggestionDisconnectEndpoint(wsReq, baseDeps({ secret: wsSecret }));
  expect(wsRes.status).toBe(503);

  const { req: negReq } = await makeSignedRequest(SECRET, NOW);
  const negRes = await profileSuggestionDisconnectEndpoint(negReq, baseDeps({ now: () => -1_000 }));
  expect(negRes.status).toBe(503);

  const { req: truthyReq } = await makeSignedRequest(SECRET, NOW);
  const truthyRes = await profileSuggestionDisconnectEndpoint(
    truthyReq,
    baseDeps({ valid: () => ("false" as unknown as boolean) }),
  );
  expect(truthyRes.status).toBe(503);
  expect(resolveCalls).toBe(0);
});

test("uses a single monotonic now snapshot for proof validation without double-reading d.now()", async () => {
  const { req, payload, hash } = await makeSignedRequest();
  // Call sequence expected with single snapshot:
  // 1: initial `at`
  // 2: pre-resolve `current()`
  // 3: post-resolve single snapshot (used for BOTH current check and parseProfileReviewDisconnectProof!)
  // If code double-reads d.now() after resolve, call 4 regresses backwards to NOW - 5_000.
  const ticks = [NOW, NOW, NOW, NOW - 5_000, NOW, NOW];
  let idx = 0;
  let applyCalls = 0;
  const res = await profileSuggestionDisconnectEndpoint(req, {
    secret: SECRET,
    now: () => ticks[Math.min(idx++, ticks.length - 1)]!,
    valid: () => true,
    resolveRevokedOwner: async () => ({
      ...makeProof(payload, hash, NOW),
      revokedAt: NOW - 10_000,
      issuedAt: NOW - 5_000,
      expiresAt: NOW + 10_000,
    }),
    applyRevokedConnection: async () => {
      applyCalls++;
      return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
    },
  });
  // On unpatched code: call 3 is NOW (passes current()), call 4 is NOW - 5_000 (accepted by parseProof
  // because issuedAt = NOW - 5_000!), call 5/6 are NOW -> returns 200 instead of noticing or avoiding double-read.
  // With a single snapshot on post-resolve, call 4 happens in fence() and returns NOW - 5_000 < at -> 403 denied!
  expect(res.status).toBe(403);
  expect(applyCalls).toBe(0);
});

test("fence() fails closed (returns false instead of throwing) when clock or valid() throws during apply", async () => {
  const { req, payload, hash } = await makeSignedRequest();
  let throwNow = false;
  let fenceReturned: boolean | "threw" = "threw";
  const res = await profileSuggestionDisconnectEndpoint(req, {
    secret: SECRET,
    now: () => {
      if (throwNow) throw new Error("clock fault");
      return NOW;
    },
    valid: () => true,
    resolveRevokedOwner: async () => makeProof(payload, hash, NOW),
    applyRevokedConnection: async (_owner, _req, _proof, fence) => {
      throwNow = true;
      try {
        fenceReturned = fence();
      } catch {
        fenceReturned = "threw";
      }
      return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
    },
  });
  expect(fenceReturned).toBe(false);
  expect(res.status).toBe(403);
});

test("rejects getter-spoofed / TOCTOU or array counts objects returned by applyRevokedConnection", async () => {
  const { req: req1, payload: p1, hash: h1 } = await makeSignedRequest();
  let reads = 0;
  const spoofedCounts = {
    get pending() {
      reads++;
      return reads === 1 ? 0 : -999;
    },
    retainedAccepted: 0,
    linkedFacts: 0,
  };
  const res1 = await profileSuggestionDisconnectEndpoint(req1, {
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveRevokedOwner: async () => makeProof(p1, h1, NOW),
    applyRevokedConnection: async () => spoofedCounts,
  });
  expect(res1.status).toBe(503);

  const { req: req2, payload: p2, hash: h2 } = await makeSignedRequest();
  const arrayCounts = Object.assign([], { pending: 1, retainedAccepted: 2, linkedFacts: 3 });
  const res2 = await profileSuggestionDisconnectEndpoint(req2, {
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveRevokedOwner: async () => makeProof(p2, h2, NOW),
    applyRevokedConnection: async () => arrayCounts as unknown as { pending: number; retainedAccepted: number; linkedFacts: number },
  });
  expect(res2.status).toBe(503);
});
